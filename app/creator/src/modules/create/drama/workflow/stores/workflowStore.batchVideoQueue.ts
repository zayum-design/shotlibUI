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
  // 版本标记:确认当前页面加载的是最新批量队列代码(排查多标签页时先核对这个)
  console.info('[batchVideoQueue] fixes-20261019-4 已加载: 衍生分支getState最新快照(双任务根因修复)/启动锁/条目去重/完成-下一片段全链路快照日志');
  /** 本次页面会话的运行令牌：停止/重启时令牌 +1，旧循环在下一个检查点退出 */
  let runToken = 0;
  /** 启动同步锁：startBatchVideoQueue 首个 await 落库前挡住连点/双击的并发进入
   * （旧写法先查 running 再 await import(loadingStore) 才 persist，await 窗口内
   * 第二次点击同样通过守卫 → 双队列对同一片段各提交一次，ComfyUI 出现 2 个任务） */
  let startingQueue = false;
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
        // 占位错串排查:判定终态时打印该片段的视频字段全量——上一片段「刚写回成功」后
        // 立刻对本片段做判定,若此处 url 指向别的片段的视频,说明写回阶段就把 url 放错了片段
        console.log(
          `[batchVideoQueue] waitDone 判定 episode=${episodeId} title=${ep.title} ok=${!!ep.generatedVideoUrl} url=${ep.generatedVideoUrl || '(无)'} generatedVideos=[${(ep.generatedVideos || []).map((v) => v.url.split('/').pop()).join(' | ') || '(空)'}]`,
        );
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

  const runQueue = async (queue: BatchVideoQueue, resumed = false) => {
    const token = ++runToken;
    // 排查日志:每次队列循环启动都打调用栈——双队列时第二个的启动点一目了然
    console.log(
      `[batchVideoQueue] runQueue 启动 resumed=${resumed} items=${queue.items.length} ` +
      `currentIndex=${queue.currentIndex} status=${queue.status}\n启动调用栈:`,
      new Error('trace').stack,
    );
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
        // 占位错串排查:每条目开始处理前打印目标片段的当前视频字段——
        // 「上一片段成功 → 本条目开始」之间若 url 已变异,变异发生在这两个时间点之间
        {
          const cur = get().episodes.find((e) => e.id === item.episodeId);
          console.log(
            `[batchVideoQueue] 处理条目 idx=${queue.currentIndex} episode=${item.episodeId} title=${item.title} isDerivative=${item.isDerivative} 当前url=${cur?.generatedVideoUrl ? cur.generatedVideoUrl.split('/').pop() : '(无)'} generatedVideos=${(cur?.generatedVideos || []).length}条`,
          );
        }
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
          set((state) => ({
            episodes: state.episodes.map((e) =>
              e.id === item.episodeId ? { ...e, videoTaskId: undefined } : e
            ),
          }));
          ep = get().episodes.find((e) => e.id === item.episodeId);
          if (!ep) { advance(); continue; }
        }
        // 已被接管（恢复机制已恢复轮询或服务端持久化了 videoTaskId）：不重复提交，等待完成即可
        let needSubmit = !ep.isGenerating && !ep.videoTaskId;
        if (needSubmit) {
          cleanupInterruptedEntries(item.episodeId);
          // 恢复续跑场景：先等恢复机制反查接管（≤75s）。刷新落在「提交返回后、taskId 落库前」
          // 窗口时，片段实际已提交到 ComfyUI 但本地无 taskId——直接重提会重复计费；
          // checkPendingVideoTasks 的反查探测会找回并恢复轮询，等它接管后继续走 waitEpisodeVideoDone。
          // 新鲜启动的队列无此窗口（提交即同步返回 taskId 并落库），等待纯属空耗。
          if (resumed) {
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
            // 任务条目提前创建：片段一开始处理就出现在任务历史，避免「上一个完成到下一个开始」
            // 之间（衍生片段截尾帧上传 + 提交 API 耗时十几秒）页面无任何提示、误以为服务停止
            const tq = useTaskQueueStore.getState();
            const entryId = tq.addTask({
              type: 'episode-video',
              name: `生成视频: ${item.title}`,
              status: 'pending',
              modelVariant: get().episodes.find((e) => e.id === item.episodeId)?.model,
              metadata: { episodeId: item.episodeId, projectId: queue.projectId },
            });
            // 衍生片段：上一片段视频必须已生成成功，否则本条失败继续后续
            if (item.isDerivative) {
              // 截上一片段视频尾帧耗时较长（后端下载视频+ffmpeg 截帧+上传素材库），
              // 期间条目显示阶段文案，让用户知道正在载入衍生参考而非卡死
              // 注意:必须用 useTaskQueueStore.getState() 取最新快照——上方 const tq 是 addTask 之前的
              // 旧快照，tq.tasks 里还没有新条目,find 返回 undefined 后 spread 会把 metadata 覆盖成
              // {stage:...} 丢掉 episodeId,导致 doGenerate 复用过滤失配、同片段建出第二个任务条目(双任务根因)
              tq.updateTask(entryId, { status: 'pending', metadata: { ...useTaskQueueStore.getState().tasks.find((t) => t.id === entryId)?.metadata, stage: '正在载入衍生参考视频…' } });
              const prev = getPrevVisibleEpisode(get().episodes, item.episodeId);
              if (!prev?.generatedVideoUrl) {
                tq.failTask(entryId, '上一片段视频未生成成功');
                failed.push(`「${item.title}」：上一片段视频未生成成功`);
                advance();
                continue;
              }
              const prepared = await get().prepareDerivativeFirstFrame(item.episodeId);
              if (!prepared) {
                tq.failTask(entryId, '衍生首帧准备失败');
                failed.push(`「${item.title}」：衍生首帧准备失败`);
                advance();
                continue;
              }
              // 准备完成，清掉阶段文案转提交
              tq.updateTask(entryId, { metadata: { ...useTaskQueueStore.getState().tasks.find((t) => t.id === entryId)?.metadata, stage: undefined } });
            }
            // 提交开始：条目转「生成中」（generateEpisodeVideo 会复用同片段最新条目，不重复建行）
            tq.updateTask(entryId, { status: 'running', metadata: { ...useTaskQueueStore.getState().tasks.find((t) => t.id === entryId)?.metadata, stage: undefined } });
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
          message.warning(
            `片段「${item.title}」生成失败，已停止批量生成。可刷新页面后继续剩余片段，或修复该片段后重新批量生成。`,
          );
          return;
        }
        advance();
      }
      queue.status = 'completed';
      persist({ ...queue });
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
      // 同步锁必须在任何 await 之前获取:双击/连点在旧实现的 await 窗口内都通过 running 守卫
      if (startingQueue) {
        console.warn('[batchVideoQueue] 队列正在启动中，忽略重复点击');
        return;
      }
      startingQueue = true;
      try {
        const projectId = get().currentProjectId;
        const episodeNumber = get().currentEpisodeNumber ?? 1;
        if (!projectId || episodes.length === 0) return;
        // 运行中防重入：旧循环与新队列并发会对同一片段各提交一次
        const running = get().batchVideoQueue;
        if (running?.status === 'running') {
          console.warn('[batchVideoQueue] 队列已在运行，忽略重复启动');
          return;
        }
      const seen = new Set<string>();
      const items: BatchVideoQueueItem[] = episodes
        .filter((e) => !e.deleted && !e.generatedVideoUrl)
        .filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)))
        .map((e) => ({ episodeId: e.id, title: e.title || '未命名片段', isDerivative: !!e.isDerivative }));
      if (items.length === 0) return;
      // 排查日志:队列条目全量打印(双任务排查——同标题不同 id 的条目会各提交一次)
      console.log(`[batchVideoQueue] 队列条目 ${items.length} 个: ${items.map((i) => `${i.title}(${i.episodeId.slice(0, 8)})`).join(' | ')}`);
      // 占位错串排查:批量启动时打印每个片段当前的视频URL——若启动前 store 里
      // 已存在「非本片段」的视频URL(历史错写残留),衍生选料会拿错参考视频
      console.log(
        `[batchVideoQueue] 启动时片段视频状态: ${get().episodes
          .filter((e) => !e.deleted)
          .map((e) => `${e.title}=${e.generatedVideoUrl ? e.generatedVideoUrl.split('/').pop() : '(无)'}`)
          .join(' | ')}`,
      );
      // 立即显示整页全局遮罩（与生成剧本同款），队列创建完成后自动关闭。
      // 任务条目由 generateEpisodeVideo 逐个提交时创建（按片段顺序逐个添加），不再预创建
      const { useLoadingStore } = await import('@/shared/stores/useLoadingStore');
      const pageLoading = useLoadingStore.getState();
      pageLoading.show({ title: '正在批量生成视频', description: '正在准备批量生成…' });
      const queue: BatchVideoQueue = {
        v: 1,
        projectId,
        episodeNumber,
        items,
        currentIndex: 0,
        status: 'running',
        startedAt: Date.now(),
      };
      // 旧循环由令牌失效退出；同项目旧持久化记录被本条覆盖
      persist(queue);
      pageLoading.hide();
      const { setTaskPanelOpen } = useTaskQueueStore.getState();
      setTaskPanelOpen(true);
      message.success(`已加入 ${items.length} 个视频生成任务，将按片段顺序逐个生成（含衍生片段自动衔接）`);
      void runQueue(queue);
      } finally {
        startingQueue = false;
      }
    },

    stopBatchVideoQueue: () => {
      const q = get().batchVideoQueue;
      if (!q || q.status !== 'running') return;
      runToken++;
      persist({ ...q, status: 'stopped' });
      // 同时取消正在生成的片段：只停后续队列、在跑片段继续跑（真实 ComfyUI 要 15~30 分钟），
      // 用户视角就是"停止没反应"。cancelEpisodeVideo 会停前端轮询 + 通知后端取消远端任务
      const inflightId = q.items[q.currentIndex]?.episodeId;
      const inflight = inflightId
        ? get().episodes.find((e) => e.id === inflightId)
        : undefined;
      if (inflight?.isGenerating) {
        get().cancelEpisodeVideo(inflightId!);
        message.info('已停止批量生成（正在生成的片段已一并取消）');
      } else {
        message.info('已停止批量生成队列（不再开始新片段）');
      }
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
