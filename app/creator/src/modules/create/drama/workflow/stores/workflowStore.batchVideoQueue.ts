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
import {
  getPrevVisibleEpisode,
  prepareVideoSubmitDeps,
  buildEpisodeVideoSubmitRequest,
  clearCancelledGenerationFlags,
  isDerivativeVideoRefMode,
} from './workflowStore.episode.video';
import { preprocessMinimaxH3IrApi, fetchMinimaxH3IrStatusApi } from '../api/episodeApi';
import { clearVideoQueueApi } from '../api/aiJobApi';
import type { WorkflowState } from './workflowStore';
import { message } from '../../../../../shared/utils/message';

type SetFn = (partial: Partial<WorkflowState> | ((state: WorkflowState) => Partial<WorkflowState>)) => void;
type GetFn = () => WorkflowState;

/** 队列条目（可序列化） */
export interface BatchVideoQueueItem {
  episodeId: string;
  title: string;
  isDerivative: boolean;
  /** 强制重出（「包含已生成」）：片段已有视频也重新生成。
   * 缺省 false：已有视频直接算成功（幂等/续跑语义） */
  force?: boolean;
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

/**
 * 衍生链预检:按「未删除片段的列表序」串行模拟批量执行,找出注定失败的衍生条目。
 * 规则与 runQueue 运行时判定一致(getPrevVisibleEpisode 取最近前序,要求其已有视频);
 * 非衍生条目假定执行成功,为其后的衍生条目提供前序视频。
 * 用途:预判失败的条目不入队/不建任务条目——否则「一点批量,任务历史全是
 * 『上一片段视频未生成成功』的瞬时失败」(前序无视频的衍生条目排队去失败刷屏)。
 */
function precheckDerivativeChain(
  episodes: Array<{ id: string; deleted?: boolean; generatedVideoUrl?: string; isDerivative?: boolean; title?: string }>,
  items: BatchVideoQueueItem[],
): { doomedIds: Set<string>; details: Array<{ title: string; reason: string }> } {
  const doomedIds = new Set<string>();
  const details: Array<{ title: string; reason: string }> = [];
  const inQueue = new Set(items.map((i) => i.episodeId));
  // prevHasVideo = 「紧邻的前一个未删除片段在本批结束后是否有视频」(串行模拟)。
  // 初始 false:首个可见片段没有前序——若它标记衍生,运行时 prev 不存在必失败
  let prevHasVideo = false;
  const visible = episodes.filter((e) => !e.deleted);
  visible.forEach((ep, idx) => {
    if (ep.generatedVideoUrl) {
      prevHasVideo = true;
      return;
    }
    if (!inQueue.has(ep.id)) {
      // 无视频、未删除、却不在本批(理论不该发生,防御:视为链断)
      prevHasVideo = false;
      return;
    }
    if (ep.isDerivative && !prevHasVideo) {
      doomedIds.add(ep.id);
      details.push({
        title: ep.title || ep.id.slice(0, 8),
        reason:
          idx === 0
            ? '首个片段却标记衍生(前序不存在,请关闭该片段的衍生开关)'
            : '前序片段无视频(衍生链断开)',
      });
      // 该条目失败,不为后续提供前序视频
      return;
    }
    // 本条可执行(非衍生,或前序就绪)——假定成功,链路恢复
    prevHasVideo = true;
  });
  return { doomedIds, details };
}

export interface BatchVideoQueueSliceState {
  batchVideoQueue: BatchVideoQueue | null;
}

export interface BatchVideoQueueSliceActions {
  /** 用一批片段启动/重启队列（默认只执行未生成视频的片段；forceIncludeGenerated=true 时按传入集合强制重出，按传入顺序执行） */
  startBatchVideoQueue: (episodes: WorkflowState['episodes'], options?: { forceIncludeGenerated?: boolean }) => Promise<void>;
  /** 停止队列：在跑片段继续完成，不再开始新片段 */
  stopBatchVideoQueue: () => void;
  /** 把片段标记为批量队列已取消：未提交的条目 runQueue 将跳过 */
  cancelBatchVideoItem: (episodeId: string) => void;
  /** 页面挂载时调用：检测到未完成的持久化队列则弹确认，经用户同意后才恢复续跑 */
  resumeBatchVideoQueueIfNeeded: () => void;
  /**
   * 重试某片段的 IR 优化（任务面板 IR 失败条目的「重试」按钮）：
   * 复用/新建 IR 任务条目 → 按当前片段状态重建预热 body → 重新提交优化。
   * 返回是否已受理（在途/无片段等返回 false 并提示）。
   */
  retryIrTask: (episodeId: string) => Promise<boolean>;
}

export function createBatchVideoQueueSlice(set: SetFn, get: GetFn): BatchVideoQueueSliceState & BatchVideoQueueSliceActions {
  // 版本标记:确认当前页面加载的是最新批量队列代码(排查多标签页时先核对这个)
  console.info('[batchVideoQueue] fixes-20261020-11 已加载: 条目失败不熔断(继续后续+任务历史重试按钮)/跳过按钮(运行中条目,复用cancelEpisodeVideo)/IR条目生命周期提取共享(预热+手动重试)/IR预热=任务面板条目(轮询结算)/H3预热覆盖全部片段含衍生/停止=一键清空后端队列/衍生链预检/全链路日志');
  /** 本次页面会话的运行令牌：停止/重启时令牌 +1，旧循环在下一个检查点退出 */
  let runToken = 0;
  /** 启动同步锁：startBatchVideoQueue 首个 await 落库前挡住连点/双击的并发进入
   * （旧写法先查 running 再 await import(loadingStore) 才 persist，await 窗口内
   * 第二次点击同样通过守卫 → 双队列对同一片段各提交一次，ComfyUI 出现 2 个任务） */
  let startingQueue = false;
  /** 本会话已对哪条持久化队列弹过恢复确认（防 effect 重复触发反复弹窗） */
  const promptedQueues = new Set<string>();

  // ===== H3 Context-IR 任务条目生命周期（批量预热与面板「重试」共用出口） =====
  /** episodeId → IR 任务条目id；模块级共享，全部条目终态后共享轮询自动停止 */
  const irEntryByEpisode = new Map<string, string>();
  /** 共享的 IR 条目结算轮询（懒启动，3s 一拍；无在途条目时自我清理） */
  let irPoller: ReturnType<typeof setInterval> | null = null;

  /** 结算所有在途 IR 条目：查后端 status 端点，终态落任务条目，在途计 pollCount + 重试进度 */
  const settleIrEntries = async () => {
    const running = [...irEntryByEpisode.entries()].filter(([, entryId]) => {
      const t = useTaskQueueStore.getState().tasks.find((x) => x.id === entryId);
      return t && (t.status === 'running' || t.status === 'polling');
    });
    if (running.length === 0) return;
    const ids = running.map(([epId]) => epId);
    try {
      const resp = await fetchMinimaxH3IrStatusApi(ids);
      const statuses = (resp as any)?.data || {};
      for (const [epId, entryId] of running) {
        const st = statuses[epId];
        if (!st) continue;
        const t0 = useTaskQueueStore.getState().tasks.find((x) => x.id === entryId);
        const startedAt = t0?.createdAt || Date.now();
        if (st.irProcessed && !st.processing) {
          useTaskQueueStore.getState().completeTask(entryId, { ir: 'completed' }, Date.now() - startedAt);
          console.log(`[batchVideoQueue] IR任务完成 ${t0?.name} episode=${epId.slice(0, 8)}`);
          irEntryByEpisode.delete(epId);
        } else if (!st.processing && st.error) {
          useTaskQueueStore.getState().failTask(entryId, st.error, Date.now() - startedAt);
          console.warn(`[batchVideoQueue] IR任务失败 ${t0?.name}: ${st.error}`);
          irEntryByEpisode.delete(epId);
        } else {
          // 在途（含后端自动重试中）：把重试进度写进条目 metadata，面板轮询区可展示
          useTaskQueueStore.getState().updateTask(entryId, {
            metadata: {
              ...useTaskQueueStore.getState().tasks.find((x) => x.id === entryId)?.metadata,
              irAttempts: st.attempts,
            },
          });
          useTaskQueueStore.getState().incrementPollCount(entryId);
        }
      }
    } catch {
      // 状态查询瞬断:下一轮重试
    }
  };

  /** 懒启动共享结算轮询（幂等） */
  const ensureIrPoller = () => {
    if (irPoller) return;
    irPoller = setInterval(() => {
      if (irEntryByEpisode.size === 0) {
        if (irPoller) {
          clearInterval(irPoller);
          irPoller = null;
        }
        return;
      }
      void settleIrEntries();
    }, 3000);
  };

  /**
   * 发起一个 IR 优化任务条目（预热与「重试」共用出口）：
   * 建/复用条目 → 提交 preprocess → 注册共享轮询至终态结算。
   * 提交即失败（网络/400）直接 failTask（旧实现条目会永远挂在 running，无兜底）；
   * 返回条目 id，无法发起返回 null。
   */
  const launchIrEntry = async (
    episodeId: string,
    title: string,
    body: Parameters<typeof preprocessMinimaxH3IrApi>[1],
    projectId: string,
    reuseEntryId?: string,
  ): Promise<string | null> => {
    const tq = useTaskQueueStore.getState();
    let entryId = reuseEntryId;
    if (!entryId) {
      entryId = tq.addTask({
        type: 'minimaxh3-ir',
        name: `IR优化: ${title}`,
        status: 'running',
        modelVariant: body.model,
        metadata: { episodeId, projectId, projectType: 'drama' },
      });
    } else {
      // 复用旧失败条目：重置为在途，backendId 延续（updateTask 仅 cancelled 同步后端，
      // running 态短暂不一致属已知 cosmetic 限制，终态 complete/fail 会纠正落库记录）
      tq.updateTask(entryId, { status: 'running', error: undefined, pollCount: 0 });
    }
    irEntryByEpisode.set(episodeId, entryId);
    ensureIrPoller();
    console.log(`[batchVideoQueue] IR优化提交 ${title} promptLen=${body.videoPrompt.length} model=${body.model} duration=${body.duration} ratio=${body.ratio || '(默认)'} refImages=${body.referenceImageUrls?.length ?? 0} 复用条目=${!!reuseEntryId}`);
    try {
      const resp = await preprocessMinimaxH3IrApi(episodeId, body);
      const status = resp?.data?.status;
      console.log(`[batchVideoQueue] IR优化响应 ${title}: status=${status ?? JSON.stringify(resp)}`);
      if (status === 'cached') {
        useTaskQueueStore.getState().completeTask(entryId, { ir: 'cached' }, Date.now() - (useTaskQueueStore.getState().tasks.find((x) => x.id === entryId)?.createdAt || Date.now()));
        irEntryByEpisode.delete(episodeId);
      } else if (status === 'skipped') {
        useTaskQueueStore.getState().removeTask(entryId);
        irEntryByEpisode.delete(episodeId);
      }
      return entryId;
    } catch (e: any) {
      // 提交即失败：条目直接结算失败（出现重试按钮），不再等轮询
      useTaskQueueStore.getState().failTask(entryId, e?.message || 'IR 优化提交失败', 0);
      irEntryByEpisode.delete(episodeId);
      console.warn(`[batchVideoQueue] IR优化提交失败 ${title}: ${e?.message}`);
      return null;
    }
  };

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
      const matchesEpisode =
        t.metadata?.episodeId === episodeId || t.metadata?.subId === episodeId;
      if (!matchesEpisode) continue;
      if (
        t.type === 'episode-video' &&
        (t.status === 'failed' || t.status === 'cancelled') &&
        INTERRUPT_ERRORS.has(t.error || '')
      ) {
        tq.removeTask(t.id);
        continue;
      }
      // 陈旧 IR 失败条目 + IR 原因失败的视频条目：重新批量/提交时一并清掉——
      // 否则任务历史会残留上一轮的 Context-IR 失败记录(该片段即将重新优化/生成)
      if (
        t.status === 'failed' &&
        /Context-IR/i.test(t.error || '') &&
        (t.type === 'minimaxh3-ir' || t.type === 'episode-video')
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
    // 续跑兜底预检:停止/刷新期间片段状态可能变化,剩余条目里衍生链断的照旧跳过(不建条目不刷失败)
    const remainingItems = queue.items.slice(queue.currentIndex);
    const preSkipped = precheckDerivativeChain(get().episodes, remainingItems);
    if (preSkipped.doomedIds.size > 0) {
      console.log(`[batchVideoQueue] 续跑预检跳过 ${preSkipped.doomedIds.size} 个衍生链断条目: ${preSkipped.details.map((d) => d.title).join(' | ')}`);
      message.warning(`已跳过 ${preSkipped.doomedIds.size} 个衍生片段（前序片段无视频）：${preSkipped.details.map((d) => `「${d.title}」`).join('')}`);
    }
    setSkipPreview(true);
    // 残留取消标记清理:上一轮「停止批量」给剩余片段加的标记若未被消费,会让本轮
    // 同片段 doGenerate 进门即被静默吞掉(不提交、队列空转、下游衍生连锁失败)
    clearCancelledGenerationFlags(queue.items.map((i) => i.episodeId));
    let succeeded = 0;
    const failed: string[] = [];
    // 运行时衍生链断(前序实际未生成)而静默跳过的片段——不建失败条目,队列结束统一汇总
    const runtimeSkipped: string[] = [];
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
          console.log(`[batchVideoQueue] 跳过条目(已取消) idx=${queue.currentIndex} ${item.title}`);
          advance();
          continue;
        }
        // 预检判定衍生链断（前序无视频,注定失败）：跳过不建条目不刷失败历史
        if (preSkipped.doomedIds.has(item.episodeId)) {
          console.log(`[batchVideoQueue] 跳过条目(衍生链断) idx=${queue.currentIndex} ${item.title}`);
          advance();
          continue;
        }
        let ep = get().episodes.find((e) => e.id === item.episodeId);
        if (!ep || ep.deleted) {
          advance();
          continue;
        }
        // 刷新恢复/重复点击幂等：已有视频直接算成功。
        // force 条目（「包含已生成」强制重出）豁免：旧视频必须真正重新生成
        if (ep.generatedVideoUrl && !item.force) {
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
        // fixes-20261020-12 续跑过渡条目：接管等待期先在任务面板建可见条目，
        // 此前 75s 静默空等是「点击继续就没有后续」的直接观感
        let entryId: string | undefined;
        if (needSubmit) {
          cleanupInterruptedEntries(item.episodeId);
          // 恢复续跑场景：先等恢复机制反查接管（≤75s）。刷新落在「提交返回后、taskId 落库前」
          // 窗口时，片段实际已提交到 ComfyUI 但本地无 taskId——直接重提会重复计费；
          // checkPendingVideoTasks 的反查探测会找回并恢复轮询，等它接管后继续走 waitEpisodeVideoDone。
          // 新鲜启动的队列无此窗口（提交即同步返回 taskId 并落库），等待纯属空耗。
          if (resumed) {
            entryId = useTaskQueueStore.getState().addTask({
              type: 'episode-video',
              name: `生成视频: ${item.title}`,
              status: 'pending',
              modelVariant: ep?.model,
              metadata: {
                episodeId: item.episodeId,
                subId: item.episodeId,
                projectId: queue.projectId,
                stage: '正在接管未完成的生成任务…',
              },
            });
            console.log(`[batchVideoQueue] 续跑接管等待 episode=${item.episodeId} title=${item.title}（最长75s）`);
            // adopt 已快速确认远端任务死亡时（videoTaskStatus=failed、条目已终态失败），
            // 跳过 75s 空等直接重提——避免「正在接管…」挂 75s 后还是重提的纯浪费
            const adoptDead =
              get().episodes.find((e) => e.id === item.episodeId)?.videoTaskStatus ===
              'failed';
            const takeover = adoptDead
              ? 'timeout'
              : await waitForTakeover(item.episodeId, token);
            if (token !== runToken) {
              // 停止/重启：清掉过渡条目，避免任务面板残留 pending 孤儿
              // （cancelEpisodeVideo 只终结 running/polling 条目，pending 不在其列）
              if (entryId) useTaskQueueStore.getState().removeTask(entryId);
              return;
            }
            const cur = get().episodes.find((e) => e.id === item.episodeId);
            if (cur?.generatedVideoUrl && !item.force) {
              if (entryId) useTaskQueueStore.getState().removeTask(entryId);
              succeeded++;
              advance();
              continue;
            }
            needSubmit = !cur || (!cur.isGenerating && !cur.videoTaskId);
            if (!needSubmit) {
              // 已被恢复机制接管：恢复的 polling 条目继续可见，移除过渡条目
              if (entryId) useTaskQueueStore.getState().removeTask(entryId);
              entryId = undefined;
            }
            // needSubmit 时保留过渡条目，下方提交分支复用它（metadata 一致，
            // generateEpisodeVideo 复用同片段最新条目，不会双建行）
          }
          if (needSubmit) {
            // 任务条目提前创建：片段一开始处理就出现在任务历史，避免「上一个完成到下一个开始」
            // 之间（衍生片段截尾帧上传 + 提交 API 耗时十几秒）页面无任何提示、误以为服务停止
            const tq = useTaskQueueStore.getState();
            if (!entryId) {
              entryId = tq.addTask({
                type: 'episode-video',
                name: `生成视频: ${item.title}`,
                status: 'pending',
                modelVariant: get().episodes.find((e) => e.id === item.episodeId)?.model,
                // subId 必传:落库 creator_llm_tasks.sub_id,后端防重(429)按它生效
                metadata: { episodeId: item.episodeId, subId: item.episodeId, projectId: queue.projectId },
              });
            }
            // 衍生片段：上一片段视频必须已生成成功；前序无视频(实际未生成,如前序被
            // 取消/失败)时静默跳过——移除条目而非记失败,避免连锁失败刷屏任务历史
            if (item.isDerivative) {
              // 截上一片段视频尾帧耗时较长（后端下载视频+ffmpeg 截帧+上传素材库），
              // 期间条目显示阶段文案，让用户知道正在载入衍生参考而非卡死
              // 注意:必须用 useTaskQueueStore.getState() 取最新快照——上方 const tq 是 addTask 之前的
              // 旧快照，tq.tasks 里还没有新条目,find 返回 undefined 后 spread 会把 metadata 覆盖成
              // {stage:...} 丢掉 episodeId,导致 doGenerate 复用过滤失配、同片段建出第二个任务条目(双任务根因)
              tq.updateTask(entryId, { status: 'pending', metadata: { ...useTaskQueueStore.getState().tasks.find((t) => t.id === entryId)?.metadata, stage: '正在载入衍生参考视频…' } });
              const prev = getPrevVisibleEpisode(get().episodes, item.episodeId);
              if (!prev?.generatedVideoUrl) {
                console.warn(`[batchVideoQueue] 运行时衍生链断,静默跳过 ${item.title}(前序=${prev?.title || '(无前序)'} 无视频,移除条目不记失败)`);
                tq.removeTask(entryId);
                runtimeSkipped.push(`「${item.title}」`);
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
        if (result.ok) {
          succeeded++;
          console.log(`[batchVideoQueue] ✅条目成功 idx=${queue.currentIndex} ${item.title} (累计 ${succeeded}/${queue.items.length})`);
        } else if (result.error === '已手动取消') {
          // 用户主动取消当前片段：跳过并继续后续片段（不触发失败熔断）
          console.log(`[batchVideoQueue] 条目已取消(继续后续) idx=${queue.currentIndex} ${item.title}`);
          advance();
          continue;
        } else {
          failed.push(`「${item.title}」：${result.error}`);
          console.error(`[batchVideoQueue] ❌条目失败(继续后续片段) idx=${queue.currentIndex} ${item.title} 原因=${result.error}`);
          // 2026-10-20 治理:不再熔断整个队列(此前「一片段失败→全队列停止」表现为
          // 「所有任务卡住」)。失败条目留在任务历史(带重试按钮),队列继续后续片段;
          // 衍生片段前序无视频时,下方运行时衍生链检查会静默跳过,不连锁刷屏。
          if (failed.length === 1) {
            message.warning(`片段「${item.title}」生成失败，已继续后续片段（可在任务历史中点「重试」）`);
          }
          advance();
          continue;
        }
        advance();
      }
      queue.status = 'completed';
      persist({ ...queue });
      console.log(`[batchVideoQueue] 队列结束: 成功 ${succeeded} 失败 ${failed.length} 运行时衍生跳过 ${runtimeSkipped.length}${runtimeSkipped.length > 0 ? `(${runtimeSkipped.join('')})` : ''}`);
      if (runtimeSkipped.length > 0) {
        message.warning(`已跳过 ${runtimeSkipped.length} 个衍生片段（前序片段未生成成功）：${runtimeSkipped.join('')}`);
      }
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

    startBatchVideoQueue: async (episodes, options?: { forceIncludeGenerated?: boolean }) => {
      const forceIncludeGenerated = !!options?.forceIncludeGenerated;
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
      // forceIncludeGenerated=true（「包含已生成」）：调用方已决定目标集合，不得再按
      // generatedVideoUrl 剔除——否则已生成片段被静默跳过，「包含已生成」形同虚设
      // （2026-10-21 实测：勾选后片段1被此处剔除，衍生片段2直接报「请先生成上一个视频」）
      let items: BatchVideoQueueItem[] = episodes
        .filter((e) => !e.deleted && (forceIncludeGenerated || !e.generatedVideoUrl))
        .filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)))
        .map((e) => ({
          episodeId: e.id,
          title: e.title || '未命名片段',
          isDerivative: !!e.isDerivative,
          ...(forceIncludeGenerated ? { force: true } : {}),
        }));
      if (items.length === 0) return;
      // 衍生链预检:串行模拟批量执行,前序无视频的衍生条目注定失败——不入队、不建任务条目,
      // 否则「一点批量,任务历史全是『上一片段视频未生成成功』的瞬时失败」刷屏
      const precheck = precheckDerivativeChain(get().episodes, items);
      if (precheck.doomedIds.size > 0) {
        console.log(`[batchVideoQueue] 衍生链预检剔除 ${precheck.doomedIds.size} 个注定失败条目: ${precheck.details.map((d) => `${d.title}(${d.reason})`).join(' | ')}`);
        items = items.filter((i) => !precheck.doomedIds.has(i.episodeId));
        if (items.length === 0) {
          message.warning('本次批量无可执行片段：衍生片段的前序片段均无视频（衍生链断开），请先生成首个片段或关闭衍生开关');
          return;
        }
        message.warning(`已跳过 ${precheck.doomedIds.size} 个衍生片段（前序片段无视频）：${precheck.details.map((d) => `「${d.title}」`).join('')}`);
      }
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

      // H3 Context-IR 并行预热(仅新启动,续跑不预热):IR 与 ComfyUI 不同,MiniMax 云端
      // 支持多任务并发——批量开始即把 IR 同时发出,20~95s/个的耗时被并行化;视频仍由
      // runQueue 从片段1开始串行,轮到某段时 IR 大概率已完成入表,adapter 直接复用。
      // 衍生片段按参考模式区分(fixes-20261022-1):
      // - 视频延长模式(derivativeRefMode='video'):上一片段视频 URL 只传 ComfyUI 参考
      //   视频槽,不进 IR 输入,IR 输入(提示词+参考图)启动即定,可预热。
      // - 首帧参考模式(默认 first_frame):IR 输入包含「截取的上一视频尾帧(图1)+『首帧
      //   严格参考 [图1]』引导语」,而尾帧要等 runQueue 轮到该片段时才截取(prepareDerivative
      //   FirstFrame),启动时预热的是无首帧版本,提交时必 miss 再 IR 一遍——预热结果必然
      //   被 reset 作废(纯浪费一次 MiniMax 调用),故一律不预热,提交时现场 IR/续查复用。
      const h3PrewarmExcluded: string[] = [];
      const h3PrewarmItems = items.filter((it) => {
        const ep = get().episodes.find((e) => e.id === it.episodeId);
        const model = get().videoModels.find((m) => m.id === ep?.model);
        if (model?.supports?.context_ir !== true) return false;
        if (ep?.isDerivative && !isDerivativeVideoRefMode(ep)) {
          h3PrewarmExcluded.push(it.title);
          return false;
        }
        return true;
      });
      if (h3PrewarmExcluded.length > 0) {
        console.log(
          `[batchVideoQueue] H3 预热排除 ${h3PrewarmExcluded.length} 个首帧参考模式衍生片段(IR 输入依赖运行时截帧,启动预热必被作废,提交时现场处理): ${h3PrewarmExcluded.join(' | ')}`,
        );
      }
      if (h3PrewarmItems.length > 0) {
        console.log(`[batchVideoQueue] H3 Context-IR 并行预热 ${h3PrewarmItems.length}/${items.length} 个片段(MiniMax 云端并发): ${h3PrewarmItems.map((i) => i.title).join(' | ')}`);
        const prewarmStartedAt = Date.now();
        void Promise.allSettled(
          h3PrewarmItems.map(async (it) => {
            const deps = prepareVideoSubmitDeps(get, it.episodeId);
            if (!deps) {
              console.warn(`[batchVideoQueue] 预热跳过 ${it.episodeId}: deps 构造失败`);
              return;
            }
            const plan = buildEpisodeVideoSubmitRequest(deps, it.episodeId);
            // 防御:空提示词不预热(后端会 400);NaN/Infinity 时长省略(后端按默认处理)
            if (!plan.prewarm.videoPrompt?.trim()) {
              console.warn(`[batchVideoQueue] 预热跳过 ${it.title}: 提示词为空`);
              return;
            }
            const rawDur = Number(plan.prewarm.duration);
            const body = {
              ...plan.prewarm,
              duration: Number.isFinite(rawDur) && rawDur > 0 ? rawDur : undefined,
            };
            await launchIrEntry(it.episodeId, it.title, body, projectId);
          }),
        ).then((results) => {
          const failed = results.filter((r) => r.status === 'rejected').length;
          console.log(`[batchVideoQueue] 预热请求全部受理完成 用时=${Date.now() - prewarmStartedAt}ms 失败=${failed}(提交即失败的条目已标失败可点重试;视频轮到该片段时 adapter 仍会兜底 IR)`);
        });
      }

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
      // 一键清空后端视频队列(兜底):清扫僵尸 Bull 任务(jobId 元数据丢失时逐个取消
      // 已失效)——守卫等待队列全清 + 在途 IR 中止 + waiting/delayed 视频任务移除 +
      // 活跃任务预置取消标记(Bull 重试在检查点被 discard,不再复活/不再重复提交 ComfyUI)
      clearVideoQueueApi()
        .then((resp) => {
          const d = (resp as any)?.data;
          console.log(`[stopBatchVideoQueue] 后端队列已清空: 守卫等待=${d?.cancelledWaiting ?? '?'} 活跃预置取消=${d?.markedActive ?? '?'} Bull移除=${d?.removedBull ?? '?'} IR中止已触发`);
        })
        .catch((e) => {
          console.warn(`[stopBatchVideoQueue] 后端清空请求失败(忽略,逐个取消兜底): ${e?.message}`);
        });
      // 终结队列「剩余全部」条目(含 currentIndex):cancelEpisodeVideo 已幂等——
      // isGenerating 的在跑片段停轮询+通知后端取消远端任务/排队 job(只停队列不取消的话,
      // 真实 ComfyUI 还要跑 15~30 分钟,"停止没反应");非 generating 的仅做本地终结
      // (条目置 cancelled 落库/拦截瞬态重试/标记 cancelledIds),覆盖提交在途与重试等待竞态
      const remaining = q.items.slice(q.currentIndex);
      console.log(`[stopBatchVideoQueue] 停止令牌++(runToken=${runToken}) 剩余 ${remaining.length} 条(currentIndex=${q.currentIndex}, 总 ${q.items.length}): ${remaining.map((i, k) => `${q.currentIndex + k}.${i.title}${get().episodes.find((e) => e.id === i.episodeId)?.isGenerating ? '[生成中]' : '[未开始]'}`).join(' | ')}`);
      let cancelledRunning = 0;
      for (let i = q.currentIndex; i < q.items.length; i++) {
        const itemId = q.items[i].episodeId;
        if (get().episodes.find((e) => e.id === itemId)?.isGenerating) {
          cancelledRunning++;
        }
        get().cancelEpisodeVideo(itemId);
      }
      console.log(`[stopBatchVideoQueue] 全量终结完成: 在跑取消 ${cancelledRunning} 个, 未开始本地终结 ${remaining.length - cancelledRunning} 个(条目置cancelled+落库/拦截重试/标记跳过)`);
      if (cancelledRunning > 0) {
        message.info(`已停止批量生成（${cancelledRunning} 个正在生成的片段已一并取消）`);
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
          // fixes-20261020-12：守卫豁免让恢复机制可能在确认前已接管在途任务——
          // 用户明确选择停止时须一并取消（与 stopBatchVideoQueue 语义对齐），
          // 否则远端任务继续跑且完成会写回视频。cancelEpisodeVideo 幂等。
          const current = q.items[q.currentIndex];
          if (current) get().cancelEpisodeVideo(current.episodeId);
          message.info('已停止未完成的批量生成队列');
        },
      });
    },

    retryIrTask: async (episodeId) => {
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep || ep.deleted) {
        message.warning('片段不存在（可能已删除），无法重试 IR 优化');
        return false;
      }
      // 在途 IR（本轮批量预热/正在重试中）：不重复提交，避免双任务条目
      // （后端 inflight 单飞兜底，这里只是前置提示，让按钮点击有明确反馈）
      const activeIr = useTaskQueueStore.getState().tasks.find(
        (t) =>
          t.type === 'minimaxh3-ir' &&
          t.metadata?.episodeId === episodeId &&
          ['pending', 'running', 'polling'].includes(t.status),
      );
      if (activeIr) {
        message.info('该片段正在优化中，请稍候…');
        return false;
      }
      const deps = prepareVideoSubmitDeps(get, episodeId);
      if (!deps) {
        message.warning('构造 IR 优化参数失败，请检查片段配置');
        return false;
      }
      const plan = buildEpisodeVideoSubmitRequest(deps, episodeId);
      if (!plan.prewarm.videoPrompt?.trim()) {
        message.warning('片段提示词为空，无法重试 IR 优化');
        return false;
      }
      const rawDur = Number(plan.prewarm.duration);
      const body = {
        ...plan.prewarm,
        duration: Number.isFinite(rawDur) && rawDur > 0 ? rawDur : undefined,
      };
      // 复用最近的失败 IR 条目（backendId/落库记录延续），没有则新建
      const failedIr = useTaskQueueStore
        .getState()
        .tasks.filter(
          (t) =>
            t.type === 'minimaxh3-ir' &&
            t.metadata?.episodeId === episodeId &&
            t.status === 'failed',
        )
        .sort((a, b) => b.createdAt - a.createdAt)[0];
      const projectId = get().currentProjectId;
      if (!projectId) {
        message.warning('项目未加载，无法重试');
        return false;
      }
      console.log(`[batchVideoQueue] retryIrTask 手动重试 IR episode=${episodeId.slice(0, 8)} title=${ep.title} 复用条目=${failedIr?.id || '(新建)'}`);
      const entryId = await launchIrEntry(
        episodeId,
        ep.title || '未命名片段',
        body,
        projectId,
        failedIr?.id,
      );
      return !!entryId;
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
