/**
 * workflowStore.batchVideoQueue.ts — 批量生成视频任务队列 Slice
 *
 * 把「批量生成视频」从并发滑动窗口升级为按片段顺序执行的任务队列：
 * - 严格按片段列表顺序逐个提交，上一片段视频生成成功后才提交下一片段
 * - 衍生片段（isDerivative）提交前校验上一片段已有视频并幂等截取尾帧，
 *   其 reference_video 由 generateEpisodeVideo 内部自动取上一片段视频
 * - 队列整体持久化到 localStorage（key 含 projectId+分集），刷新/重开页面后
 *   经用户确认（Modal）才恢复续跑，绝不静默自动提交（避免幻影批量提交）
 * - 停止：在跑的片段继续完成，不再开始新片段；失败条目记日志后继续后续条目
 */
import { Modal } from 'antd';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { setSkipPreview, useWorkflowStore } from './workflowStore';
import { getPrevVisibleEpisode } from './workflowStore.episode.video';
import type { WorkflowState } from './workflowStore';
import { message } from '../../../../../shared/utils/message';

type SetFn = (partial: Partial<WorkflowState> | ((state: WorkflowState) => Partial<WorkflowState>)) => void;
type GetFn = () => WorkflowState;

/** 队列条目（可序列化） */
export interface BatchVideoQueueItem {
  episodeId: string;
  title: string;
  isDerivative: boolean;
}

/** 持久化队列（store 与 localStorage 同构） */
export interface BatchVideoQueue {
  v: 1;
  projectId: string;
  episodeNumber: number;
  items: BatchVideoQueueItem[];
  /** 下一个待执行下标；其前所有条目已终态 */
  currentIndex: number;
  status: 'running' | 'stopped' | 'completed';
  startedAt: number;
  /** 每个片段预创建的任务抽屉条目 id（排队中可见，提交时复用不重复创建） */
  taskEntryIds?: Record<string, string>;
  /** 已被用户取消的片段（未提交的 runQueue 跳过，不再提交 API） */
  cancelledIds?: string[];
}

const storageKey = (projectId: string, episodeNumber: number) =>
  `shotlib:batch-video-queue:${projectId}:${episodeNumber}`;

export interface BatchVideoQueueSliceState {
  batchVideoQueue: BatchVideoQueue | null;
}

export interface BatchVideoQueueSliceActions {
  /** 用一批片段启动/重启队列（只收未生成视频的片段，按传入顺序执行） */
  startBatchVideoQueue: (episodes: WorkflowState['episodes']) => Promise<void>;
  /** 停止队列：在跑片段继续完成，不再开始新片段 */
  stopBatchVideoQueue: () => void;
  /** 把片段标记为批量队列已取消：未提交的条目 runQueue 将跳过 */
  cancelBatchVideoItem: (episodeId: string) => void;
  /** 页面挂载时调用：检测到未完成的持久化队列则弹确认，经用户同意后才恢复续跑 */
  resumeBatchVideoQueueIfNeeded: () => void;
}

export function createBatchVideoQueueSlice(set: SetFn, get: GetFn): BatchVideoQueueSliceState & BatchVideoQueueSliceActions {
  /** 本次页面会话的运行令牌：停止/重启时令牌 +1，旧循环在下一个检查点退出 */
  let runToken = 0;
  /** 本会话已对哪条持久化队列弹过恢复确认（防 effect 重复触发反复弹窗） */
  const promptedQueues = new Set<string>();

  const persist = (queue: BatchVideoQueue | null) => {
    set({ batchVideoQueue: queue });
    try {
      if (queue) {
        localStorage.setItem(storageKey(queue.projectId, queue.episodeNumber), JSON.stringify(queue));
      }
    } catch {
      // 隐私模式等场景写入失败：降级为仅内存队列，刷新后无法恢复
    }
  };

  const readPersisted = (projectId: string, episodeNumber: number): BatchVideoQueue | null => {
    try {
      const raw = localStorage.getItem(storageKey(projectId, episodeNumber));
      if (!raw) return null;
      const q = JSON.parse(raw);
      return q?.v === 1 && Array.isArray(q.items) ? q : null;
    } catch {
      return null;
    }
  };

  /**
   * 等待片段视频出终态。
   * generateEpisodeVideo 只保证提交+启动轮询，完成需要自行等待：
   * isGenerating=false 且有 generatedVideoUrl 即成功；否则取 videoTaskError。
   */
  const waitEpisodeVideoDone = async (
    episodeId: string,
    token: number,
  ): Promise<{ ok: boolean; error?: string }> => {
    for (;;) {
      if (token !== runToken) return { ok: false, error: '已停止' };
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep || ep.deleted) return { ok: false, error: '片段不存在（可能已删除）' };
      if (!ep.isGenerating) {
        return ep.generatedVideoUrl ? { ok: true } : { ok: false, error: ep.videoTaskError || '生成失败' };
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  };

  /**
   * 等待恢复机制接管片段（isGenerating/videoTaskId 出现）。
   * 刷新落在「提交返回前」窗口时，后端任务稍后落库，checkPendingVideoTasks 的
   * 反查探测（约 70s）会接管并恢复轮询——队列先等它接管，避免后端重复计费。
   * 返回 taken（已接管/已有结果）| timeout（确实丢失）| stopped。
   */
  const waitForTakeover = async (
    episodeId: string,
    token: number,
  ): Promise<'taken' | 'timeout' | 'stopped'> => {
    const deadline = Date.now() + 75000;
    while (Date.now() < deadline) {
      if (token !== runToken) return 'stopped';
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep || ep.deleted) return 'stopped';
      if (ep.generatedVideoUrl || ep.isGenerating || ep.videoTaskId) return 'taken';
      await new Promise((r) => setTimeout(r, 2000));
    }
    return 'timeout';
  };

  /** 清理同片段的旧「中断/超时/队列终止」终态条目，避免队列重提后任务面板残留误导性记录 */
  const cleanupInterruptedEntries = (episodeId: string) => {
    const tq = useTaskQueueStore.getState();
    const INTERRUPT_ERRORS = new Set([
      '页面刷新，任务中断',
      'Bull 任务轮询超时',
      '任务中断且无法恢复（缺少 jobId/videoTaskId）',
      '任务已过期（后端无对应任务记录），请重新生成',
      // 批量队列结算产生的终态（熔断/手动停止/取消/异常中断）：重新批量生成时一并清掉
      '批量生成已停止：上一片段生成失败',
      '批量生成已停止',
      '批量生成已手动停止',
      '批量生成中断：队列发生异常',
      '已手动取消',
    ]);
    for (const t of tq.tasks) {
      if (
        t.type === 'episode-video' &&
        (t.status === 'failed' || t.status === 'cancelled') &&
        (t.metadata?.episodeId === episodeId || t.metadata?.subId === episodeId) &&
        INTERRUPT_ERRORS.has(t.error || '')
      ) {
        tq.removeTask(t.id);
      }
    }
  };

  /** 队列终态结算：仍在排队（pending）的条目标记终态，避免队列结束后残留"排队中"僵尸条目 */
  const settlePendingEntries = (q: BatchVideoQueue, error: string, status: 'failed' | 'cancelled' = 'failed') => {
    const tq = useTaskQueueStore.getState();
    for (const item of q.items) {
      const entryId = q.taskEntryIds?.[item.episodeId];
      if (!entryId) continue;
      const entry = tq.tasks.find((t) => t.id === entryId);
      if (entry && entry.status === 'pending') {
        if (status === 'cancelled') {
          tq.updateTask(entryId, { status: 'cancelled', error });
        } else {
          tq.failTask(entryId, error);
        }
      }
    }
  };

  const runQueue = async (queue: BatchVideoQueue, resumed = false) => {
    const token = ++runToken;
    setSkipPreview(true);
    let succeeded = 0;
    const failed: string[] = [];
    const advance = () => {
      queue.currentIndex++;
      persist({ ...queue });
    };
    // 异常兜底：任何未预期异常都不能让队列残留 running（批量生成按钮 loading 卡死根因）
    const abortWithError = (e: unknown) => {
      console.error('[batchVideoQueue] 队列异常终止:', e);
      queue.status = 'stopped';
      persist({ ...queue });
      settlePendingEntries(queue, '批量生成中断：队列发生异常');
      message.error('批量生成队列异常中断，请重试');
    };
    try {
      while (queue.currentIndex < queue.items.length) {
        if (token !== runToken) return; // 被停止或重启
        // 项目/分集切换：挂起循环；回到原项目时由 resumeBatchVideoQueueIfNeeded 续跑
        if (get().currentProjectId !== queue.projectId || (get().currentEpisodeNumber ?? 1) !== queue.episodeNumber) {
          return;
        }
        // 片段数据尚未就绪（页面刚加载/恢复时 hydration 未完成）：最多等 60s
        if (get().episodes.length === 0) {
          const deadline = Date.now() + 60000;
          while (get().episodes.length === 0 && Date.now() < deadline) {
            if (token !== runToken) return;
            await new Promise((r) => setTimeout(r, 500));
          }
        }
        const item = queue.items[queue.currentIndex];
        // 用户已取消（未提交）：跳过不提交 API
        if (queue.cancelledIds?.includes(item.episodeId)) {
          advance();
          continue;
        }
        let ep = get().episodes.find((e) => e.id === item.episodeId);
        if (!ep || ep.deleted) {
          advance();
          continue;
        }
        // 刷新恢复/重复点击幂等：已有视频直接算成功
        if (ep.generatedVideoUrl) {
          succeeded++;
          advance();
          continue;
        }
        // 队列自有片段脏数据清理：残留的 videoTaskId（错串遗留/ComfyUI 已删除的死任务）
        // 不能接管——clear 后由下方重新提交；否则等接管 75s 超时会误触发首片段熔断全灭
        if (ep.videoTaskId && !ep.isGenerating) {
          const myEntryId = queue.taskEntryIds?.[item.episodeId];
          const myEntry = myEntryId ? useTaskQueueStore.getState().tasks.find((t) => t.id === myEntryId) : undefined;
          const owned = !!(myEntry?.metadata?.videoTaskId && myEntry.metadata.videoTaskId === ep.videoTaskId);
          if (!owned) {
            set((state) => ({
              episodes: state.episodes.map((e) =>
                e.id === item.episodeId ? { ...e, videoTaskId: undefined } : e
              ),
            }));
            ep = get().episodes.find((e) => e.id === item.episodeId);
            if (!ep) { advance(); continue; }
          }
        }
        // 已被接管（恢复机制已恢复轮询或服务端持久化了 videoTaskId）：不重复提交，等待完成即可
        let needSubmit = !ep.isGenerating && !ep.videoTaskId;
        if (needSubmit) {
          cleanupInterruptedEntries(item.episodeId);
          // 接管等待仅首个片段且需提交时做（「提交返回前」窗口只会出现在第一个待处理条目），
          // 后续片段等待纯属空耗
          if (resumed && queue.currentIndex === 0) {
            const takeover = await waitForTakeover(item.episodeId, token);
            if (token !== runToken) return;
            const cur = get().episodes.find((e) => e.id === item.episodeId);
            if (cur?.generatedVideoUrl) {
              succeeded++;
              advance();
              continue;
            }
            needSubmit = !cur || (!cur.isGenerating && !cur.videoTaskId);
          }
          if (needSubmit) {
            // 衍生片段：上一片段视频必须已生成成功，否则本条失败继续后续
            if (item.isDerivative) {
              const prev = getPrevVisibleEpisode(get().episodes, item.episodeId);
              if (!prev?.generatedVideoUrl) {
                failed.push(`「${item.title}」：上一片段视频未生成成功`);
                advance();
                continue;
              }
              const prepared = await get().prepareDerivativeFirstFrame(item.episodeId);
              if (!prepared) {
                failed.push(`「${item.title}」：衍生首帧准备失败`);
                advance();
                continue;
              }
            }
            try {
              await get().generateEpisodeVideo(item.episodeId);
            } catch {
              // generateEpisodeVideo 内部已处理错误提示并落 videoTaskError
            }
          }
        }
        const result = await waitEpisodeVideoDone(item.episodeId, token);
        if (token !== runToken) return;
        if (result.ok) succeeded++;
        else if (result.error === '已手动取消') {
          // 用户主动取消当前片段：跳过并继续后续片段（不触发失败熔断）
          advance();
          continue;
        } else {
          failed.push(`「${item.title}」：${result.error}`);
          // 熔断：本片段生成失败即终止整个批量队列。后续衍生片段首帧依赖本片段视频，
          // 继续提交只会连锁失败并在前端堆积大量卡死的轮询（开源版 ComfyUI 批量雪崩根因）。
          advance();
          queue.status = 'stopped';
          persist({ ...queue });
          settlePendingEntries(queue, '批量生成已停止：上一片段生成失败');
          message.warning(
            `片段「${item.title}」生成失败，已停止批量生成。可刷新页面后继续剩余片段，或修复该片段后重新批量生成。`,
          );
          return;
        }
        advance();
      }
      queue.status = 'completed';
      persist({ ...queue });
      settlePendingEntries(queue, '批量生成已结束：片段被跳过');
      if (failed.length === 0) {
        message.success(`批量生成完成，共 ${succeeded} 个片段`);
      } else {
        message.warning(
          `批量生成结束：成功 ${succeeded}，失败/跳过 ${failed.length}（${failed[0]}${failed.length > 1 ? ' 等' : ''}）`,
        );
      }
    } catch (e) {
      if (token === runToken) abortWithError(e);
    } finally {
      setSkipPreview(false);
    }
  };

  return {
    batchVideoQueue: null,

    startBatchVideoQueue: async (episodes) => {
      const projectId = get().currentProjectId;
      const episodeNumber = get().currentEpisodeNumber ?? 1;
      if (!projectId || episodes.length === 0) return;
      const items: BatchVideoQueueItem[] = episodes
        .filter((e) => !e.deleted && !e.generatedVideoUrl)
        .map((e) => ({ episodeId: e.id, title: e.title || '未命名片段', isDerivative: !!e.isDerivative }));
      if (items.length === 0) return;
      // 立即为每个片段预创建「排队中」任务条目：点击批量生成后任务队列立刻完整可见
      // （文字进度：排队中 N 条 → 逐个转为生成中），无需等首个片段提交（曾空等 75s）；
      // 条目在提交时被 generateEpisodeVideo 复用，不会重复创建。
      // 全程整页全局遮罩（与生成剧本同款）逐条更新文字进度，创建完成自动关闭
      const { useLoadingStore } = await import('@/shared/stores/useLoadingStore');
      const pageLoading = useLoadingStore.getState();
      pageLoading.show({ title: '正在批量生成视频', description: `正在批量创建任务（0/${items.length}）…` });
      const tqState = useTaskQueueStore.getState();
      const taskEntryIds: Record<string, string> = {};
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        taskEntryIds[item.episodeId] = tqState.addTask({
          type: 'episode-video',
          name: `生成视频: ${item.title}`,
          status: 'pending',
          modelVariant: get().episodes.find((e) => e.id === item.episodeId)?.model,
          metadata: { episodeId: item.episodeId, projectId },
        });
        pageLoading.setDescription(`正在批量创建任务（${i + 1}/${items.length}）…`);
      }
      pageLoading.hide();
      const queue: BatchVideoQueue = {
        v: 1,
        projectId,
        episodeNumber,
        items,
        currentIndex: 0,
        status: 'running',
        startedAt: Date.now(),
        taskEntryIds,
      };
      // 旧循环由令牌失效退出；同项目旧持久化记录被本条覆盖
      persist(queue);
      const { setTaskPanelOpen } = useTaskQueueStore.getState();
      setTaskPanelOpen(true);
      message.success(`已加入 ${items.length} 个视频生成任务，将按片段顺序逐个生成（含衍生片段自动衔接）`);
      void runQueue(queue);
    },

    stopBatchVideoQueue: () => {
      const q = get().batchVideoQueue;
      if (!q || q.status !== 'running') return;
      runToken++;
      persist({ ...q, status: 'stopped' });
      settlePendingEntries(q, '批量生成已手动停止', 'cancelled');
      message.info('已停止批量生成队列（在跑的片段会继续完成，不再开始新片段）');
    },

    cancelBatchVideoItem: (episodeId) => {
      const q = get().batchVideoQueue;
      if (!q) return;
      if (!q.items.some((i) => i.episodeId === episodeId)) return;
      if (q.cancelledIds?.includes(episodeId)) return;
      const cancelledIds = [...(q.cancelledIds || []), episodeId];
      const next = { ...q, cancelledIds };
      persist(next);
      // 未提交的排队条目直接结算为已取消；在跑的条目由 cancelEpisodeVideo 处理轮询与状态
      settlePendingEntries(next, '已手动取消', 'cancelled');
    },

    resumeBatchVideoQueueIfNeeded: () => {
      const projectId = get().currentProjectId;
      if (!projectId) return;
      const q = readPersisted(projectId, get().currentEpisodeNumber ?? 1);
      if (!q || q.status !== 'running') return;
      if (get().batchVideoQueue?.status === 'running') return; // 本会话已在跑
      // 同一会话同一条队列只弹一次确认，避免 episodes.length 变化反复触发
      const queueKey = `${projectId}:${q.episodeNumber}:${q.startedAt}`;
      if (promptedQueues.has(queueKey)) return;
      promptedQueues.add(queueKey);
      const remaining = Math.max(0, q.items.length - q.currentIndex);
      // 静默自动恢复是"点分集 tab 即自动提交批量任务"的幻影提交根因——
      // 批量生成涉及真实 AI 计费，必须经用户确认后才续跑；拒绝则停止并清除持久化队列
      Modal.confirm({
        title: '检测到未完成的批量生成',
        content: `上次有 ${remaining} 个片段的视频批量生成未完成，是否继续？（不涉及的任务可点停止）`,
        okText: '继续生成',
        cancelText: '停止队列',
        onOk: () => {
          if (get().batchVideoQueue?.status === 'running') return;
          persist(q);
          message.info(`继续批量生成队列（剩余 ${remaining} 个片段），将按片段顺序逐个生成`);
          void runQueue(q, true);
        },
        onCancel: () => {
          persist({ ...q, status: 'stopped' });
          settlePendingEntries(q, '批量生成已停止', 'cancelled');
          message.info('已停止未完成的批量生成队列');
        },
      });
    },
  };
}

/** 供组件外部直接读取当前队列（免订阅整个 store） */
export function getBatchVideoQueue(): BatchVideoQueue | null {
  return useWorkflowStore.getState().batchVideoQueue;
}

/**
 * 片段是否属于某个「running 状态的持久化批量队列」（待处理条目）。
 * 用于 recoverVideoTasks 让位：队列自有片段由 runQueue 统一管理，
 * 恢复机制不抢（否则会拿队列排队条目轮询错串残留的脏 videoTaskId，互相打架）。
 */
export function isEpisodeInRunningBatchQueue(episodeId: string): boolean {
  const q = useWorkflowStore.getState().batchVideoQueue;
  if (q && q.status === 'running' && q.currentIndex < q.items.length &&
      q.items.slice(q.currentIndex).some((i) => i.episodeId === episodeId)) {
    return true;
  }
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith('shotlib:batch-video-queue:')) continue;
      const pq = JSON.parse(localStorage.getItem(key) || 'null');
      if (pq?.v === 1 && pq.status === 'running' && Array.isArray(pq.items) &&
          pq.currentIndex < pq.items.length &&
          pq.items.slice(pq.currentIndex).some((it: BatchVideoQueueItem) => it.episodeId === episodeId)) {
        return true;
      }
    }
  } catch {}
  return false;
}
