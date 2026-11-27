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
  prewarmH3IrItems,
  clearCancelledGenerationFlags,
  // 失联检测判据：片段是否还有轮询链在跑（2026-11-07 起该表在 episode.video 侧维护）
  isEpisodeVideoChainActive,
  type EpisodeVideoSubmitPlan,
} from './workflowStore.episode.video';
// fixes-20261024-1: IR 任务条目生命周期已提取到 workflowStore.irEntry.ts(模块级共享,
// 供批量预热/单片段生成/面板重试三条路径共用),本文件闭包内原定义已删除。
import { clearVideoQueueApi } from '../api/aiJobApi';
import { announceEpisodeDone, announceBatchFinished } from '../voice/voiceAnnouncer';
import type { WorkflowState } from './workflowStore';
import { message } from '../../../../../shared/utils/message';
import { workerSleep } from '../../../../../shared/utils/workerTimer';
import { userStorage } from '../../../../../shared/utils/userScopedStorage';
import {
  launchIrEntry,
  irModelClassOf,
  isIrEntryAccepted,
} from './workflowStore.irEntry';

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
  /**
   * 最近一次活跃时间（每次持久化时刷新，2026-11-08）。
   *
   * 用途：页面刷新后判断「这条队列是不是刚刚还在跑」——
   * 刚跑过（≤ AUTO_RESUME_WINDOW_MS）说明用户的意图仍然是新鲜的（刷新是误操作），
   * 自动续跑；很久没动过则必须先问一句（避免隔天打开项目就自动提交一批视频）。
   * 只看 startedAt 不准：批量可能已跑了几小时，但每一刻都在正常产出。
   */
  lastActivityAt?: number;
  /** 已被用户取消的片段（未提交的 runQueue 跳过，不再提交 API） */
  cancelledIds?: string[];
  /**
   * 建队阶段预检剔除的片段（衍生链断：前序无视频，注定失败）。
   * 这些片段未入队 → 结束播报必须把它们计入「跳过」，
   * 否则语音会说「全部片段已经生成完毕」而实际有片段没生成。
   */
  preSkipped?: { count: number; titles: string[] };
}

/**
 * 批量队列持久化 key。
 * 登录隔离（2026-11-26）：经 userStorage 注入当前用户前缀（sl_u{uid}_…），
 * 换账号登录后读不到其他用户在本机留下的批量队列——否则队列「复活续跑」
 * 会把他人项目的任务条目建到自己名下（任务面板混入他人任务的真实来源之一）。
 * 扫描方（taskQueueStore / isEpisodeInRunningBatchQueue / video.ts）用
 * BATCH_QUEUE_KEY_PREFIX 同口径匹配，改动时必须同步。
 */
export const BATCH_QUEUE_KEY_PREFIX = 'shotlib:batch-video-queue:';
const storageKey = (projectId: string, episodeNumber: number) =>
  `${userStorage.getUserPrefix()}${BATCH_QUEUE_KEY_PREFIX}${projectId}:${episodeNumber}`;

/**
 * 「自动续跑」窗口（毫秒）：持久化队列最近一次活跃时间距今小于此值，
 * 页面刷新后即自动续跑（刷新是误操作，用户「把这批视频生成完」的意图未变）。
 * 超过此值仍需用户确认（隔天打开项目不该自动提交一批视频）。
 */
const AUTO_RESUME_WINDOW_MS = 30 * 60 * 1000;

/**
 * 单片段等待终态的最长时长（毫秒）。
 *
 * 取 6.5h，与前端自身的最坏预算对齐（Bull 链 maxWaitMs 3h + Phase2 maxAttempts 1080×10s=3h，
 * 再加提交本身的耗时）。后端愿意等满 5h 的任务前端不该提前砍掉 —— 砍掉之后后端仍在生成、
 * 费用已花，而晚到的结果会被「过期写回守卫」丢弃（片段已不是生成态）→ 纯浪费。
 * 实测 H3 720p 的 15s 片段要 45+ 分钟，90min/2h/5h 都会砍掉合法的长片段。
 *
 * ⚠️ 这条上限是「批量只生成一个就停住」的最后一道兜底：
 * 完成信号（片段 isGenerating 翻 false + 写回 URL）一旦丢失，
 * waitEpisodeVideoDone 的等待就是无限的 → 队列永远不再提交后续片段。
 * 注：现实的冻结场景由「失联检测(20s)」「轮询链停滞检测(180s)」提前收敛，
 * 本上限只兜「链活着但远端一直没出结果」的极端情况。
 */
const EPISODE_WAIT_TIMEOUT_MS = 6.5 * 60 * 60 * 1000;

/**
 * 「片段生成中但无人认领」的连续宽限时间（毫秒）。
 *
 * 无人认领 = 任务面板里没有任何活跃条目（pending/running/polling）认领该片段。
 * 正常路径下队列在提交前就建好了条目，条目在则有人管；条目消失只可能是
 * 用户在任务面板点了「清空历史」或条目被删 → 轮询链随之退出 → 完成信号永远不会来。
 * 连续超过该宽限即判失败并推进，绝不无限死等。
 */
const ORPHAN_GENERATING_GRACE_MS = 20 * 1000;

/**
 * 「条目还在但轮询链已死」的判定窗口（毫秒）。
 *
 * 僵尸条目：状态仍停在 polling/running（认领成立 → 上面的失联检测抓不到），
 * 但真正的轮询链早已退出（条目被改状态/被删/链异常中止）。
 * 活链每轮都会 `incrementPollCount`（Bull 阶段 5s 一拍、Phase2 10s 一拍），
 * 所以「pollCount 长时间不增长」就是链已死的可观测征兆。
 * 取 180s：提交请求本身可能同步跑 IR（20~95s）后才返回，那段时间还没有轮询。
 */
const POLL_PROGRESS_STALL_MS = 180 * 1000;

/** 该片段是否有活跃任务条目在认领（条目被清空即无人认领） */
const hasActiveVideoTaskEntry = (episodeId: string): boolean =>
  useTaskQueueStore.getState().tasks.some(
    (t) =>
      t.type === 'episode-video' &&
      (t.metadata?.episodeId === episodeId || t.metadata?.subId === episodeId) &&
      (t.status === 'pending' || t.status === 'running' || t.status === 'polling'),
  );

/** 该片段认领条目当前的轮询计数（用于判断轮询链是否还活着） */
const videoTaskPollCountOf = (episodeId: string): number => {
  const entries = useTaskQueueStore.getState().tasks.filter(
    (t) =>
      t.type === 'episode-video' &&
      (t.metadata?.episodeId === episodeId || t.metadata?.subId === episodeId) &&
      (t.status === 'pending' || t.status === 'running' || t.status === 'polling'),
  );
  return entries.reduce((max, t) => Math.max(max, t.pollCount || 0), 0);
};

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
  /** 「首帧进 IR」开关（2026-11-23）：includeFirstFrameInIr=true 时本次 IR 的参考图输入并入首帧图 */
  retryIrTask: (episodeId: string, opts?: { includeFirstFrameInIr?: boolean }) => Promise<string | null>;
}

export function createBatchVideoQueueSlice(set: SetFn, get: GetFn): BatchVideoQueueSliceState & BatchVideoQueueSliceActions {
  // 版本标记:确认当前页面加载的是最新批量队列代码(排查多标签页时先核对这个)
  console.info('[batchVideoQueue] fixes-20261024-1 已加载: IR条目生命周期提取至workflowStore.irEntry.ts(模块级,批量预热/单片段生成/面板重试三路径共用)/单片段生成同建IR任务条目(面板可见)/在途结算轮询诊断埋点(irDiag开关+tqTrace); 原fixes-20261020-11: 条目失败不熔断(继续后续+任务历史重试按钮)/跳过按钮(运行中条目,复用cancelEpisodeVideo)/IR预热=任务面板条目(轮询结算)/H3预热覆盖全部片段含衍生/停止=一键清空后端队列/衍生链预检/全链路日志');
  /** 本次页面会话的运行令牌：停止/重启时令牌 +1，旧循环在下一个检查点退出 */
  let runToken = 0;
  /** 启动同步锁：startBatchVideoQueue 首个 await 落库前挡住连点/双击的并发进入
   * （旧写法先查 running 再 await import(loadingStore) 才 persist，await 窗口内
   * 第二次点击同样通过守卫 → 双队列对同一片段各提交一次，ComfyUI 出现 2 个任务） */
  let startingQueue = false;
  /** 本会话已对哪条持久化队列弹过恢复确认（防 effect 重复触发反复弹窗） */
  const promptedQueues = new Set<string>();

  // fixes-20261024-1: IR 条目生命周期已提取到 workflowStore.irEntry.ts(模块级共享)

  const persist = (queue: BatchVideoQueue | null) => {
    if (!queue) {
      set({ batchVideoQueue: null });
      return;
    }
    // 刷新活跃度时间戳（2026-11-08）：页面刷新后据此判断「队列刚刚还在跑」→ 自动续跑
    const stamped = { ...queue, lastActivityAt: Date.now() };
    set({ batchVideoQueue: stamped });
    try {
      localStorage.setItem(storageKey(queue.projectId, queue.episodeNumber), JSON.stringify(stamped));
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
   * 「清除全部历史任务」联动（2026-11-18）：
   * 任务抽屉清空全部历史时广播该事件——批量队列必须停下，否则：
   * ① 队列下一拍 persist 又把队列缓存写回 localStorage（清除完刷新，任务又回来）；
   * ② 队列继续给后续片段建新任务条目（清空后立刻又冒出一批）。
   * 只停本地队列循环，**不**清后端队列（不取消已在生成的远端任务，避免副作用）。
   */
  if (typeof window !== 'undefined') {
    window.addEventListener('shotlib:clear-all-task-history', () => {
      const q = get().batchVideoQueue;
      const remaining = q ? q.items.length - q.currentIndex : 0;
      console.log(
        `[batchVideoQueue] 收到「清除全部历史任务」事件，停止本地队列（status=${q?.status ?? '无队列'} 剩余=${remaining} 条）`,
      );
      if (!q || q.status !== 'running') return;
      runToken++; // 运行循环在下一个检查点退出
      persist({ ...q, status: 'stopped' });
    });
  }

  /**
   * 续跑一条持久化队列（页面刷新/恢复确认后统一出口，2026-11-08）。
   *
   * @param mode 'auto' = 刚刚还在跑，刷新是误操作 → 自动续跑并告知用户
   *             'manual' = 用户在弹窗里点了「继续生成」
   */
  const startPersistedQueue = (
    q: BatchVideoQueue,
    remaining: number,
    mode: 'auto' | 'manual',
  ) => {
    if (get().batchVideoQueue?.status === 'running') return;
    persist(q);
    if (mode === 'auto') {
      message.info(
        `已自动继续上次的批量生成（剩余 ${remaining} 个片段）。刷新页面不会再中断批量。`,
      );
    } else {
      message.info(`继续批量生成队列（剩余 ${remaining} 个片段），将按片段顺序逐个生成`);
    }
    // fixes-20261023-2:续跑补齐 IR 预热(与新启动共用出口)。此前续跑零预热,
    // 每个片段轮到提交时 adapter 发现缓存行失配(或不存在)→ 串行重跑 5 分钟 IR,
    // 批量节奏从「每片段≈生成时长」劣化为「每片段≈生成+5min」。
    prewarmH3IrItems(q.items.slice(q.currentIndex), q.projectId, '续跑');
    void runQueue(q, true);
  };

  /**
   * 等待片段视频出终态。
   * generateEpisodeVideo 只保证提交+启动轮询，完成需要自行等待：
   * isGenerating=false 且有 generatedVideoUrl 即成功；否则取 videoTaskError。
   *
   * ⚠️ 本函数必须有上界（2026-11-07 修复）：
   * 旧实现是无限 for(;;) 循环，只认片段 isGenerating 翻 false。
   * 一旦完成信号丢失（用户在任务面板点「清空历史」→ 条目被删 → 轮询链退出 →
   * 片段永远停在 isGenerating=true；或写回被「过期写回守卫」丢弃），
   * 等待就是无限的 → 批量队列永远卡在当前片段，后续片段一个都不再提交
   * （用户实测：批量生成视频只生成一个就停住）。
   * 现在：①「生成中但无条目认领」连续超过宽限 → 判失败推进；
   *      ② 总等待超过 EPISODE_WAIT_TIMEOUT_MS → 判失败推进。
   * 两者都只让当前条目失败，后续条目照常提交（队列本就不熔断）。
   */
  const waitEpisodeVideoDone = async (
    episodeId: string,
    token: number,
  ): Promise<{ ok: boolean; error?: string }> => {
    const deadline = Date.now() + EPISODE_WAIT_TIMEOUT_MS;
    /** 连续「生成中且无人认领」的起点（0 = 当前不处于失联态） */
    let orphanSince = 0;
    /** 上一轮看到的轮询计数（活链每轮递增） */
    let lastPollCount = -1;
    /** 轮询计数连续不增长的起点（0 = 当前轮询有进展） */
    let pollStalledSince = 0;
    /** 上一次心跳日志的时间（每 15s 打一条，便于从 Console 一眼看出队列卡在哪） */
    let lastBeatAt = 0;
    const startedAt = Date.now();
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
        if (!ep.generatedVideoUrl) {
          // 失败快照:进入失败分支前打印片段状态全貌——「跳段」排查线索(真实失败 vs 误判),
          // 配合下方 runQueue 的 ❌条目失败 日志一起看
          console.warn(
            `[batchVideoQueue] waitEpisodeVideoDone 判定失败快照 ep=${episodeId} title=${ep.title} isGenerating=${ep.isGenerating} videoTaskStatus=${ep.videoTaskStatus ?? '无'} videoTaskError=${ep.videoTaskError ?? '无'}`,
          );
        }
        return ep.generatedVideoUrl ? { ok: true } : { ok: false, error: ep.videoTaskError || '生成失败' };
      }
      // 队列心跳日志（2026-11-08）：每 15s 打一条，把「队列在等谁 / 链在不在 / 条目在不在 /
      // 轮询计数有没有涨 / 已等多久」一次性打全 —— 下次再出现「只生成一个就停住」，
      // 把这几行贴出来就能定位，不必再翻后端日志反推。
      if (Date.now() - lastBeatAt > 15000) {
        lastBeatAt = Date.now();
        console.log(
          `[batchVideoQueue] 等待心跳 episode=${episodeId.slice(0, 8)} title=${ep.title} ` +
          `已等=${Math.round((Date.now() - startedAt) / 1000)}s ` +
          `isGenerating=${ep.isGenerating} hasVideo=${!!ep.generatedVideoUrl} ` +
          `活链=${isEpisodeVideoChainActive(episodeId)} 条目认领=${hasActiveVideoTaskEntry(episodeId)} ` +
          `pollCount=${videoTaskPollCountOf(episodeId)}`,
        );
      }
      // 失联检测:片段还在「生成中」,但**没有任何轮询链在跑**（完成信号不会再来的唯一可观测征兆）
      // ⚠ 判据必须是「活链」而不是「任务条目」：
      //   Phase2 链（pollVideoTaskStatus）全程不检查条目存在性，条目被删（用户点「清除全部」）
      //   后它照常轮询并写回视频；若拿条目当代理，会把健康的 Phase2 链误判成失联
      //   → 队列提前推进 → 两个片段并发生成（破坏串行不变量）+ 假失败提示。
      const chainActive = isEpisodeVideoChainActive(episodeId);
      if (chainActive) {
        // 有活链在跑 → 完全信任它：链要么写回结果（isGenerating 翻 false → 队列推进），
        // 要么自己判失败并复位片段。队列不二次判定（否则会误杀健康的慢任务）。
        orphanSince = 0;
        pollStalledSince = 0;
        lastPollCount = videoTaskPollCountOf(episodeId);
      } else {
        const claimed = hasActiveVideoTaskEntry(episodeId);
        if (!claimed) {
          // 无链 + 无条目：条目被清空/被删 → 轮询链退出 → 完成信号不会再来
          if (!orphanSince) {
            orphanSince = Date.now();
            console.warn(
              `[batchVideoQueue] waitDone 失联预警 episode=${episodeId} title=${ep.title} 片段仍在生成中但无轮询链在跑(任务条目可能被清空),宽限 ${ORPHAN_GENERATING_GRACE_MS / 1000}s 后判失败推进`,
            );
          } else if (Date.now() - orphanSince > ORPHAN_GENERATING_GRACE_MS) {
            console.error(
              `[batchVideoQueue] waitDone 判定失联失败 episode=${episodeId} title=${ep.title} 连续 ${Math.round((Date.now() - orphanSince) / 1000)}s 无轮询链认领,放弃等待并推进后续片段`,
            );
            return { ok: false, error: '生成任务已失去跟踪（轮询已终止），请在任务历史中重试该片段' };
          }
        } else {
          // 僵尸条目:条目还在（认领成立）但没有链在跑 → pollCount 不会再涨
          // ——活链每轮都会递增 pollCount（Bull 5s/Phase2 10s 一拍），长期不增长即链已死。
          // 窗口取 180s:提交请求本身可能同步跑 IR（20~95s）后才返回,那段时间还没有链。
          const pollCount = videoTaskPollCountOf(episodeId);
          if (pollCount !== lastPollCount) {
            lastPollCount = pollCount;
            pollStalledSince = 0;
          } else {
            if (!pollStalledSince) pollStalledSince = Date.now();
            else if (Date.now() - pollStalledSince > POLL_PROGRESS_STALL_MS) {
              console.error(
                `[batchVideoQueue] waitDone 判定轮询链停滞 episode=${episodeId} title=${ep.title} pollCount 停在 ${pollCount} 超过 ${POLL_PROGRESS_STALL_MS / 1000}s,放弃等待并推进后续片段`,
              );
              return { ok: false, error: '生成轮询已停滞（任务失去跟踪），请在任务历史中重试该片段' };
            }
          }
        }
      }
      // 总等待上限兜底:远端仍在跑但完成信号丢失时的最后一道闸
      if (Date.now() > deadline) {
        console.error(
          `[batchVideoQueue] waitDone 等待超时 episode=${episodeId} title=${ep.title} 超过 ${EPISODE_WAIT_TIMEOUT_MS / 60000}min 未出终态,判失败推进`,
        );
        return { ok: false, error: '等待视频生成结果超时' };
      }
      // 后台 tab 防节流:主线程 setTimeout 在隐藏≥5分钟后被 Chrome 降为 1 次/分钟,推进变分钟级
      await workerSleep(2000);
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
      await workerSleep(2000);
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
      // 令牌失效（被「停止」/「清除全部历史」停掉）后不得再回写队列缓存：
      // 否则内存里的 queue.status 仍是 'running'，persist 会把 running 写回 localStorage
      // → 用户刷新后 resumeBatchVideoQueueIfNeeded 判定「刚刚还在跑」→ 自动续跑一批提交
      // （幻影批量提交，本仓库历史确诊根因之一）。
      if (token !== runToken) {
        console.warn(
          `[batchVideoQueue] 令牌失效，advance 不再回写队列缓存（status=${queue.status}）`,
        );
        return;
      }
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
        if (token !== runToken) {
          // 退出原因必须留痕（2026-11-08）：此前所有退出路径都是静默 return，
          // 「只生成一个就停住」时 Console 里什么都没有，只能靠后端日志反推。
          console.warn(
            `[batchVideoQueue] 队列退出：令牌失效(被停止或被新队列接管) idx=${queue.currentIndex}/${queue.items.length}`,
          );
          return;
        }
        // 项目/分集切换：挂起循环；回到原项目时由 resumeBatchVideoQueueIfNeeded 续跑
        if (get().currentProjectId !== queue.projectId || (get().currentEpisodeNumber ?? 1) !== queue.episodeNumber) {
          console.warn(
            `[batchVideoQueue] 队列退出：项目/分集已切换 idx=${queue.currentIndex}/${queue.items.length} ` +
            `(队列项目=${queue.projectId} 当前=${get().currentProjectId} 分集=${queue.episodeNumber}→${get().currentEpisodeNumber})`,
          );
          return;
        }
        // 片段数据尚未就绪（页面刚加载/恢复时 hydration 未完成）：最多等 60s
        if (get().episodes.length === 0) {
          const deadline = Date.now() + 60000;
          while (get().episodes.length === 0 && Date.now() < deadline) {
            if (token !== runToken) return;
            await workerSleep(500);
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
                resolution: ep?.videoResolution,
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
                metadata: {
                  episodeId: item.episodeId,
                  subId: item.episodeId,
                  projectId: queue.projectId,
                  resolution: ep?.videoResolution,
                },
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
              // 批量生成视频不支持「首帧进 IR」（用户 2026-11-23 指令）：强制基础态，
              // 批量场景首帧是运行时产物（上一片段视频尾帧），带上必与预热失配 → IR 双跑计费。
              await get().generateEpisodeVideo(item.episodeId, undefined, { disableIrFirstFrame: true });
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
          // 语音播报（可选开关）：此刻视频已写回片段（片段 tab 的绿点出现），
          // 播报「片段N已经生成完毕」。播报失败不阻断队列。
          void announceEpisodeDone(item.episodeId);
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
      // 语音播报（可选开关）：整批结束播报一次汇总
      // （全部成功播「全部片段已经生成完毕」；有失败/跳过则播实际数字，不谎报完成）
      // 跳过总数 = 运行期衍生链断 + 运行期预检跳过 + 建队期预检剔除（后者未入队，不在 items 里）
      const skippedTotal =
        runtimeSkipped.length + preSkipped.doomedIds.size + (queue.preSkipped?.count ?? 0);
      void announceBatchFinished(succeeded, failed.length, skippedTotal);
    } catch (e) {
      // 异常必须带调用栈留痕（2026-11-08）：此前只弹一个 toast，Console 里没有堆栈
      console.error(
        `[batchVideoQueue] 队列异常终止 idx=${queue.currentIndex}/${queue.items.length}`,
        e,
      );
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
      // 预检剔除数记进队列（结束语音播报要如实报「跳过N个」，不能谎报全部完成）
      const preSkippedCount = precheck.doomedIds.size;
      const preSkippedTitles = precheck.details.map((d) => d.title);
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
        ...(preSkippedCount > 0 ? { preSkipped: { count: preSkippedCount, titles: preSkippedTitles } } : {}),
      };
      // 旧循环由令牌失效退出；同项目旧持久化记录被本条覆盖
      persist(queue);

      // H3 Context-IR 并行预热(仅新启动,续跑不预热):IR 与 ComfyUI 不同,MiniMax 云端
      // 支持多任务并发——批量开始即把 IR 同时发出,20~95s/个的耗时被并行化;视频仍由
      // runQueue 从片段1开始串行,轮到某段时 IR 大概率已完成入表,adapter 直接复用。
      // fixes-20261023-1→20261024-1:衍生片段(含 first_frame 模式)不再排除预热,且 IR 输入
      // 改为契约式基础态——前端按 model.supports.context_ir 门控,衍生尾帧走 derivativeFirstFrames
      // 字段不进预热 body,IR 输入启动即定(不含运行时截帧的尾帧),预热与提交天然同源,
      // 缓存签名稳定;尾帧由 ComfyUI 适配器在 IR 返回后追加拼接(后端剥离机制已移除)。
      // 预热 body 仍是 buildEpisodeVideoSubmitRequest 的 prewarm(基础态,与提交基础部分字节级一致)。
      // fixes-20261023-2:预热逻辑提取为 prewarmH3IrItems,与续跑路径共用(此前续跑零预热
      // → 每个片段提交时串行重跑 5 分钟 IR,实测片段17 拖出近 7 分钟提交空窗)。
      prewarmH3IrItems(items, projectId, '并行');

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

      // ⚠⚠️ 2026-11-08 实测修正（本次「只生成一个就停住」的真凶之一）：
      // 页面刷新会**销毁批量队列的运行循环**（队列只持久化状态，恢复需用户点确认）。
      // 用户实测时反复刷新页面（07:25 / 07:26 / 07:31 / 07:57 / 07:59×2 / 08:15 / 08:16 共 8 次），
      // 每次刷新都把正在跑的批量打断 → 表现为「每次只生成一个就停住」。
      // ⇒ 队列**刚刚还在跑**（活跃度在 AUTO_RESUME_WINDOW_MS 内）时，刷新显然是误操作，
      //   用户的意图（把这批 N 个视频生成完）没有变 → **自动续跑**，并明确告知。
      // ⇒ 很久没动过的队列（隔天打开项目等）仍必须先问一句：
      //   「点分集 tab 即自动提交一批视频」是幻影提交根因，涉及真实 AI 计费，不能静默。
      const lastActive = q.lastActivityAt || q.startedAt || 0;
      const recentlyActive = Date.now() - lastActive < AUTO_RESUME_WINDOW_MS;
      if (recentlyActive) {
        console.log(
          `[batchVideoQueue] 检测到刚刚还在跑的批量队列（${Math.round((Date.now() - lastActive) / 1000)}s 前有活动），自动续跑（剩余 ${remaining} 个）`,
        );
        startPersistedQueue(q, remaining, 'auto');
        return;
      }

      // 静默自动恢复是"点分集 tab 即自动提交批量任务"的幻影提交根因——
      // 批量生成涉及真实 AI 计费，必须经用户确认后才续跑
      Modal.confirm({
        title: '检测到未完成的批量生成',
        content: `上次有 ${remaining} 个片段的视频批量生成未完成，是否继续？（不涉及的任务可点停止）`,
        okText: '继续生成',
        cancelText: '停止队列',
        onOk: () => {
          if (get().batchVideoQueue?.status === 'running') return;
          startPersistedQueue(q, remaining, 'manual');
        },
        onCancel: () => {
          // ⚠ 2026-11-08：关闭弹窗（ESC / 误点遮罩）**不再销毁队列**。
          //   旧实现在这里把队列置 stopped 并取消在途的远端生成 —— 用户只是关了个弹窗，
          //   整批就被判死，且无法再恢复（下次刷新队列已 stopped → 不再提示）。
          //   现在：保留持久化队列（仍可续跑），远端在途任务也不取消
          //   （它本来就在正常生成，取消反而浪费已付的费用）。
          //   要真正停止，请点页面上的「停止生成」按钮（走 stopBatchVideoQueue）。
          persist({ ...q });
          message.info('批量队列已保留，可随时点「继续生成」恢复；如需终止请点「停止生成」');
        },
      });
    },

    retryIrTask: async (episodeId, opts?: { includeFirstFrameInIr?: boolean }) => {
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep || ep.deleted) {
        message.warning('片段不存在（可能已删除），无法重试 IR 优化');
        return null;
      }
      // 「首帧进 IR」（2026-11-23）：IR 详情弹窗 checkbox，默认关。
      // 勾选 → 本次 IR 的参考图输入并入首帧图（衍生片段=上一片段视频尾帧），IR 转写时看得见首帧。
      // 开关写回片段(片段级持久化)：随后的单片段生成视频/预热按同一口径 → 入参字节级一致 →
      //   手动 IR 的产物被视频提交命中复用；若只作用于本次 IR，提交会按基础态重算 → 快照失配 → 手动 IR 白跑。
      // ⚠️ 缺省（opts 未传）时**沿用片段当前值**、且不写回：
      //    缺省等于 false 会静默把用户的开关关掉 → 触发 IR 缓存重置 + resetMinimaxH3IrApi
      //    → 无谓的 IR 重跑、重复计费。只有显式传值才允许写回片段。
      const currentIncludeFirstFrame = ep.irIncludeFirstFrame === true;
      const includeFirstFrameInIr = opts?.includeFirstFrameInIr ?? currentIncludeFirstFrame;
      if (includeFirstFrameInIr !== currentIncludeFirstFrame) {
        get().updateEpisode(episodeId, { irIncludeFirstFrame: includeFirstFrameInIr });
        console.log(
          `[batchVideoQueue] retryIrTask 「首帧进IR」开关=${includeFirstFrameInIr} episode=${episodeId.slice(0, 8)} title=${ep.title}`,
        );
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
        if (!isIrEntryAccepted(episodeId)) {
          // running 也可能只是前端并发槽排队/提交中,原请求仍是普通预热,不能冒充强制重跑
          message.info('该片段的普通预热正在排队或提交，请待受理后再点击重新优化');
          return null;
        }
        // 后端已受理:附着到当前在途条目,不重复提交,但补开终态通知供弹窗跟踪。
        // 补 irSource='manual':本条是用户手动点「重新 IR 优化」触发的(沿用预热任务、未强制重跑),
        // 面板若仍显示「批量预热」会与用户实际动作不符。
        useTaskQueueStore.getState().updateTask(activeIr.id, {
          metadata: { ...activeIr.metadata, notifyOnSettle: true, irSource: 'manual' },
        });
        message.info('该片段正在优化中，将沿用当前任务并通知结果');
        return activeIr.id;
      }
      const deps = prepareVideoSubmitDeps(
        get,
        episodeId,
        undefined,
        includeFirstFrameInIr ? { includeFirstFrameInIr: true } : undefined,
      );
      if (!deps) {
        message.warning('构造 IR 优化参数失败，请检查片段配置');
        return null;
      }
      let plan: EpisodeVideoSubmitPlan;
      try {
        plan = buildEpisodeVideoSubmitRequest(deps, episodeId);
      } catch (buildErr: any) {
        // 参考装配校验拦截(如角色数据未加载):提示用户刷新,不把残缺请求发出去
        message.warning(buildErr?.message || '构造 IR 优化参数失败，请检查片段配置');
        return null;
      }
      if (!plan.prewarm.videoPrompt?.trim()) {
        message.warning('片段提示词为空，无法重试 IR 优化');
        return null;
      }
      const rawDur = Number(plan.prewarm.duration);
      const body = {
        ...plan.prewarm,
        duration: Number.isFinite(rawDur) && rawDur > 0 ? rawDur : undefined,
        // 手动「重新 IR 优化」必须绕过旧缓存,按当前完整参数真正重跑
        reprocess: true,
      };
      // 注:登记由 launchIrEntry 内部统一完成(条目建好即登记,受理后按状态修正)。
      // 此处刻意不预登记 —— 预登记会在「projectId 缺失直接返回」时留下"已登记但从未提交"的悬空状态,
      // 且会与「复用同片段在途条目」的提前返回分支打架(改写在途条目的签名)。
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
        return null;
      }
      console.log(`[batchVideoQueue] retryIrTask 手动重试 IR episode=${episodeId.slice(0, 8)} title=${ep.title} 复用条目=${failedIr?.id || '(新建)'}`);
      // IR 输入族(2026-11-07):与批量预热同一口径(否则两处登记的签名不一致 → 预热跳过失效)
      const irClass = irModelClassOf(body.model, get().videoModels);
      const entryId = await launchIrEntry(
        episodeId,
        ep.title || '未命名片段',
        body,
        projectId,
        failedIr?.id,
        // source='manual':面板据此区分「手动重新优化」与「批量预热」两类同名条目;
        // launchIrEntry 受理成功后会按入参签名登记本片段,后续批量预热同签名即跳过,
        // 避免「手动优化完 → 批量生成视频」又发一次(重复条目 + 参数变时真实重复计费)
        { notifyOnSettle: true, source: 'manual', irClass },
      );
      return entryId;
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
    // 登录隔离：只扫当前用户前缀下的批量队列（与 storageKey 同口径）
    const scope = `${userStorage.getUserPrefix()}${BATCH_QUEUE_KEY_PREFIX}`;
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(scope)) continue;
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
