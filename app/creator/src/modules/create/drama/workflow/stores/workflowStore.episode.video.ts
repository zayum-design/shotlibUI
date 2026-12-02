/**
 * workflowStore.episode.video.ts — 片段视频生成相关 Slice
 *
 * 包含：generateEpisodeVideo, pollVideoTaskStatus, checkPendingVideoTasks, resumeBullVideoPolling
 */
import { Modal } from 'antd';
import type { StoreApi } from 'zustand';
import * as workflowApi from '../api/workflowApi';
import { checkMinimaxH3IrCacheBatchApi } from '../api/episodeApi';
import { getCurrentProjectAspectRatio, saveWorkflowStateToLocal, filterCharacterPortraitsByEpisode, resolveSegmentVideoUrl } from '../utils/workflowUtils';
import { buildUrl } from '@/shared/config/api';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { supportsFirstFrameVideo, supportsLastFrameVideo } from '@/shared/utils/videoModelCapability';
import { userStorage } from '@/shared/utils/userScopedStorage';
import { updateLlmTask } from '@/shared/api/taskHistoryApi';
import { useLoadingStore } from '@/shared/stores/useLoadingStore';
import { shouldPreview, triggerPreview, useWorkflowStore } from './workflowStore';
import type { WorkflowState } from './workflowStore';
import { message } from '../../../../../shared/utils/message';
import { workerSleep } from '../../../../../shared/utils/workerTimer';
import { buildActingPrefix, buildUniversalReferenceRequest, convertPromptToHtml, withVideoPromptSuffix, withVisualStyleSuffix, withDerivativeGuidance } from './workflowStore.episode.utils';
import { checkEpisodeDialogueCapacity, checkShotDialogueTiming, formatDialogueTimingWarning, formatEpisodeCapacityWarning, getEpisodeDialogueMaxChars } from '../utils/dialogueTiming';
import { saveToServer } from './workflowStore.sync';
import { getVideoPromptFormatter } from '../providers/video-prompt-factory';
import { getComplianceHelpers, readAnyCompliance } from '../providers/compliance-factory';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { calcSimulatedProgress, VIDEO_PROGRESS_TICK, VIDEO_PROGRESS_START } from '@/shared/utils/videoProgress';
import { resolveEffectiveVideoResolution } from '@/shared/utils/videoResolution';
import {
  launchIrEntry,
  irModelClassOf,
  irPrewarmRegistry,
  irPrewarmSignature,
} from './workflowStore.irEntry';
import { createGeneratedVideoSnapshot, resolveVideoTaskNamingContext } from './workflowStore.episode.video-naming';

type SetFn = StoreApi<WorkflowState>['setState'];
type GetFn = StoreApi<WorkflowState>['getState'];

/**
 * 视频画风描述（2026-11-27 架构）：独立的第③层——只在生成视频时提交（图片生成不用）。
 * 默认值来自该画风 art-styles/<id>/video.md 正向节（选画风时经 refreshArtStyleVideoPrompt 加载），
 * 三层可编辑架构中属项目级可编辑字段。为空时下游 withVisualStyleSuffix 原样返回。
 */
const getVisualStyleHints = (get: GetFn): Array<string | undefined> => [
  get().artStyleVideoPrompt || undefined,
];

// ===== 视频生成模拟进度计时器 =====
// 后端视频生成是异步任务，真实进度无法获取；前端用基于已耗时间的减速渐近曲线模拟进度，
// 避免进度条长时间停留在 0%（提交后到首次轮询返回约 10s+），提升等待体验。
// 计时器与真实轮询解耦：即使轮询因网络波动暂停，进度条仍持续缓慢增长；
// 任务完成时跳 100%，失败/超时由 isGenerating=false 自动停止计时器。
const VIDEO_PROGRESS_TIMERS = new Map<string, ReturnType<typeof setInterval>>();
// ===== 视频生成重入锁 =====
// 同一 episode 在 doGenerate 执行期间持有，防止重复点击 / 预览等待期间重入导致 doGenerate
// 被多次执行，进而在后端 llm_task 表创建重复的"生成视频"记录
const GENERATING_EPISODES = new Set<string>();
// ===== 轮询重入守卫 =====
// 恢复链路可能从多个入口触发同一任务的轮询（页面挂载 / 数据加载完成 / 任务队列恢复订阅），
// 防止同一任务并发启动多个轮询循环
const ACTIVE_VIDEO_POLLS = new Set<string>();
/** 已请求取消的轮询（pollKey），轮询循环下一跳静默退出 */
const CANCELLED_VIDEO_POLLS = new Set<string>();
/** 已请求取消的生成流程（episodeId）：拦截瞬态重试的延迟重提交 */
const CANCELLED_GENERATIONS = new Set<string>();
/**
 * Bull job 轮询重入守卫：jobId → { entryId: 正在轮询该 job 的任务条目 id, gen: 链世代号 }。
 *
 * 2026-11-07 由 Set 改为 Map：原来只知道「这个 job 有人在轮询」，
 * 不知道「是谁在轮询」。同一 job 被第二条链接管时（429 防重接管路径、
 * 恢复机制重复启动），若旧链条目的任务条目已被删（用户在任务面板点「清空历史」），
 * 旧链其实已经死了，但 Set 仍让新链直接 return —— 新条目永远停在「生成中」，
 * 没有任何轮询在跑，完成信号永远不会来（批量队列死等该片段 → 只生成一个就停住）。
 * 存 Map 后可判定旧链是否还活着：旧条目已消失即允许新链接管。
 *
 * `gen`（世代号）：接管时递增，旧链每轮校验自己的世代号 —— 被顶替就退出，
 * 避免新旧两条链同时对同一片段写回（后到的把先到的归档进历史 → 占位出现 2 个视频）。
 */
const ACTIVE_BULL_POLLS = new Map<string, { entryId: string; gen: number; lastTickAt: number }>();
/** Bull 轮询链世代号自增源（接管即换代，旧链自行退出） */
let bullPollGenSeq = 0;
/**
 * Bull 轮询链的「心跳过期」阈值（毫秒）：超过此时长没有拍 → 判定旧链已死，允许被接管。
 * ⚠ 接管判据**不能**用「任务条目是否仍为 polling」——链因未捕获异常静默死亡后条目仍是 polling，
 *  用它当判据会让这个 job 永远无法再被接管轮询（条目永远停在「生成中」）。
 * 取 90s：链每 5s 一拍，单次查询最长 60s（超时保护），留足余量。
 */
const BULL_POLL_HEARTBEAT_STALE_MS = 90 * 1000;
/** Bull 状态查询超时的哨兵错误文案（区分「查询超时」与「真异常」） */
const BULL_QUERY_TIMEOUT_FLAG = '__bull_query_timeout__';
/** 无ID视频反查重入锁：页面挂载/数据加载/任务订阅多入口共用，探测终态后释放 */
const NO_ID_RECOVERY_PROBES = new Set<string>();

/**
 * 活跃视频轮询链登记表：episodeId → { count: 在跑链的条数, lastTickAt: 最近一次心跳 }。
 *
 * 为什么必须有这张表（2026-11-07 二次核查发现的关键回归）：
 * 「完成信号还会不会来」**不能**用「任务面板里还有没有条目」来代理 ——
 * - Phase1 链（resumeBullVideoPolling）以**条目存在**为存活条件，条目一删就退出；
 * - Phase2 链（pollVideoTaskStatus）全程**不检查条目**，条目被删（用户点「清除历史」）
 *   后它照常轮询并最终写回视频。
 * 批量队列判「失联 → 判失败并继续后续片段」时若拿条目当代理，会把 Phase2 的健康链
 * 误判成失联 → 队列提前推进 → **两个片段并发生成**（破坏队列的串行不变量）+ 假失败提示。
 *
 * ⚠⚠️ 为什么还必须带**心跳**（2026-11-08 实测回归）：
 * 只看计数，**任何一次登记泄漏都会让批量队列永久相信「还有链在跑」** →
 * 队列在 waitEpisodeVideoDone 里无限等待 → **批量生成视频只生成一个就停住**
 * （11-08 实测：只改成「按链存活判定」的这一版，把 11-07 本可连续推进 6 个片段的批量
 *   变成了每批只出 1 个就停 —— 正是登记泄漏的表现）。
 * 心跳让「登记还在但链已死」可被识别：心跳过期即视为无链，队列得以判失败并推进。
 *
 * 用**计数**而非 Set：同一片段可能同时有两条链（队列链 + 恢复链 / 接管链），
 * 先退出的那条不能把另一条的存在感一起抹掉。
 */
const ACTIVE_EPISODE_VIDEO_CHAINS = new Map<string, { count: number; lastTickAt: number }>();

/**
 * 轮询链心跳过期阈值（毫秒）：超过此时长没有心跳 → 视为链已死。
 * 两条链的轮询间隔：Bul 链 5s、Phase2 链 10s；单次查询最长 60s（超时保护）。
 * 取 90s：留足余量，又不至于让「链真的死了」拖太久（批量队列 20s 失联检测会接手）。
 */
const EPISODE_CHAIN_HEARTBEAT_STALE_MS = 90 * 1000;

/** 该片段当前是否有**活着的**轮询链在跑（= 完成信号是否还会来） */
export const isEpisodeVideoChainActive = (episodeId: string): boolean => {
  const rec = ACTIVE_EPISODE_VIDEO_CHAINS.get(episodeId);
  if (!rec || rec.count <= 0) return false;
  // 心跳过期 → 链已死（登记泄漏也不会把批量队列永久骗住）
  return Date.now() - rec.lastTickAt < EPISODE_CHAIN_HEARTBEAT_STALE_MS;
};

/** 登记一条轮询链 */
const retainEpisodeChain = (episodeId: string): void => {
  const rec = ACTIVE_EPISODE_VIDEO_CHAINS.get(episodeId);
  ACTIVE_EPISODE_VIDEO_CHAINS.set(episodeId, {
    count: (rec?.count || 0) + 1,
    lastTickAt: Date.now(),
  });
};

/** 释放一条轮询链（计数归零即视为无链） */
const releaseEpisodeChain = (episodeId: string): void => {
  const rec = ACTIVE_EPISODE_VIDEO_CHAINS.get(episodeId);
  if (!rec) return;
  const n = rec.count - 1;
  if (n > 0) ACTIVE_EPISODE_VIDEO_CHAINS.set(episodeId, { ...rec, count: n });
  else ACTIVE_EPISODE_VIDEO_CHAINS.delete(episodeId);
};

/** 心跳：链每轮自报存活（批量队列据此判断「链是不是还活着」） */
const touchEpisodeChain = (episodeId: string): void => {
  const rec = ACTIVE_EPISODE_VIDEO_CHAINS.get(episodeId);
  if (rec) rec.lastTickAt = Date.now();
};

/** 释放 Bull 轮询登记位：只释放本链自己的登记（按世代号比对），避免误删新链接管的登记 */
const releaseBullPoll = (jobId: string, gen: number): void => {
  const cur = ACTIVE_BULL_POLLS.get(jobId);
  if (cur && cur.gen === gen) {
    ACTIVE_BULL_POLLS.delete(jobId);
  }
};

/**
 * 该片段是否属于正在运行的批量队列（内存队列 + 持久化队列双视角）。
 *
 * ⚠ 不能 import batchVideoQueue.ts（它依赖本文件，会形成循环引用）——
 * 故此处内联一份与那边同口径的 localStorage 扫描（本文件本来就有同款先例）。
 *
 * 为什么必须双视角（2026-11-07 二次核查）：
 * 刷新页面后、用户在「检测到未完成的批量生成」弹窗点「继续生成」之前，
 * **内存队列是 null**（persist(q) 在 onOk 里才执行）→ 只查内存会在这段窗口
 * 判定「不归队列管」→ 恢复机制把队列片段的陈旧标记清掉 → 队列等不到完成信号。
 *
 * 用途：checkPendingVideoTasks 的「陈旧生成中复位」「孤儿 videoTaskId 清理」
 * 「用旧 taskId 覆盖活链 taskId」三处都可能改写批量队列正在处理的片段
 * → 队列等不到完成信号 → 批次卡死。队列自有片段一律豁免。
 */
const isEpisodeOwnedByRunningQueue = (episodeId: string): boolean => {
  const q = useWorkflowStore.getState().batchVideoQueue;
  // 内存队列：只认「尚未处理」的条目（与 batchVideoQueue.ts 的 isEpisodeInRunningBatchQueue 同口径）
  if (
    q &&
    q.status === 'running' &&
    q.currentIndex < q.items.length &&
    q.items.slice(q.currentIndex).some((i: { episodeId?: string }) => i.episodeId === episodeId)
  ) {
    return true;
  }
  // 持久化队列视角（与 batchVideoQueue.ts 的 isEpisodeInRunningBatchQueue 同口径：
  // 只认「尚未处理」的条目——已完成的条目不再由队列管）
  try {
    // 登录隔离：读取当前用户前缀下的批量队列（与 batchVideoQueue.storageKey 同口径）
    const raw = localStorage.getItem(
      `${userStorage.getUserPrefix()}shotlib:batch-video-queue:${useWorkflowStore.getState().currentProjectId}:${useWorkflowStore.getState().currentEpisodeNumber ?? 1}`,
    );
    const pq = raw ? JSON.parse(raw) : null;
    if (
      pq?.v === 1 &&
      pq.status === 'running' &&
      Array.isArray(pq.items) &&
      pq.currentIndex < pq.items.length &&
      pq.items.slice(pq.currentIndex).some((i: { episodeId?: string }) => i.episodeId === episodeId)
    ) {
      return true;
    }
  } catch {
    /* localStorage 不可用时保持 false（守卫全量生效） */
  }
  return false;
};

/**
 * 从任务条目 result 里取视频产物地址（产物找回用）。
 *
 * 口径覆盖三种来源：
 * ① 前端结算写入的 `{ videoUrl }`；
 * ② Bull 完成直出的 `{ videoUrl, taskId }`；
 * ③ 后端历史水合的 `{ ...response_data, _resourceUrls }`（_resourceUrls 里混有图片，
 *    只认视频扩展名）。
 */
const extractTaskVideoUrl = (result: unknown): string | undefined => {
  if (!result || typeof result !== 'object') return undefined;
  const r = result as Record<string, unknown>;
  if (typeof r.videoUrl === 'string' && r.videoUrl) return r.videoUrl;
  const urls = r.videoUrls;
  if (Array.isArray(urls) && typeof urls[0] === 'string' && urls[0]) return urls[0];
  const res = r._resourceUrls;
  if (Array.isArray(res) && typeof res[0] === 'string' && res[0] && /\.(mp4|mov|webm|avi|m4v)$/i.test(res[0])) {
    return res[0];
  }
  return undefined;
};

/**
 * 轮询链已终止且该片段再无其它链在跑时，把片段复位为终态（失败）。
 *
 * 背景（2026-11-07 实测「批量生成视频只生成一个就停住」）：
 * 轮询链因任务条目被删（用户点「清空历史」）而退出 → 片段永远停在 isGenerating=true
 * → 批量队列的 waitEpisodeVideoDone 无限等它 → 后续片段一个都不再提交。
 *
 * 判据用**活链登记表**而不是「任务条目」：Phase2 链不依赖条目存在（条目被删也照常轮询
 * 并写回视频），拿条目当代理会把健康的 Phase2 链误判成无主 → 队列提前推进 →
 * 两个片段并发生成 + 假失败提示。
 *
 * @param reason 复位原因（写入片段的 videoTaskError，按调用场景给不同文案）
 */
const resetOrphanedEpisode = (episodeId: string, reason: string): void => {
  // 还有别的链在跑这个片段（接管链/恢复链）→ 不动，它们会负责写回结果
  if (isEpisodeVideoChainActive(episodeId)) return;
  const ep = useWorkflowStore.getState().episodes.find((e) => e.id === episodeId);
  if (!ep || !ep.isGenerating) return;
  console.warn(
    `[episode.video] 轮询链已终止且无其它链认领,片段复位为失败: episode=${episodeId} title=${ep.title} videoTaskId=${ep.videoTaskId || '(无)'} reason=${reason}`,
  );
  useWorkflowStore.setState((state) => ({
    episodes: state.episodes.map((e) =>
      e.id === episodeId
        ? {
            ...e,
            isGenerating: false,
            videoGenerationProgress: 0,
            // 一并清掉陈旧的 videoTaskId：否则它会一直挂到整批跑完
            // （队列自有片段豁免了「孤儿 videoTaskId 清理」，脏标记没有别的出口）
            videoTaskId: undefined,
            videoTaskStatus: 'failed' as const,
            videoTaskError: reason,
          }
        : e
    ),
  }));
};
// 进度算法与常量复用自 @/shared/utils/videoProgress（与 generate 模块视频占位共用同一曲线）

/** 提交遇瞬态错误时的判定（不再自动重试——旧重试因守卫恒被吞，从未真正执行过） */

// 修复版本标记:验证浏览器加载的是最新代码(排查时请确认 Console 有本行)
// 修复版本标记:验证浏览器加载的是最新代码(排查时请确认 Console 有本行)
console.info('[workflowStore.episode.video] fixes-20261020-17 已加载: 失败提示节流(防antd通知风暴击穿React)/取消标记残留清理/取消幂等化/停止竞态检查点/取消落库/全链路日志');

/**
 * 瞬态传输错误判定：HTTP 5xx（含后端重启窗口 vite 代理返回的空 502，浏览器只见
 * "HTTP 502: Bad Gateway"）、网络层失败。此类错误不代表任务未提交成功——请求可能已到
 * 后端并创建了远端生成任务、只是响应在网关/代理层丢失；直接判失败会误杀正在生成的任务。
 */
const isTransientVideoSubmitError = (errMsg: string): boolean =>
  /^HTTP 5\d\d/.test(errMsg) ||
  errMsg.includes('Failed to fetch') ||
  errMsg.includes('NetworkError') ||
  errMsg.includes('Network request failed') ||
  errMsg.includes('Load failed') ||
  errMsg.includes('fetch failed');

/** 视频生成提交 API 超时：后端可能同步等待 Bull 任务，需给足时间(模块级:共享 builder 也引用) */
const VIDEO_GENERATION_API_TIMEOUT = 3 * 60 * 60 * 1000; // 3小时

/**
 * 失败提示节流:批量连续失败(如 429 循环)会在数秒内触发十几次 message.error/Modal,
 * antd 通知的 raf 定时器随之爆炸(实测 React「Maximum update depth exceeded」整树崩溃,
 * 之后 createLlmTask/logStore 全挂)——同文案 3s 内只弹一次。
 */
const recentErrorToasts = new Map<string, number>();
function throttledError(content: string): void {
  const now = Date.now();
  const last = recentErrorToasts.get(content) || 0;
  if (now - last < 3000) return;
  recentErrorToasts.set(content, now);
  if (recentErrorToasts.size > 50) recentErrorToasts.clear();
  message.error(content);
}

/** 停止指定片段的模拟进度计时器 */
function stopVideoProgressTimer(episodeId: string) {
  const id = VIDEO_PROGRESS_TIMERS.get(episodeId);
  if (id) {
    clearInterval(id);
    VIDEO_PROGRESS_TIMERS.delete(episodeId);
  }
}

/**
 * 衍生片段判定：分镜1含衍生场景标签（isDerivative 开关打开且已注入首帧参照）。
 * 衍生片段走「视频延长」任务：上一片段视频作为 reference_video（视频1）提交，
 * 模型从上一视频结尾无缝接续生成（Seedance 2.0 原生延长能力）；
 * 尾帧图仍作为图1收集，仅作静态软锚点。注意：Seedance 全能参考禁止 first_frame
 * 角色与参考图混用（InvalidParameter），不能改传 firstFrameUrl 锁首帧。
 */
export function hasDerivativeFirstFrameRef(
  episode: { isDerivative?: boolean; firstFrameImageAssetId?: string },
  _scenes?: Array<{ id: string; isDerived?: boolean }>,
): boolean {
  // 衍生片段由 isDerivative 开关标记；firstFrameImageAssetId 存在说明已准备过尾帧资产。
  // 不再依赖 prompt 中的 #<scene> 标签，因此也不会把「首帧使用片段N视频尾帧参照图片1」提交给模型。
  return !!episode.isDerivative;
}

/**
 * 衍生片段是否走「参考视频」（视频延长）方式：isDerivative 开启且参考方式显式为 'video'。
 * 缺省视为 'first_frame'（首帧参考，尾帧参考）——片段衍生默认选中尾帧参考；
 * 'first_frame' 方式不提交上一视频，改将尾帧作图1首帧参照（见 buildUniversalReferenceRequest）。
 */
export function isDerivativeVideoRefMode(episode: { isDerivative?: boolean; derivativeRefMode?: string }): boolean {
  return !!episode.isDerivative && (episode.derivativeRefMode ?? 'first_frame') === 'video';
}

/** 衍生片段的上一片段（未删除列表序），与 prepareDerivativeFirstFrame 的定位逻辑保持一致 */
export function getPrevVisibleEpisode<T extends { id: string; deleted?: boolean; generatedVideoUrl?: string }>(
  episodes: T[],
  episodeId: string,
): T | undefined {
  const visible = episodes.filter((e) => !e.deleted);
  const idx = visible.findIndex((e) => e.id === episodeId);
  return idx > 0 ? visible[idx - 1] : undefined;
}

/**
 * 清除片段的残留取消标记(供新一轮批量/续跑启动时调用)。
 * 停止批量会给剩余片段加 CANCELLED_GENERATIONS;若提交早已返回(无人消费标记),
 * 标记会残留到下一次生成——同片段新一轮 doGenerate 进门即被静默吞掉(不提交、
 * 队列空转、下游衍生连锁失败),这是「停止后再批量,任务错乱」的根因之一。
 */
export function clearCancelledGenerationFlags(episodeIds: string[]): void {
  let cleared = 0;
  for (const id of episodeIds) {
    if (CANCELLED_GENERATIONS.delete(id)) cleared++;
  }
  if (cleared > 0) {
    console.log(`[cancelFlags] 新一轮队列启动,清除 ${cleared} 个残留取消标记(否则首轮提交会被静默吞掉)`);
  }
}

/** 视频提交上下文：generateEpisodeVideo 与 H3 批量预热共用的构造依赖(单一来源) */
export interface VideoSubmitDeps {
  episode: any;
  episodeNumber: number;
  episodeIndex: number;
  characters: any[];
  scenes: any[];
  generationMode: string;
  videoModels: any[];
  replaceUrlWithAssetId: (url: string) => string;
  buildUniversalReferenceRequestLocal: (passThroughAssetIdMap?: Map<string, string>) => any;
  /** 外部传入的 assetIdMap(排查日志/参考请求透传用) */
  assetIdMap?: Map<string, string>;
  /** step1 视觉风格提示词（子风格 hint + 画风 hint），first_last_frame 模式追加到 videoPrompt */
  styleHints: Array<string | undefined>;
  /** 项目片段时长上限（15/30 秒）——视频时长口径统一为「分镜时长之和」后按它夹一次 */
  episodeMaxDuration?: number;
  /** 创作模式（项目级）：episode 级对白容量上限按模式取（2026-11-29 三模式统一为物理上限 60，见 utils/dialogueTiming.ts） */
  creationMode?: string;
}

/**
 * 构造视频提交上下文(原 generateEpisodeVideo 内的模型回退/合规映射/参考请求构造,
 * 逻辑逐行搬移,保证 doGenerate 与批量预热走同一份实现):
 * - 30s 片段的模型时长上限回退
 * - 合规 assetIdMap 缓存构建(compliance 厂商)与 replaceUrlWithAssetId
 * - buildUniversalReferenceRequestLocal(reference 模式提示词/参考媒体现算)
 */
export function prepareVideoSubmitDeps(
  get: () => any,
  episodeId: string,
  assetIdMap?: Map<string, string>,
  /**
   * IR 输入开关（2026-11-23「首帧进 IR」）：`includeFirstFrameInIr` 打开时，
   * 衍生片段的首帧图（上一片段视频尾帧）并入参考图数组 → 进 IR 输入，IR 转写时看得见首帧。
   * 缺省=关（基础态契约），批量 IR 预热与批量生成视频一律不传本参数。
   */
  irOptions?: { includeFirstFrameInIr?: boolean },
): VideoSubmitDeps | null {
  const { episodes, characters, scenes } = get();
  const episodeIndex = episodes.findIndex((e: any) => e.id === episodeId);
  const episode = episodeIndex >= 0 ? episodes[episodeIndex] : undefined;
  if (!episode) return null;

  const videoModels = get().videoModels;
  // 片段总时长 30s 时校验视频模型的时长上限（model.json duration.max），不支持则自动回退到可用长片段模型
  const episodeMaxDuration = get().episodeMaxDuration || 15;
  if (episodeMaxDuration > 15) {
    const cfg = videoModels.find((m: any) => m.id === episode.model);
    if ((cfg?.duration?.max ?? 15) < episodeMaxDuration) {
      const fallback = videoModels.find((m: any) => !m.disabled && (m.duration?.max ?? 15) >= episodeMaxDuration);
      if (!fallback) {
        message.error('30s 片段仅支持 seedance2.5 模型，请先在片段卡片上切换视频模型');
        return null;
      }
      get().updateEpisode(episodeId, { model: fallback.id });
      episode.model = fallback.id;
    }
  }
  const currentModelConfig = videoModels.find((m: any) => m.id === episode.model);
  // 合规判定与资产 URL 构造均由厂商 helper 提供（Seedance 专属，不在此硬编码标志/scheme）
  const complianceHelpers = getComplianceHelpers(currentModelConfig?.provider);
  const needsCompliance = complianceHelpers?.isComplianceRequired(currentModelConfig) ?? false;

  // 如果外部未传入 assetIdMap，从缓存自动构建 fallback map
  // （imageUrl → 厂商合规 assetId，从 image_asset.data 缓存读取）
  let effectiveAssetIdMap = assetIdMap;
  if (needsCompliance && (!effectiveAssetIdMap || effectiveAssetIdMap.size === 0)) {
    const { characters: allChars } = get();
    effectiveAssetIdMap = new Map<string, string>();
    for (const char of allChars) {
      // 2026-11-27 合规口径升级：每角色只审 1 张形象照（取消头像送审），
      // fallback map 并入三类图中「已有合规结果」的项——形象照/多视图是新送审主体
      // 必须并入（否则批量生成白审），头像保留存量利用（历史已入库的照常替换）
      const allImages = [
        ...(char.avatarImages || []),
        ...(char.multiViewImages || []),
        ...(char.fullBodyImages || []),
      ];
      for (const img of allImages) {
        const imgData = img.assetId ? projectSyncApi.getCachedImageData(img.assetId) : undefined;
        const compliance = imgData ? readAnyCompliance(imgData) : undefined;
        if (compliance?.assetId && img.imageUrl && !effectiveAssetIdMap.has(img.imageUrl)) {
          effectiveAssetIdMap.set(img.imageUrl, compliance.assetId);
        }
      }
    }
    // 首尾帧图：同样从缓存读合规 assetId，供首尾帧模式 firstFrameUrl/lastFrameUrl 替换为 asset://
    for (const f of [
      { assetId: episode.firstFrameImageAssetId, imageUrl: episode.firstFrameImageUrl },
      { assetId: episode.lastFrameImageAssetId, imageUrl: episode.lastFrameImageUrl },
    ]) {
      if (!f.assetId || !f.imageUrl) continue;
      const imgData = projectSyncApi.getCachedImageData(f.assetId);
      const compliance = imgData ? readAnyCompliance(imgData) : undefined;
      if (compliance?.assetId && !effectiveAssetIdMap.has(f.imageUrl)) {
        effectiveAssetIdMap.set(f.imageUrl, compliance.assetId);
      }
    }
    // 分镜参考附件图（!<ref type="image">）：assetKey → 缓存合规 assetId，
    // 供 replaceRefAssetTags 把附件 URL 替换为 asset://（合规过一次后再次生成无需重开 dialog）
    for (const s of episode.shots || []) {
      for (const a of s.referenceAssets || []) {
        if (a.type !== 'image' || !a.assetKey || !a.assetId) continue;
        const imgData = projectSyncApi.getCachedImageData(a.assetKey);
        const compliance = imgData ? readAnyCompliance(imgData) : undefined;
        if (compliance?.assetId && !effectiveAssetIdMap.has(a.assetId)) {
          effectiveAssetIdMap.set(a.assetId, compliance.assetId);
        }
      }
    }
  }

  const replaceUrlWithAssetId = (url: string): string => {
    if (!needsCompliance || !url || !effectiveAssetIdMap || effectiveAssetIdMap.size === 0 || !complianceHelpers) return url;
    return complianceHelpers.resolveReferenceUrl(url, undefined, effectiveAssetIdMap);
  };

  const generationMode = episode.videoGenerationMode || 'reference_image';

  const buildUniversalReferenceRequestLocal = (passThroughAssetIdMap?: Map<string, string>) => {
    const currentEpisodeNumber = get().currentEpisodeNumber ?? 1;
    const episodeCharacters = filterCharacterPortraitsByEpisode(characters, currentEpisodeNumber);
    // 优先使用传入的 assetIdMap，其次使用自动构建的 effectiveAssetIdMap
    const finalAssetIdMap = passThroughAssetIdMap || effectiveAssetIdMap;
    // 衍生片段（参考视频=视频延长方式）：上一片段视频作为 reference_video（视频1）提交。
    // 传公网 URL 即可——官方延长示例即用公网 URL；asset:// 仅真人人像(LivenessFace)素材强制，
    // AIGC 组视频资产用作 reference_video 会被火山判为 internal error（实测 500），不再使用。
    // 首帧参考（first_frame）方式不提交上一视频，derivativePrevVideoUrl 传空串，尾帧由请求构建侧作图1收集
    // 2026-12-01:改走 resolveSegmentVideoUrl —— 片段重出期间 generatedVideoUrl 会被清空,
    // 视频只在 generatedVideos 历史里;旧口径只读 generatedVideoUrl ⇒ 视频 URL 为空 ⇒
    // 提交给 ComfyUI 的工作流 ref_videos 槽位空,同时 derivativeGuidance 仍注入 <Video 1>
    // 造成 IR 幻觉引用报错(两个现象同源)。
    const prevEpisode = isDerivativeVideoRefMode(episode)
      ? getPrevVisibleEpisode(get().episodes, episodeId)
      : undefined;
    const derivativePrevVideoUrl = prevEpisode ? resolveSegmentVideoUrl(prevEpisode) : '';
    return buildUniversalReferenceRequest(episode, episodeCharacters, scenes, videoModels, getVideoPromptFormatter, finalAssetIdMap, characters, get().episodeMaxDuration || 15, get().props, derivativePrevVideoUrl, get().currentEpisodeNumber ?? 1, getVisualStyleHints(get), false, undefined, irOptions);
  };

  return {
    episode,
    episodeNumber: get().currentEpisodeNumber ?? 1,
    episodeIndex,
    characters,
    scenes,
    generationMode,
    videoModels,
    replaceUrlWithAssetId,
    buildUniversalReferenceRequestLocal,
    assetIdMap,
    styleHints: getVisualStyleHints(get),
    episodeMaxDuration: get().episodeMaxDuration || 15,
    // 创作模式：episode 级对白容量上限按模式取（三模式统一为物理上限 60）
    creationMode: get().creationMode,
  };
}

/** 视频提交计划：invoke 为真实提交;prewarm 为 H3 Context-IR 预热端点参数(与 invoke 同源构造) */
export interface EpisodeVideoSubmitPlan {
  mode: 'video' | 'frames' | 'references';
  invoke: () => Promise<any>;
  prewarm: {
    videoPrompt: string;
    model?: string;
    duration?: number;
    ratio?: string;
    firstFrameUrl?: string;
    lastFrameUrl?: string;
    referenceImageUrls?: string[];
    referenceAudioUrls?: string[];
  };
}

/**
 * fixes-20261024-1: H3 Context-IR 批量预热(新启动/续跑/单片段生成三路径共用出口)。
 * 原在 workflowStore.batchVideoQueue.ts 闭包内,因依赖 prepareVideoSubmitDeps 与
 * buildEpisodeVideoSubmitRequest(均在本文件)且单片段 generateEpisodeVideo 需复用,
 * 提取至此。IR 条目生命周期(launchIrEntry/settleIrEntries)在 workflowStore.irEntry.ts。
 * 与真实提交共用 buildEpisodeVideoSubmitRequest 构造(plan.prewarm),参数字节级一致;
 * 后端 preprocessEpisode 有缓存判定(isRowUsable),重复预热命中 cached 零成本;
 * resolveForSubmit 进程内单飞,同片段并发只调一次 MiniMax。
 * irPrewarmRegistry 登记防「批量预热+单片段生成」对同一片段双发;
 * 登记带入参签名,预热按签名比对跳过「本会话已用同一份入参跑过 IR」的片段
 * (含手动「重新 IR 优化」路径),避免重复建条目与重复计费。
 */
export function prewarmH3IrItems(
  items: Array<{ episodeId: string; title: string }>,
  projectId: string,
  tag: string,
  /**
   * IR 输入开关（2026-11-23「首帧进 IR」）：打开时预热入参带首帧图 → 与同口径的真实提交
   * 字节级一致，提交时命中缓存零重复计费。
   * ⚠️ 批量预热**不支持**本开关（批量场景首帧是运行时产物，预热时还不存在，带上必失配→IR 双跑）。
   */
  irOptions?: { includeFirstFrameInIr?: boolean },
) {
  const get = useWorkflowStore.getState;
  const h3PrewarmItems = items.filter((it) => {
    const ep = get().episodes.find((e: any) => e.id === it.episodeId);
    if (!ep) {
      console.warn(`[episode.video] ${tag}预热跳过 ${it.title}: 片段未加载(deps 不可构造,不占预热登记位)`);
      return false;
    }
    const model = get().videoModels.find((m: any) => m.id === ep.model);
    return model?.supports?.context_ir === true;
  });
  if (h3PrewarmItems.length === 0) return;
  console.log(`[episode.video] H3 Context-IR ${tag}预热候选 ${h3PrewarmItems.length} 个片段(MiniMax 云端并发,含衍生片段,尾帧已在后端IR视角剥离): ${h3PrewarmItems.map((i) => i.title).join(' | ')}`);
  const prewarmStartedAt = Date.now();
  // 统计:签名一致被跳过的片段数(不建条目/不重复计费)——避免日志里"预热 N 个"与实际发起数不符
  let skippedSame = 0;
  // ── 阶段一:构造每个片段的预热入参(纯本地,不发请求) ──
  const plans: Array<{ it: { episodeId: string; title: string }; body: any }> = [];
  for (const it of h3PrewarmItems) {
    const deps = prepareVideoSubmitDeps(get, it.episodeId, undefined, irOptions);
    if (!deps) {
      console.warn(`[episode.video] ${tag}预热跳过 ${it.episodeId}: deps 构造失败(不占预热登记位)`);
      continue;
    }
    let plan: EpisodeVideoSubmitPlan;
    try {
      plan = buildEpisodeVideoSubmitRequest(deps, it.episodeId);
    } catch (buildErr: any) {
      // 参考装配校验拦截(如角色数据未加载):不打断整批,跳过该片段并留强日志
      console.warn(`[episode.video] ${tag}预热跳过 ${it.title}: 装配校验拦截 ${buildErr?.message || buildErr}`);
      continue;
    }
    // 防御:空提示词不预热(后端会 400);NaN/Infinity 时长省略(后端按默认处理)
    if (!plan.prewarm.videoPrompt?.trim()) {
      console.warn(`[episode.video] ${tag}预热跳过 ${it.title}: 提示词为空`);
      continue;
    }
    const rawDur = Number(plan.prewarm.duration);
    plans.push({
      it,
      body: {
        ...plan.prewarm,
        duration: Number.isFinite(rawDur) && rawDur > 0 ? rawDur : undefined,
      },
    });
  }
  if (plans.length === 0) return;

  // ── 阶段二 + 三:批量判定后逐个决定是否预热(整体放进 async IIFE,保持函数签名同步) ──
  void (async () => {
  // ── 阶段二:一次性问后端「哪些片段的 IR 缓存还有效」(批量,1 次请求) ──
  //   逐片段单查会撞全局 100 次/分钟限流(17 段批量 = 17 次额外请求,
  //   连同预热/提交/轮询极易超限 → 429 → 前端静默降级回旧口径 → 老问题复发)。
  const cacheStatusById = new Map<string, 'cached' | 'stale' | 'absent'>();
  try {
    const check = await checkMinimaxH3IrCacheBatchApi(
      plans.map((p) => ({ episodeId: p.it.episodeId, ...p.body })),
    );
    for (const r of check?.data?.results || []) {
      cacheStatusById.set(r.episodeId, r.status);
      if (r.status === 'stale' || r.status === 'absent') {
        const plan = plans.find((p) => p.it.episodeId === r.episodeId);
        console.log(
          `[episode.video] ${tag}预热 ${plan?.it.title || r.episodeId}: 后端权威判定 IR 需重做` +
            `(status=${r.status}${r.reason ? `,原因=${r.reason}` : ''}` +
            `${r.diff ? `,差异=${r.diff.summary}` : ''})`,
        );
      }
    }
  } catch (e) {
    // 判定接口失败不阻断预热:保守处理(预热幂等,后端命中缓存零成本)
    const errMsg = e instanceof Error ? e.message : String(e);
    console.warn(`[episode.video] ${tag}预热: IR 批量缓存判定失败,按需重做处理(${errMsg})`);
  }

  await Promise.allSettled(
    plans.map(async ({ it, body }) => {
      // IR 输入族(2026-11-07):模型维度按族判(同族变体 r2v/r2v-accel/… IR 输入相同,不该重跑);
      // 族未知(模型不在列表)→ 空串 → 签名退回按精确 model id 比较(保守)
      const irClass = irModelClassOf(body.model, get().videoModels);
      // ★ 权威判定(2026-11-14 根治):「是否要重做 IR」只有后端一个权威。
      //   此前前端用本地签名(前端提示词+时长画幅+参考图 URL)判定「本会话已跑过」就跳过预热,
      //   而后端缓存键比较的是**组装后**的提示词快照(前端提示词 + 后端反AI后缀 + 标签转换)。
      //   两端口径不一致时:前端以为跑过而跳过并行预热 → 后端判快照失效 →
      //   IR 退化成**视频提交内串行同步执行**(每段阻塞 2~3 分钟,17 段≈40 分钟)。
      //   build 环境 2026-11-14 实测:前端重建把主体清单从简版升级成完整版(含 <Picture N> 绑定),
      //   全量快照失效,而前端本地签名没变 → 批量生成视频逐段重做 IR。
      //   现在改为:先问后端「缓存还有效吗」(checkOnly,纯本地计算不调模型),
      //   后端说 cached 才跳过;stale/absent 一律预热(并行)。
      const sig = irPrewarmSignature(body, irClass);
      const rec = irPrewarmRegistry.get(it.episodeId);
      const cacheStatus: 'cached' | 'stale' | 'absent' | 'unknown' =
        cacheStatusById.get(it.episodeId) || 'unknown';
      if (cacheStatus === 'cached') {
        skippedSame += 1;
        console.log(`[episode.video] ${tag}预热跳过 ${it.title}: 后端权威判定缓存仍有效(零重复计费)`);
        return;
      }
      if (rec && rec.sig === sig && rec.state !== 'failed' && cacheStatus === 'unknown') {
        // 后端判定不可用时的兜底:沿用本地签名(旧行为,宁可多跑一次也不漏跑)
        skippedSame += 1;
        console.log(`[episode.video] ${tag}预热跳过 ${it.title}: 本会话已用相同入参跑过 IR(签名一致,state=${rec.state},后端判定不可用,零重复计费)`);
        return;
      }
      if (rec) {
        console.log(
          `[episode.video] ${tag}预热 ${it.title}: 入参与本会话上一轮 IR 不同` +
            `(跨族换模型/改提示词/时长画幅/参考图),需重新 IR(state=${rec.state},族=${irClass || '未知'})`,
        );
      }
      // 登记由 launchIrEntry 内部统一完成(条目建好即登记,受理后按状态修正)——
      // 调用方不预登记:预登记会与「复用同片段在途条目」的提前返回分支打架
      // (把在途条目的签名改写成新请求的签名,导致结算时误标 done)。
      await launchIrEntry(it.episodeId, it.title, body, projectId, undefined, {
        source: 'prewarm',
        irClass,
      });
    }),
  ).then((results) => {
    const failed = results.filter((r) => r.status === 'rejected').length;
    console.log(`[episode.video] ${tag}预热请求全部受理完成 用时=${Date.now() - prewarmStartedAt}ms 候选=${h3PrewarmItems.length} 签名一致跳过=${skippedSame} 实际发起=${h3PrewarmItems.length - skippedSame} 失败=${failed}(提交即失败的条目已标失败可点重试;视频轮到该片段时 adapter 仍会兜底 IR)`);
  });
  // 闭合上面的 async IIFE（重构时漏写，导致后面所有代码被解析进 IIFE 内部）
  // — 缺这一行时 TS/esbuild 报「Expected `,` or `)` but found `function`」
  })();
}

/**
 * 构造视频提交计划(原 doGenerate 内的 API 调用构造,逐行搬移)。
 * doGenerate 调 invoke(); 批量预热调 prewarm —— 参数与真实提交字节级一致。
 */
/**
 * 拿到远端 videoTaskId / Bull jobId 后回写后端 llm_tasks.request_data：
 * ① 后端 checkDuplicateVideoTask 的远端核验以其为判据（简版 CLIENT_SIDE 模式下
 *   Bull job 提交后即 completed，防重只能凭 taskId 查远端真实状态）；
 * ② 刷新后 backendTaskToEntry 凭可恢复 ID 接续轮询。
 * 后端 update 为 request_data 整列替换，故以条目最新 metadata 为底合并，避免丢字段。
 */
function syncEpisodeVideoRemoteIds(
  taskEntryId: string,
  ids: { videoTaskId?: string; videoJobId?: string },
): void {
  const entry = useTaskQueueStore.getState().tasks.find((t) => t.id === taskEntryId);
  const backendId = entry?.metadata?.backendId as number | undefined;
  if (!backendId) return; // 建单 Promise 未回时跳过（与 completeTask 回写同口径）
  updateLlmTask(backendId, {
    request_data: {
      ...(entry?.metadata ?? {}),
      ...ids,
      // backendTaskToEntry 的可恢复 ID 认 jobId/videoJobId/videoTaskId/taskId 任一
      ...(ids.videoJobId ? { jobId: ids.videoJobId } : {}),
    },
  }).catch(() => {});
}

export function buildEpisodeVideoSubmitRequest(
  deps: VideoSubmitDeps,
  episodeId: string,
): EpisodeVideoSubmitPlan {
  const { episode, episodeNumber, episodeIndex, characters, scenes, videoModels, replaceUrlWithAssetId, buildUniversalReferenceRequestLocal, assetIdMap } = deps;
  const namingContext = { episodeNumber, episodeIndex };
  const generationMode = deps.generationMode;
  const styleHints = deps.styleHints;

  if (generationMode === 'first_last_frame') {
    const rawPrompt = (episode.firstLastFrameVideoPrompt || episode.videoPrompt || '')
      .replace(/@<role\s+character-id="[^"]+">([^<]*)<img[^>]*><\/role>/g, '$1')
      .replace(/@<role\s+character-id="[^"]+">([^<]*)<\/role>/g, '$1')
      .replace(/#<scene\s+scene-id="[^"]+">([^<]*)<img[^>]*><\/scene>/g, '$1')
      .replace(/#<scene\s+scene-id="[^"]+">([^<]*)<\/scene>/g, '$1')
      .replace(/<img[^>]*>/g, '')
      .replace(/\[图\d+\]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    // 提交时统一追加约束后缀（剥离旧后缀防重复，含方言禁令）；
    // 尾部再追加 step1 视觉风格提示词（子风格+画风），统一全片画面基调
    // ⚠️ 2026-11-13：表演指令前缀已停用（buildActingPrefix 返回空串，用户要求注释掉
    //    「IR 优化前自动前置的表演约束块」），这里保留调用位以便回滚。
    const actingPrefix = buildActingPrefix(characters, episode);
    const videoPrompt = withVisualStyleSuffix(withVideoPromptSuffix(`${actingPrefix}\n\n${rawPrompt}`), styleHints);
    const selectedModel = videoModels.find((m: any) => m.id === episode.model);
    const supports = selectedModel?.supports || {};
    // 首帧/尾帧能力：**两套能力位口径都认**（单标志 first_last_frame / 双标志 first_frame+last_frame）
    // —— ComfyUI 系（H3 首尾帧 / Pika H3 Flex 首尾帧）只声明单标志，
    //    只认双标志时 hasFirstFrame=false ⇒ frameSupportedModel 落到 fallbackModel
    //    ⇒ **选了 Pika/H3 首尾帧却把任务发给了火山的 Seedance**（用户实测）。
    const hasFirstFrame = supportsFirstFrameVideo(supports);
    const hasLastFrame = supportsLastFrameVideo(supports);
    const hasGenerateAudio = !!supports.generate_audio;
    const fallbackModel = videoModels.find((m: any) => supportsFirstFrameVideo(m.supports));
    const frameSupportedModel = hasFirstFrame && selectedModel ? selectedModel.id : fallbackModel?.id || '';
    // ── 片段视频时长口径(2026-11-12 统一)───────────────────────────────
    // **= 本片段所有分镜的 duration 之和**(再按模型可用的时长范围夹一次)。
    //
    // 为什么不用 episode.videoDuration(UI 滑块,默认 5s):
    //   首尾帧取自**本片段的首/末镜**,片段本就该整段演完;而片段内容按分镜时长展开是 10~15s。
    //   滑块值 5s 与内容 15s 不匹配 → 视频模型必须把 15s 的内容压进 5s
    //   → 动作/微表情等细节被整体丢弃(实测)。
    // 参考模式(全能参考)早就用分镜时长之和(refData.totalDuration),这里与它同口径。
    const shotDurationSum = (episode.shots || []).reduce(
      (sum: number, s: any) => sum + (Number(s.duration) || 0),
      0,
    );
    // 项目片段时长上限(15/30)——与参考模式 refData.totalDuration 同一口径
    const episodeMaxDuration = deps.episodeMaxDuration || 15;
    const frameModelDurationCfg = videoModels.find((m: any) => m.id === frameSupportedModel)?.duration;
    const modelMaxDuration = Number(frameModelDurationCfg?.max) || 15;
    const modelMinDuration = Number(frameModelDurationCfg?.min) || 1;
    // ── 对白时长体检(2026-11-15)──────────────────────────────────────────
    // 分镜 duration 是 LLM 给的，可能装不下台词（实测：104 字塞进 8 秒 = 13 字/秒
    // = 成片念经）。这里按《导演核心协议》「对白容量口径」(5 字/秒 + 1 秒)逐镜复算并告警。
    //
    // ⚠️ **只体检，不改时长**（2026-11-15 深度核查结论）：
    //   分镜提示词里内嵌了单镜秒数（【分镜N | Xs】），真正约束台词时长的是**提示词里的
    //   单镜秒数**，不是请求里的总时长 ⇒ 把总时长顶大治不了念经（模型仍按单镜秒数念），
    //   反而会让「提示词 / 请求时长 / 面板显示 / 积分预估 / DB 记录」五处口径分叉。
    //   ⇒ 这里只把问题说清楚（哪一镜、多少字、需要几秒），修法交给人。
    const timingChecks = checkShotDialogueTiming(
      episode.shots || [],
      (characters || []).map((c: any) => c?.name).filter(Boolean),
    );
    const videoDuration = Math.min(
      Math.max(shotDurationSum || Number(episode.videoDuration) || 5, modelMinDuration),
      modelMaxDuration,
      episodeMaxDuration,
    );
    const timingWarning = formatDialogueTimingWarning(timingChecks, '本片段');
    if (timingWarning) {
      console.warn(`[buildEpisodeVideoSubmitRequest] ${timingWarning}`);
    }
    // 片段级：整个片段的对白装不装得进一个 15 秒片段（超了 ⇒ 这一拍需要拆成几个片段）
    // 阈值按创作模式取（三模式统一为物理上限 60），与后端各模式的提示词同源
    const capacityWarning = formatEpisodeCapacityWarning(
      checkEpisodeDialogueCapacity(
        episode.shots || [],
        (characters || []).map((c: any) => c?.name).filter(Boolean),
        getEpisodeDialogueMaxChars(deps.creationMode),
      ),
      '本片段',
    );
    if (capacityWarning) {
      console.warn(`[buildEpisodeVideoSubmitRequest] ${capacityWarning}`);
    }
    if (shotDurationSum > modelMaxDuration) {
      console.warn(
        `[buildEpisodeVideoSubmitRequest] 分镜时长之和 ${shotDurationSum}s 超过模型上限 ${modelMaxDuration}s(${frameSupportedModel})，已按上限截断：尾部镜头可能被裁掉`,
      );
    }
    const canUseLastFrame = episode.lastFrameImageUrl && hasLastFrame;
    const canUseAudio = hasGenerateAudio;
    const ratio = getCurrentProjectAspectRatio();
    // 生效分辨率(与 UI 下拉显示口径一致):片段没存 videoResolution 时,
    // UI 显示的是兜底档(480p/模型首档),提交必须送同一个值,
    // 否则请求不带 resolution → 后端按自己的默认画布出片(用户选 480p 却出 720p)
    const frameResolution = resolveEffectiveVideoResolution(
      episode.videoResolution,
      videoModels.find((m: any) => m.id === frameSupportedModel),
    );

    if (episode.firstFrameImageUrl && canUseLastFrame) {
      const firstFrameUrl = replaceUrlWithAssetId(episode.firstFrameImageUrl);
      const lastFrameUrl = replaceUrlWithAssetId(episode.lastFrameImageUrl!);
      return {
        mode: 'frames',
        invoke: () => workflowApi.generateEpisodeVideoWithFramesApi(
          episodeId, videoPrompt, firstFrameUrl, lastFrameUrl, frameSupportedModel,
          canUseAudio, ratio, videoDuration, { resolution: frameResolution, ...namingContext },
          true, VIDEO_GENERATION_API_TIMEOUT,
        ),
        prewarm: { videoPrompt, model: frameSupportedModel, duration: videoDuration, ratio, firstFrameUrl, lastFrameUrl },
      };
    } else if (episode.firstFrameImageUrl) {
      const firstFrameUrl = replaceUrlWithAssetId(episode.firstFrameImageUrl);
      return {
        mode: 'frames',
        invoke: () => workflowApi.generateEpisodeVideoWithFramesApi(
          episodeId, videoPrompt, firstFrameUrl, undefined, frameSupportedModel,
          canUseAudio, ratio, videoDuration, { resolution: frameResolution, ...namingContext },
          true, VIDEO_GENERATION_API_TIMEOUT,
        ),
        prewarm: { videoPrompt, model: frameSupportedModel, duration: videoDuration, ratio, firstFrameUrl },
      };
    } else {
      return {
        mode: 'video',
        invoke: () => workflowApi.generateEpisodeVideoApi(
          episodeId, videoPrompt, frameSupportedModel, videoDuration,
          undefined, true, VIDEO_GENERATION_API_TIMEOUT, undefined, frameResolution, namingContext,
        ),
        prewarm: { videoPrompt, model: frameSupportedModel, duration: videoDuration },
      };
    }
  } else {
    const refData = buildUniversalReferenceRequestLocal(assetIdMap);
    console.log(`[buildEpisodeVideoSubmitRequest] buildUniversalReferenceRequest done, referenceModel=${refData.referenceModel}, originalModel=${refData.originalModel}, refImages=${refData.referenceImages.length}, refAudios=${refData.referenceAudios.length}, totalDuration=${refData.totalDuration}`);
    console.log(`[buildEpisodeVideoSubmitRequest] processedPrompt(first 200):`, (refData.processedPrompt || '').substring(0, 200));

    // 参考装配出口校验(2026-10-30 生产事故防线):任务历史「重新IR优化」实测 store characters
    // 为空 → 角色标记未转换、零人物图,两张同图道具凑数仍提交 IR(白跑还污染缓存表)。
    // 1) 强日志:processedPrompt 中残留的【角色:X】标记 = 提示词引用了但角色列表里找不到的角色;
    // 2) 拦截:角色列表为空但提示词有角色引用 = 角色数据未加载的坏状态,拒绝提交(刷新可恢复)。
    // 注意:角色列表非空但有残留标记(如 LLM 幻觉出的列表外配角)只告警不拦截,避免误杀。
    const residualRoleMarkers = refData.processedPrompt.match(/【角色:[^】]*】/g) || [];
    const residualSceneMarkers = refData.processedPrompt.match(/【场景:[^】]*】/g) || [];
    console.log(
      `[buildEpisodeVideoSubmitRequest] 参考装配校验 episode=${episodeId} ` +
      `chars=${characters.length} scenes=${scenes.length} refImages=${refData.referenceImages.length} ` +
      `场景参考图=${refData.sceneReferenceCount ?? 0} ` +
      `残留角色标记=${residualRoleMarkers.length}${residualRoleMarkers.length > 0 ? `(${residualRoleMarkers.slice(0, 5).join(',')}${residualRoleMarkers.length > 5 ? '…' : ''})` : ''} ` +
      `残留场景标记=${residualSceneMarkers.length}${residualSceneMarkers.length > 0 ? `(${residualSceneMarkers.slice(0, 3).join(',')}${residualSceneMarkers.length > 3 ? '…' : ''})` : ''}`,
    );
    if (characters.length === 0 && residualRoleMarkers.length > 0) {
      throw new Error(
        `角色数据未加载(提示词含 ${residualRoleMarkers.length} 个角色引用但角色列表为空),已拦截本次提交——请刷新页面后重试`,
      );
    }
    if (scenes.length === 0 && residualSceneMarkers.length > 0) {
      throw new Error(
        `场景数据未加载(提示词含 ${residualSceneMarkers.length} 个场景引用但场景列表为空),已拦截本次提交——请刷新页面后重试`,
      );
    }
    // 场景参考图缺失告警（2026-11-07 增强校验，不拦截）：
    // 场景列表非空却一个场景参考图都没解析出来 = 该片段的提示词里既没有【场景:】标记、
    // 也没提到任何场景名（LLM 整集漏标）。此时提交的视频**没有场景参考图**，
    // 画面与项目场景设定脱节。这里强告警让它可见（此前是完全静默的），
    // 但**不拦截**：拦截会中断用户的批量生成，且个别纯空镜/字幕片段本就不需要场景图。
    // 正常路径由两道兜底保证：后端 enrich 阶段按场景名回捞补标记 + 前端扫描范围扩展。
    if (scenes.length > 0 && (refData.sceneReferenceCount ?? 0) === 0) {
      console.error(
        `[buildEpisodeVideoSubmitRequest] ⚠️ 片段无场景参考图 episode=${episodeId} ` +
          `标题="${episode?.title || ''}" 场景数=${scenes.length} ` +
          `残留场景标记=${residualSceneMarkers.length} —— 该片段提交的视频将没有场景参考图` +
          `（LLM 整集漏标【场景:】且未提场景名）。建议重新生成分镜。`,
      );
    }
    const ratio = getCurrentProjectAspectRatio();

    if (refData.referenceImages.length === 0 && refData.referenceAudios.length === 0 && refData.referenceVideos.length === 0) {
      return {
        mode: 'video',
        invoke: () => workflowApi.generateEpisodeVideoApi(
          episodeId, refData.processedPrompt, episode.model, refData.totalDuration,
          undefined, true, VIDEO_GENERATION_API_TIMEOUT, ratio,
          resolveEffectiveVideoResolution(
            episode.videoResolution,
            videoModels.find((m: any) => m.id === episode.model),
          ),
          namingContext,
        ),
        prewarm: { videoPrompt: refData.processedPrompt, model: episode.model, duration: refData.totalDuration, ratio },
      };
    } else {
      const referenceImageUrls = refData.referenceImages.map(replaceUrlWithAssetId);
      // 参考生视频路径的生效分辨率(与 UI 显示口径一致,见上方 frameResolution 注释)
      const refResolution = resolveEffectiveVideoResolution(
        episode.videoResolution,
        videoModels.find((m: any) => m.id === refData.referenceModel),
      );
      // 衍生片段（参考视频=视频延长方式）：首帧引导语（延续视频1=上一片段视频，视频延长任务）插入【分镜时间线】之前，
      // 紧贴镜头内容；全能参考不支持 first_frame 角色与参考图混用。
      // 「向后延续」为官方文档要求的时间延长任务关键词（文档：提示词需表达向前/向后延长、延续、续写意图）。
      // 首帧参考方式无视频1，不注入该引导语（首帧引导由 buildUniversalReferenceRequest 的图1机制承担）
      // 2026-12-01:必须真的挂上了视频 URL 才注入 —— 上一片段视频未生成/历史里也没有时,
      // referenceVideos 为空,若仍写 <Video 1> 则 IR 输入含悬空引用(skill 报「幻觉引用(未附视频)」),
      // 提交给 ComfyUI 的工作流也根本没有视频可点名。
      const derivativeGuidance = isDerivativeVideoRefMode(episode) && refData.referenceVideos.length > 0
        ? '向后延续<Video 1>，画面无缝延续，'
        : '';
      const finalPrompt = withDerivativeGuidance(refData.processedPrompt, derivativeGuidance);
      console.log('[buildEpisodeVideoSubmitRequest] referenceImageUrls after replace:', referenceImageUrls);
      console.log('[buildEpisodeVideoSubmitRequest] derivativeGuidance:', derivativeGuidance || '(none)');
      console.log('[buildEpisodeVideoSubmitRequest] referenceVideos submitted:', refData.referenceVideos);
      return {
        mode: 'references',
        invoke: () => workflowApi.generateEpisodeVideoWithReferencesApi(
          episodeId, finalPrompt, referenceImageUrls, refData.referenceModel, ratio, refData.totalDuration,
          refData.referenceAudios.length > 0 || Object.keys(refData.referenceAudioMap).length > 0 || refData.referenceVideos.length > 0 || (refData.derivativeFirstFrames?.length ?? 0) > 0
            ? {
                resolution: refResolution,
                ...namingContext,
                referenceVideos: refData.referenceVideos.length > 0 ? refData.referenceVideos : undefined,
                referenceAudios: refData.referenceAudios.length > 0 ? refData.referenceAudios : undefined,
                referenceAudioMap: Object.keys(refData.referenceAudioMap).length > 0 ? refData.referenceAudioMap : undefined,
                // 衍生尾帧后置拼接(H3 Context-IR 新契约):仅基础态进 IR,尾帧由适配器在 IR 返回后拼接
                derivativeFirstFrames: refData.derivativeFirstFrames?.length ? refData.derivativeFirstFrames : undefined,
              }
            : {
                resolution: refResolution,
                ...namingContext,
                derivativeFirstFrames: refData.derivativeFirstFrames?.length ? refData.derivativeFirstFrames : undefined,
              },
          true, VIDEO_GENERATION_API_TIMEOUT,
        ),
        // prewarm 保持基础态(不含 derivativeFirstFrames,与 IR 输入口径一致,预热结果提交时直接命中);
        // 与真实提交「基础部分字节级一致」——参考音频也必须带(后端 IR 缓存签名含音频 URL,
        // 漏带会让预热产物在提交时判 stale、同步重跑一轮 5 分钟 IR)。
        prewarm: {
          videoPrompt: finalPrompt, model: refData.referenceModel,
          duration: refData.totalDuration, ratio, referenceImageUrls,
          referenceAudioUrls: refData.referenceAudios.length > 0 ? refData.referenceAudios : undefined,
        },
      };
    }
  }
}


/**
 * 视频生成完成后建行到项目资产库
 * （creator_drama_project_assets，category=image_asset，asset_type=episode_video），
 * 返回 url → assetId 映射；建行失败不阻断视频展示（返回空 Map）
 */
async function createEpisodeVideoAssetRows(
  projectId: string | undefined,
  episodeNumber: number,
  urls: string[],
  metadata: Record<string, any>,
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const validUrls = urls.filter((u) => !!u);
  if (!projectId || projectId === 'default' || validUrls.length === 0) return map;
  try {
    const res = await projectSyncApi.createImageAssets(projectId, {
      assets: validUrls.map((url) => ({
        episode_number: episodeNumber,
        asset_type: 'episode_video',
        original_url: url,
        source: 'ai',
        metadata,
      })),
    });
    const rows = (res?.data || []) as any[];
    for (const row of rows) {
      const assetId = row?.asset_key || row?.id;
      const url = row?.data?.original_url;
      if (assetId && url) map.set(url, assetId);
    }
  } catch (e) {
    console.error('[createEpisodeVideoAssetRows] 视频资产建行失败（不影响视频展示）:', e);
  }
  return map;
}

export interface EpisodeVideoSliceActions {
  /** disableIrFirstFrame=true 时强制走基础态 IR（批量生成视频用：批量不支持「首帧进 IR」） */
  generateEpisodeVideo: (episodeId: string, assetIdMap?: Map<string, string>, opts?: { disableIrFirstFrame?: boolean }) => Promise<void>;
  /** 取消片段的视频生成（二次确认后调用）：未提交移出批量队列，已提交停止轮询并清除任务状态 */
  cancelEpisodeVideo: (episodeId: string) => void;
  getEpisodeVideoPreviewData: (episodeId: string) => { endpoint: string; body: any } | null;
  pollVideoTaskStatus: (episodeId: string, taskId: string, taskQueueTaskId?: string) => Promise<void>;
  /** 按既有 videoTaskId 恢复轮询（重试优先路径，不重新提交）；false=恢复被拒不可回退提交 */
  resumeVideoTaskByTaskId: (episodeId: string, videoTaskId: string, taskQueueTaskId: string) => Promise<boolean>;
  checkPendingVideoTasks: () => void;
  resumeBullVideoPolling: (taskQueueTaskId: string, jobId: string, episodeId: string) => void;
}

export function createEpisodeVideoSlice(set: SetFn, get: GetFn): EpisodeVideoSliceActions {
  /**
   * 启动模拟进度计时器（幂等：已在运行则跳过，保证 Bull→视频任务两阶段进度连续不回退）
   * 计时器检测到任务结束（isGenerating=false 或 progress>=100）会自动停止，避免泄露
   */
  const startVideoProgressTimer = (episodeId: string) => {
    if (VIDEO_PROGRESS_TIMERS.has(episodeId)) return;
    const startTime = Date.now();
    const intervalId = setInterval(() => {
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep || !ep.isGenerating || (ep.videoGenerationProgress ?? 0) >= 100) {
        stopVideoProgressTimer(episodeId);
        return;
      }
      const progress = calcSimulatedProgress((Date.now() - startTime) / 1000);
      set((state) => ({
        episodes: state.episodes.map((e) =>
          e.id === episodeId ? { ...e, videoGenerationProgress: progress } : e
        ),
      }));
    }, VIDEO_PROGRESS_TICK);
    VIDEO_PROGRESS_TIMERS.set(episodeId, intervalId);
  };

  // 任务队列恢复事件驱动：中断的 episode-video 任务被恢复为 polling（或被标记为可恢复 failed）后，
  // 自动触发 checkPendingVideoTasks 路由（启动 Bull/Phase2 轮询）。
  // 避免恢复依赖「数据加载完成 vs 任务队列用户域重载」的先后时序——
  // 此前若任务队列在数据加载后才完成恢复，workflow 侧再无触发点，任务永远悬停
  let recoveryTriggerTimer: ReturnType<typeof setTimeout> | null = null;
  useTaskQueueStore.subscribe((state, prev) => {
    const prevStatusById = new Map(prev.tasks.map((t) => [t.id, t.status]));
    const becameRecoverable = state.tasks.some((t) => {
      if (t.type !== 'episode-video') return false;
      if (prevStatusById.get(t.id) === t.status) return false;
      if (t.status === 'polling') return !!(t.metadata?.videoTaskId || t.metadata?.videoJobId);
      // 后端水合的「刷新中断且无ID」条目：交由 noIdTasks 按 episodeId 反查。
      // 手动取消没有 refreshInterrupted 标记，不会从这里复活。
      if (t.status === 'cancelled') return t.metadata?.refreshInterrupted === true;
      if (t.status === 'failed') {
        return (
          t.error === '页面刷新，任务中断' ||
          t.error === 'Bull 任务轮询超时' ||
          t.error === '任务中断且无法恢复（缺少 jobId/videoTaskId）'
        );
      }
      return false;
    });
    if (!becameRecoverable || recoveryTriggerTimer) return;
    recoveryTriggerTimer = setTimeout(() => {
      recoveryTriggerTimer = null;
      get().checkPendingVideoTasks();
    }, 300);
  });

  /**
   * 视频写回全量陷阱（排障专用，勿删）：
   * 订阅 workflow store，任何路径让片段发生以下突变都会打印完整调用栈——
   * 1) 视频字段 空→有（generatedVideoUrl / generatedVideos）
   * 2) isGenerating false→true
   * 3) videoTaskId 从无到有
   * 「导入不载入视频后视频复活」类问题的写入者定位，不靠推理，靠栈。
   * 注意：setTimeout 延迟订阅——本 slice 在 create() 期间执行，
   * 此时 useWorkflowStore 尚处 TDZ（循环导入），不能立即 subscribe。
   */
  setTimeout(() => {
    useWorkflowStore.subscribe((state, prev) => {
    try {
      if (state.episodes === prev.episodes || !Array.isArray(state.episodes)) return;
      const prevById = new Map((prev.episodes || []).map((e) => [e.id, e]));
      for (const ep of state.episodes) {
        const before = prevById.get(ep.id);
        if (!before) continue;
        const hadVideo = !!before.generatedVideoUrl || (before.generatedVideos || []).length > 0;
        const hasVideo = !!ep.generatedVideoUrl || (ep.generatedVideos || []).length > 0;
        if (!hadVideo && hasVideo) {
          // eslint-disable-next-line no-console
          console.error(
            `[VIDEO-WRITE-TRAP] 片段获得视频 id=${ep.id} title=${ep.title}\n` +
            `  url=${(ep.generatedVideoUrl || '(历史)').slice(-60)} taskId=${ep.videoTaskId || '(无)'} isGenerating=${ep.isGenerating}\n` +
            `  写入调用栈:`,
            new Error('trace').stack,
          );
        }
        if (!before.isGenerating && ep.isGenerating) {
          // eslint-disable-next-line no-console
          console.warn(
            `[VIDEO-WRITE-TRAP] isGenerating false→true id=${ep.id} title=${ep.title} taskId=${ep.videoTaskId || '(无)'}\n  调用栈:`,
            new Error('trace').stack,
          );
        }
        if (!before.videoTaskId && ep.videoTaskId) {
          // eslint-disable-next-line no-console
          console.warn(
            `[VIDEO-WRITE-TRAP] videoTaskId 从无到有 id=${ep.id} title=${ep.title} taskId=${ep.videoTaskId}\n  调用栈:`,
            new Error('trace').stack,
          );
        }
      }
    } catch { /* 陷阱自身异常不阻断 */ }
    });
  }, 0);

  /**
   * 任务条目与片段实际状态对账（兜底清扫）：
   * 视频已写回片段、但任务抽屉条目永远卡在「生成中…/等待中」的场景——
   * 轮询完成时只结算自己的 entryId，残留/重复/刷新恢复的条目无人认领，
   * 之后不再有任何事件触达它们（订阅只监听状态变化，卡死的条目状态不变）。
   * 每 20s 扫一遍：片段已有视频→条目补完成；片段已失败/取消且不在生成→条目同步终态。
   *
   * ★ 产物归属校验（2026-11-18，关键修复）：
   * 「片段上有视频」**不等于**「这个视频是本条目产出的」。跨标签页场景下，
   * 另一个标签页的**陈旧快照**会把服务端分集数据覆盖回旧值（旧视频 URL + 旧
   * videoTaskId），本页随后整集重载 → 片段的旧视频/旧 taskId 复活 →
   * 本函数用**旧视频**把在途条目结算成「已完成」→ 用户观感：
   * 「点重新生成 → 另一个片段直接生成成功，前一个片段的任务也直接结束了」
   * （2026-11-18 build 环境实测：20:19:55/20:20:00 连续点两个片段重新生成，
   *  20:20:17 两条在途任务被同一次扫描用旧视频结算为「已完成」）。
   * 因此：**只有「条目 metadata.videoTaskId === 片段 videoTaskId」才允许结算**；
   * 缺失/不一致一律跳过并记日志——宁可条目多挂一会儿，也不能假成功
   * （假成功会让真实产物被「过期写回守卫」丢弃，白花一次生成的钱）。
   */
  const reconcileVideoTaskEntries = () => {
    try {
      const tq = useTaskQueueStore.getState();
      const eps = get().episodes;
      if (!eps?.length || !tq.tasks.length) return;
      for (const t of tq.tasks) {
        if (t.type !== 'episode-video') continue;
        if (t.status !== 'pending' && t.status !== 'running' && t.status !== 'polling') continue;
        const epId = (t.metadata?.episodeId || t.metadata?.subId) as string | undefined;
        if (!epId) continue;
        const ep = eps.find((e) => e.id === epId);
        if (!ep) continue;
        if (ep.generatedVideoUrl) {
          const entryTaskId = t.metadata?.videoTaskId as string | undefined;
          const epTaskId = ep.videoTaskId as string | undefined;
          // 「片段有视频 + 仍停在生成中」= 这个视频是**旧产物**（完成写回会把
          // videoTaskStatus 清成 undefined）→ 不是本条目的产物 → 不结算。
          if (ep.videoTaskStatus === 'processing') {
            console.log(
              `[reconcileVideoTaskEntries] 跳过补完成: ${t.name}（片段有视频但仍处于生成中=旧产物，非本条目产物）`,
            );
            continue;
          }
          if (!entryTaskId || !epTaskId || entryTaskId !== epTaskId) {
            console.log(
              `[reconcileVideoTaskEntries] 跳过补完成: ${t.name}（片段上的视频不属本条目：` +
                `条目videoTaskId=${entryTaskId || '无'} 片段videoTaskId=${epTaskId || '无'}` +
                `${entryTaskId && epTaskId ? '（不一致=旧数据/他人产物）' : '（缺失=无法证明归属）'}，等待真实轮询写回）`,
            );
            continue;
          }
          tq.completeTask(t.id, { videoUrl: ep.generatedVideoUrl });
          console.log(`[reconcileVideoTaskEntries] 条目补完成: ${t.name}（片段已有视频且归属一致，条目卡在 ${t.status}）`);
        } else if (!ep.isGenerating && ep.videoTaskError) {
          if (ep.videoTaskError === '已手动取消') {
            tq.updateTask(t.id, { status: 'cancelled', error: '已手动取消' });
          } else {
            tq.failTask(t.id, ep.videoTaskError);
          }
          console.log(`[reconcileVideoTaskEntries] 条目补终态: ${t.name}（片段已失败/取消，条目卡在 ${t.status}）`);
        }
      }
    } catch {
      // 对账失败不阻断主流程
    }
  };
  // 首次 5s 后运行（等数据水合完成），之后每 20s 一次
  setTimeout(reconcileVideoTaskEntries, 5000);
  setInterval(reconcileVideoTaskEntries, 20000);

  /**
   * 产物找回（2026-11-18）：把「已生成成功但没写回片段」的产物补回片段。
   *
   * 背景：写回守卫原本按片段的**运行期字段**（isGenerating）判「过期」，而该字段
   * 服务端不持久化 → 生成期间一次整集重载/跨标签页刷新就让它失真 → 真实产物被
   * 当"过期"丢弃：ComfyUI 已生成成功、任务历史显示成功，片段却仍是旧视频
   * （2026-11-18 实测：第9集片段82/83 连续丢两条已付费产物）。
   * 守卫已修（改用「本链条目是否在途」为权威），但**已经丢掉的产物**要补回来：
   * 本函数用**任务条目自己的产物**（条目 result 里的 videoUrl）回填。
   *
   * 触发条件（须同时满足）：
   *   ① 片段没有当前视频（generatedVideoUrl 为空）；
   *   ② 片段仍停在「生成中」（videoTaskStatus==='processing'）——用户主动删视频时
   *      片段不是这个态 → 不会被误复活；
   *   ③ 该片段**没有在途任务**（无 pending/running/polling 的 episode-video 条目）
   *      ——还在生成就等真实写回，不用旧产物顶替；
   *   ④ 该片段存在**已完成**的 episode-video 条目，其 result 带 videoUrl；
   *   ⑤ 该片段不属于运行中的批量队列（批量队列「已有视频即算成功」的语义会被
   *      顶替出来的旧视频误触发，导致该片段被跳过不生成）。
   */
  const recoverLostVideoProducts = () => {
    try {
      const tq = useTaskQueueStore.getState();
      const eps = get().episodes;
      if (!eps?.length || !tq.tasks.length) return;
      for (const ep of eps) {
        if (ep.generatedVideoUrl) continue;
        if (ep.videoTaskStatus !== 'processing') continue;
        const epId = ep.id;
        const hasActiveTask = tq.tasks.some(
          (t) =>
            t.type === 'episode-video' &&
            (t.metadata?.episodeId === epId || t.metadata?.subId === epId) &&
            (t.status === 'pending' || t.status === 'running' || t.status === 'polling'),
        );
        if (hasActiveTask) continue; // ③ 还在生成 → 等真实写回
        if (isEpisodeOwnedByRunningQueue(epId)) continue; // ⑤ 批量队列自有片段
        const done = tq.tasks
          .filter(
            (t) =>
              t.type === 'episode-video' &&
              (t.metadata?.episodeId === epId || t.metadata?.subId === epId) &&
              t.status === 'completed',
          )
          .map((t) => ({ t, url: extractTaskVideoUrl(t.result), at: t.updatedAt || t.createdAt }))
          .filter((x) => !!x.url)
          .sort((a, b) => b.at - a.at)[0];
        if (!done?.url) continue;
        const url = done.url;
        set((state) => ({
          episodes: state.episodes.map((e) =>
            e.id === epId
              ? {
                  ...e,
                  generatedVideoUrl: url,
                  isGenerating: false,
                  videoGenerationProgress: 100,
                  videoTaskStatus: undefined,
                  videoTaskError: undefined,
                }
              : e,
          ),
        }));
        console.log(
          `[recoverLostVideoProducts] 找回丢失产物 episode=${epId} title=${ep.title} url=${url}（来源任务条目：${done.t.name}）`,
        );
      }
    } catch {
      // 找回失败不阻断主流程
    }
  };
  setTimeout(recoverLostVideoProducts, 8000);
  setInterval(recoverLostVideoProducts, 20000);

  return {
    /** 取消片段的视频生成（二次确认后调用）：未提交移出批量队列，已提交停止轮询并清除任务状态 */
    cancelEpisodeVideo: (episodeId: string): void => {
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep) {
        console.warn(`[cancelEpisodeVideo] episode=${episodeId} 不存在,跳过`);
        return;
      }
      // 幂等取消:不再以 isGenerating 早退——停止批量需要对「剩余全部」条目调用本方法,
      // 覆盖瞬态重试等待期(提交失败后条目被置回 polling、episode 已非 generating,
      // 早退会漏掉 CANCELLED_GENERATIONS 标记,重试稍后复活成残留)。非 generating 时
      // 仅跳过远端取消与状态清理,本地终结(条目取消/重试拦截/队列标记)照常执行。
      const wasGenerating = !!ep.isGenerating;
      const videoTaskId = ep.videoTaskId;
      if (wasGenerating && videoTaskId) {
        CANCELLED_VIDEO_POLLS.add(`${episodeId}:${videoTaskId}`);
        // 通知后端取消远端任务（ComfyUI /interrupt + 删 history），尽力而为不阻塞——
        // 此前只停前端轮询，远端任务继续占着串行队列槽位跑几十分钟
        workflowApi.cancelVideoTaskApi(
          episodeId,
          videoTaskId,
          ep.model,
          get().currentProjectId,
        ).catch((e: any) => {
          console.warn(`[cancelEpisodeVideo] 后端取消任务失败（忽略，已停止前端轮询）: ${e?.message}`);
        });
      }
      // Phase 1（Bull 排队中、尚未拿到 videoTaskId）：同步通知后端取消排队任务——
      // 否则停止批量后，已排队未提交模型的 job 拿到并发许可后照常提交 ComfyUI，
      // 占住许可跑满轮询超时（30 分钟），后续任务全部堵死（「停止→重启批量→永远排队」根因之一）
      if (wasGenerating && !videoTaskId) {
        const videoJobId = useTaskQueueStore.getState().tasks.find(
          (t) => t.type === 'episode-video' && (t.metadata?.episodeId === episodeId || t.metadata?.subId === episodeId),
        )?.metadata?.videoJobId as string | undefined;
        if (videoJobId) {
          workflowApi.cancelQueueJobApi(videoJobId).catch((e: any) => {
            // 已运行（400 任务已开始生成）等失败均可忽略——远端任务无法召回时本就靠停止轮询兜底
            console.warn(`[cancelEpisodeVideo] 后端取消排队任务失败（忽略，已停止前端轮询）: ${e?.message}`);
          });
        }
      }
      // 拦截可能挂起的瞬态重试，并释放重入锁（无条件:重试等待期 episode 可能已非 generating）
      CANCELLED_GENERATIONS.add(episodeId);
      GENERATING_EPISODES.delete(episodeId);
      stopVideoProgressTimer(episodeId);
      // 任务抽屉条目置 cancelled（updateTask 咽喉点会同步后端 llm_tasks,防刷新载入残留）
      const tq = useTaskQueueStore.getState();
      const settleEntries = tq.tasks.filter(
        (t) => t.type === 'episode-video' && (t.metadata?.episodeId === episodeId || t.metadata?.subId === episodeId),
      );
      for (const t of settleEntries) {
        if (t.status === 'pending' || t.status === 'running' || t.status === 'polling') {
          console.log(`[cancelEpisodeVideo] 条目终结 ${t.name}(id=${t.id.slice(0, 12)} backendId=${t.metadata?.backendId ?? '-'} ${t.status}→cancelled)`);
          tq.updateTask(t.id, { status: 'cancelled', error: '已手动取消' });
        }
      }
      console.log(`[cancelEpisodeVideo] 本地终结完成 episode=${ep.title || episodeId}: 匹配条目 ${settleEntries.length} 个(活跃已置cancelled)/重试拦截标记已加/队列跳过标记已加${wasGenerating ? '/片段状态已清' : '(非generating,跳过远端取消与状态清)'}`);
      // 批量队列中未提交的条目标记取消（runQueue 跳过，不再提交 API）
      get().cancelBatchVideoItem(episodeId);
      if (wasGenerating) {
        // 清除片段生成状态；videoTaskError 标记「已手动取消」供批量队列识别为跳过而非失败
        set((state) => ({
          episodes: state.episodes.map((e) =>
            e.id === episodeId
              ? { ...e, isGenerating: false, videoGenerationProgress: 0, videoTaskId: undefined, videoTaskStatus: undefined, videoTaskError: '已手动取消' }
              : e
          ),
        }));
      }
      console.log(`[cancelEpisodeVideo] 已取消片段 ${ep.title || episodeId} 的视频生成（taskId=${videoTaskId || '未提交'}, wasGenerating=${wasGenerating}）`);
    },


    getEpisodeVideoPreviewData: (episodeId: string): { endpoint: string; body: any } | null => {
      const { episodes, characters, scenes } = get();
      const episode = episodes.find((e) => e.id === episodeId);
      if (!episode) return null;

      const generationMode = episode.videoGenerationMode || 'reference_image';
      let previewRequestData: { endpoint: string; body: any } | null = null;

      const videoModels = get().videoModels;
      const currentModelConfig = videoModels.find((m) => m.id === episode.model);
      // 合规判定与资产 URL 构造均由厂商 helper 提供（Seedance 专属，不在此硬编码标志/scheme）
      const complianceHelpers = getComplianceHelpers(currentModelConfig?.provider);
      const needsCompliance = complianceHelpers?.isComplianceRequired(currentModelConfig) ?? false;

      // 构建统一的 assetIdMap：imageUrl → 厂商合规 assetId（从 image_asset.data 缓存读取）。
      // 2026-11-27 合规口径升级：每角色只审 1 张形象照（取消头像送审），并入三类图中
      // 「已有合规结果」的项（形象照/多视图必须进 map，否则预览与批量生成保持原始 URL 提交）；
      // 场景图由 resolveSceneImageUrl 单独解析
      const assetIdMap = new Map<string, string>();
      if (needsCompliance) {
        for (const char of characters) {
          const allImages = [
            ...(char.avatarImages || []),
            ...(char.multiViewImages || []),
            ...(char.fullBodyImages || []),
          ];
          for (const img of allImages) {
            const imgData = img.assetId ? projectSyncApi.getCachedImageData(img.assetId) : undefined;
            const compliance = imgData ? readAnyCompliance(imgData) : undefined;
            if (compliance?.assetId && img.imageUrl && !assetIdMap.has(img.imageUrl)) {
              assetIdMap.set(img.imageUrl, compliance.assetId);
            }
          }
        }
        // 首尾帧图：同样从缓存读合规 assetId，与 doGenerate 的 effectiveAssetIdMap 保持一致，
        // 确保预览 dialog 展示的 firstFrameUrl/lastFrameUrl 与实际提交一致（已替换为厂商 assetId）
        for (const f of [
          { assetId: episode.firstFrameImageAssetId, imageUrl: episode.firstFrameImageUrl },
          { assetId: episode.lastFrameImageAssetId, imageUrl: episode.lastFrameImageUrl },
        ]) {
          if (!f.assetId || !f.imageUrl) continue;
          const imgData = projectSyncApi.getCachedImageData(f.assetId);
          const compliance = imgData ? readAnyCompliance(imgData) : undefined;
          if (compliance?.assetId && !assetIdMap.has(f.imageUrl)) {
            assetIdMap.set(f.imageUrl, compliance.assetId);
          }
        }
        // 分镜参考附件图：与 doGenerate 一致，从 assetKey 缓存补 url→合规 assetId
        for (const s of episode.shots || []) {
          for (const a of s.referenceAssets || []) {
            if (a.type !== 'image' || !a.assetKey || !a.assetId) continue;
            const imgData = projectSyncApi.getCachedImageData(a.assetKey);
            const compliance = imgData ? readAnyCompliance(imgData) : undefined;
            if (compliance?.assetId && !assetIdMap.has(a.assetId)) {
              assetIdMap.set(a.assetId, compliance.assetId);
            }
          }
        }
      }

      const replaceUrlWithAssetId = (url: string | undefined): string | undefined => {
        if (!needsCompliance || !url || !complianceHelpers) return url;
        return complianceHelpers.resolveReferenceUrl(url, undefined, assetIdMap);
      };

      if (generationMode === 'first_last_frame') {
        let rawPrompt = episode.firstLastFrameVideoPrompt || episode.videoPrompt || '';
        rawPrompt = rawPrompt.replace(/@<role\s+character-id="[^"]+">([^<]*)<img[^>]*><\/role>/g, '$1').replace(/@<role\s+character-id="[^"]+">([^<]*)<\/role>/g, '$1').replace(/#<scene\s+scene-id="[^"]+">([^<]*)<img[^>]*><\/scene>/g, '$1').replace(/#<scene\s+scene-id="[^"]+">([^<]*)<\/scene>/g, '$1').replace(/<img[^>]*>/g, '').replace(/\[图\d+\]/g, '').replace(/\s+/g, ' ').trim();
        // 预览与真实提交一致：统一追加约束后缀（剥离旧后缀防重复）+ step1 视觉风格提示词
        const videoPrompt = withVisualStyleSuffix(withVideoPromptSuffix(rawPrompt), getVisualStyleHints(get));
        const selectedModel = videoModels.find((m) => m.id === episode.model);
        const supports = selectedModel?.supports || {};
        // 首帧/尾帧能力：两套口径都认（见 buildEpisodeVideoSubmitRequest 同处注释）
        const hasFirstFrame = supportsFirstFrameVideo(supports);
        const hasLastFrame = supportsLastFrameVideo(supports);
        const hasGenerateAudio = !!supports.generate_audio;
        const fallbackModel = videoModels.find((m) => supportsFirstFrameVideo(m.supports));
        const frameSupportedModel = hasFirstFrame && selectedModel ? selectedModel.id : fallbackModel?.id || '';
        const videoDuration = episode.videoDuration || 5;
        const canUseLastFrame = episode.lastFrameImageUrl && hasLastFrame;
        const canUseAudio = hasGenerateAudio;
        // 生效分辨率(与真实提交同一口径,见 resolveEffectiveVideoResolution 注释)
        const frameResolution = resolveEffectiveVideoResolution(
          episode.videoResolution,
          videoModels.find((m: any) => m.id === frameSupportedModel),
        );

        if (episode.firstFrameImageUrl && canUseLastFrame) {
          previewRequestData = { endpoint: `/api/creator/episode/${episodeId}/video-with-frames`, body: { videoPrompt, firstFrameUrl: replaceUrlWithAssetId(episode.firstFrameImageUrl), lastFrameUrl: replaceUrlWithAssetId(episode.lastFrameImageUrl), model: frameSupportedModel, generateAudio: canUseAudio, ratio: getCurrentProjectAspectRatio(), duration: videoDuration, resolution: frameResolution } };
        } else if (episode.firstFrameImageUrl) {
          previewRequestData = { endpoint: `/api/creator/episode/${episodeId}/video-with-frames`, body: { videoPrompt, firstFrameUrl: replaceUrlWithAssetId(episode.firstFrameImageUrl), model: frameSupportedModel, generateAudio: canUseAudio, ratio: getCurrentProjectAspectRatio(), duration: videoDuration, resolution: frameResolution } };
        } else {
          previewRequestData = { endpoint: `/api/creator/episode/${episodeId}/video`, body: { videoPrompt, model: frameSupportedModel, duration: videoDuration, resolution: frameResolution } };
        }
      } else {
        const currentEpisodeNumber = get().currentEpisodeNumber ?? 1;
        const episodeCharacters = filterCharacterPortraitsByEpisode(characters, currentEpisodeNumber);
        // 衍生片段（参考视频=视频延长方式）：上一片段视频作为 reference_video（视频1）提交。
        // 传公网 URL 即可——官方延长示例即用公网 URL；asset:// 仅真人人像(LivenessFace)素材强制，
        // AIGC 组视频资产用作 reference_video 会被火山判为 internal error（实测 500），不再使用。
        // 首帧参考（first_frame）方式不提交上一视频，尾帧由 buildUniversalReferenceRequest 作图1收集
        // 2026-12-01:与真实提交路径同口径,改走 resolveSegmentVideoUrl 覆盖 generatedVideos 历史
        const prevEpisode = isDerivativeVideoRefMode(episode)
          ? getPrevVisibleEpisode(episodes, episodeId)
          : undefined;
        const derivativePrevVideoUrl = prevEpisode ? resolveSegmentVideoUrl(prevEpisode) : '';
        const refData = buildUniversalReferenceRequest(episode, episodeCharacters, scenes, videoModels, getVideoPromptFormatter, assetIdMap, characters, get().episodeMaxDuration || 15, get().props, derivativePrevVideoUrl, get().currentEpisodeNumber ?? 1, getVisualStyleHints(get), false, undefined,
          // 「首帧进 IR」：与**真实提交路径**同一口径(片段级 episode.irIncludeFirstFrame,
          // 见 EpisodeShotListSection 传给 submitFn 的 irOptions)。
          // 漏传时预览走的是「H3 后置拼接」基础态契约(尾帧不进 referenceImageUrls、
          // body 带 derivativeFirstFrames、提示词无「首帧严格参考[图1]」引导语),
          // 而真实提交走「尾帧置顶图1」契约 → 用户在预览弹窗核对的请求体与实际发出的
          // 在参考图数量/顺序、提示词、字段三处都不同(2026-11-23 复审发现)
          episode.irIncludeFirstFrame === true ? { includeFirstFrameInIr: true } : undefined);
        if (refData.referenceImages.length === 0 && refData.referenceAudios.length === 0 && refData.referenceVideos.length === 0) {
          previewRequestData = { endpoint: `/api/creator/episode/${episodeId}/video`, body: { videoPrompt: refData.processedPrompt, model: episode.model, ratio: getCurrentProjectAspectRatio(), duration: refData.totalDuration, resolution: resolveEffectiveVideoResolution(episode.videoResolution, videoModels.find((m: any) => m.id === episode.model)) } };
        } else {
          // 衍生片段（参考视频=视频延长方式）：首帧引导语（延续视频1=上一片段视频）仅该方式注入；
          // 首帧参考方式无视频1，由 buildUniversalReferenceRequest 的图1首帧机制引导
          // 2026-12-01:与真实提交路径同口径,没有视频 URL 时不注入 <Video 1> 悬空引用
          const derivativeGuidance = isDerivativeVideoRefMode(episode) && refData.referenceVideos.length > 0
            ? '向后延续<Video 1>，画面无缝延续，'
            : '';
          const refResolution = resolveEffectiveVideoResolution(
            episode.videoResolution,
            videoModels.find((m: any) => m.id === refData.referenceModel),
          );
          previewRequestData = { endpoint: `/api/creator/episode/${episodeId}/video-with-references`, body: { videoPrompt: withDerivativeGuidance(refData.processedPrompt, derivativeGuidance), referenceImageUrls: refData.referenceImages.map((u) => replaceUrlWithAssetId(u) || u), referenceVideos: refData.referenceVideos.length > 0 ? refData.referenceVideos : undefined, referenceAudios: refData.referenceAudios.length > 0 ? refData.referenceAudios : undefined, referenceAudioMap: Object.keys(refData.referenceAudioMap).length > 0 ? refData.referenceAudioMap : undefined, derivativeFirstFrames: refData.derivativeFirstFrames?.length ? refData.derivativeFirstFrames : undefined, model: refData.referenceModel, ratio: getCurrentProjectAspectRatio(), duration: refData.totalDuration, resolution: refResolution } };
        }
      }

      return previewRequestData;
    },

    generateEpisodeVideo: async (
      episodeId: string,
      assetIdMap?: Map<string, string>,
      /**
       * 「首帧进 IR」开关覆盖（2026-11-23）：`disableIrFirstFrame` = 强制走基础态。
       * 批量生成视频传 true —— 用户要求「批量 IR 与批量生成视频不支持首帧进 IR」，
       * 批量场景首帧是运行时产物（上一片段视频尾帧），预热时还不存在，带上必失配 → IR 双跑计费。
       */
      opts?: { disableIrFirstFrame?: boolean },
    ) => {
      const { episodes } = get();
      const episode = episodes.find((e) => e.id === episodeId);
      console.log(`[generateEpisodeVideo] ENTRY episodeId=${episodeId}, found=${!!episode}, mode=${episode?.videoGenerationMode}, model=${episode?.model}, shots=${episode?.shots?.length ?? 0}, assetIdMapSize=${assetIdMap?.size ?? 0}`);
      if (!episode) {
        console.error('[generateEpisodeVideo] episode not found, returning silently');
        return;
      }

      // 「首帧进 IR」：片段级开关 episode.irIncludeFirstFrame（IR 详情弹窗 checkbox，默认关）。
      // 打开后本片段的手动 IR / 单片段生成视频 / 单片段预热都带首帧图 → 入参字节级一致，
      // 手动 IR 的产物能被随后的视频提交命中复用（否则提交按基础态重算 → 快照失配 → 手动 IR 白跑）。
      const includeFirstFrameInIr = !opts?.disableIrFirstFrame && episode.irIncludeFirstFrame === true;
      if (episode.irIncludeFirstFrame === true && opts?.disableIrFirstFrame) {
        console.log(
          `[generateEpisodeVideo] 批量路径: 强制基础态 IR(片段已开「首帧进IR」,批量不支持该开关) episode=${episodeId.slice(0, 8)}`,
        );
      }

      // 提交上下文(模型回退/合规映射/参考请求构造)抽为共享助手 prepareVideoSubmitDeps:
      // generateEpisodeVideo 与 H3 批量预热走同一份实现,保证预热参数与真实提交一致
      const deps = prepareVideoSubmitDeps(
        get,
        episodeId,
        assetIdMap,
        includeFirstFrameInIr ? { includeFirstFrameInIr: true } : undefined,
      );
      if (!deps) {
        console.error('[generateEpisodeVideo] prepareVideoSubmitDeps 未找到片段, 返回');
        return;
      }
      const { generationMode } = deps;

      // fixes-20261024-1: 单片段生成同步发起 H3 Context-IR 预热(与批量走同一出口)。
      // 此前 IR 仅在服务端视频提交内静默执行,历史任务面板看不到——IR 耗 20~95s 期间
      // 面板只有「生成视频」一条,用户无法感知 IR 进度/失败。现与批量一样:
      // 面板出现「IR优化」条目 + 共享结算轮询(3s 一拍)在途/终态落条目。
      // 防双发:irPrewarmRegistry 登记(带入参签名)——同片段若本轮批量已用同一份入参
      // 预热过(或手动「重新 IR 优化」刚跑完),此处自动跳过,不重复建条目/不重复调 MiniMax;
      // 入参不同(换模型/改提示词)则照常预热。提交时 adapter 复用缓存/preprocess 单飞。后台 tab 不受
      // Chrome 节流影响(请求 await 由微任务驱动,轮询在 irEntry 模块独立 workerSleep 循环)。
      const projectIdForPrewarm = get().currentProjectId;
      if (projectIdForPrewarm) {
        prewarmH3IrItems(
          [{ episodeId, title: episode.title || '未命名片段' }],
          projectIdForPrewarm,
          '单片段',
          includeFirstFrameInIr ? { includeFirstFrameInIr: true } : undefined,
        );
      } else {
        console.warn(`[generateEpisodeVideo] projectId 缺失,跳过 IR 预热(提交时 adapter 仍会兜底 IR) episode=${episodeId}`);
      }

      const previewRequestData = get().getEpisodeVideoPreviewData(episodeId);

      const doGenerate = async (submitAttempt = 0) => {
        // 用户已取消：拦截瞬态重试的延迟重提交(正常一轮即消费;命中即说明标记跨轮残留——
        // 新一轮批量启动时应已被 clearCancelledGenerationFlags 清掉,这里再命中属异常,强日志)
        if (CANCELLED_GENERATIONS.has(episodeId)) {
          CANCELLED_GENERATIONS.delete(episodeId);
          console.warn(`[generateEpisodeVideo/doGenerate] ⛔取消标记命中,本轮提交被吞并直接返回(episode=${episodeId} attempt=${submitAttempt};若这是新一轮批量首个片段,说明残留标记未被启动清理,队列将空转到下一片段)`);
          return;
        }
        // 瞬态重试前的状态反查：第一次提交可能实际已到达 ComfyUI 并创建任务、
        // 只是响应在网关/代理层丢失——此时 episode 已被反查机制接管（videoTaskId/isGenerating）
        // 或轮询已启动，直接重试会产生孤儿远端任务（ComfyUI 里出现 2 个任务的根因）
        if (submitAttempt > 0) {
          const cur = get().episodes.find((e) => e.id === episodeId);
          if (cur?.videoTaskId || cur?.isGenerating) {
            console.log(`[generateEpisodeVideo/doGenerate] 重试反查：episode ${episodeId} 已被接管（videoTaskId=${cur.videoTaskId || '无'}, isGenerating=${cur.isGenerating}），跳过重试`);
            return;
          }
        }
        // 重入守卫：同一 episode 同时只允许一个生成流程，避免重复提交导致后端 llm_task 出现重复记录
        if (GENERATING_EPISODES.has(episodeId)) {
          console.log(`[generateEpisodeVideo/doGenerate] episode ${episodeId} 已有生成流程在进行，跳过重复执行`);
          return;
        }
        GENERATING_EPISODES.add(episodeId);

        const { addTask, completeTask, failTask, incrementPollCount, removeTask } = useTaskQueueStore.getState();

        // 查找是否已有该 episode 的视频任务（用于复用 backendId，避免重复创建 LLM 任务）
        const existingTasks = useTaskQueueStore.getState().tasks.filter(
          (t) => t.type === 'episode-video' && (t.metadata?.episodeId === episodeId || t.metadata?.subId === episodeId)
        );
        const latestExistingTask = existingTasks.sort((a, b) => b.createdAt - a.createdAt)[0];
        let taskId: string;
        let backendId: number | undefined;
        const taskStartTime = Date.now();
        if (latestExistingTask && ['pending', 'running', 'polling'].includes(latestExistingTask.status)) {
          taskId = latestExistingTask.id;
          backendId = latestExistingTask.metadata?.backendId as number | undefined;
          console.log(`[generateEpisodeVideo/doGenerate] 复用${latestExistingTask.status === 'pending' ? '排队中' : '中断'}任务 taskId=${taskId}, backendId=${backendId}`);
        } else {
          taskId = addTask({
            type: 'episode-video',
            name: `生成视频: ${episode.title || '片段'}`,
            status: 'running',
            modelVariant: episode.model,
            // subId 必传:落库 creator_llm_tasks.sub_id,后端 checkDuplicateVideoTask
            // 按它查 running 防同片段重复提交(缺失时 429 防重完全失效,重复 job 各自
            // 提交 ComfyUI 造成远端多任务——2026-10-20 实测根因)
            metadata: {
              episodeId,
              subId: episodeId,
              projectId: get().currentProjectId,
              // 任务创建时锁定分辨率快照,历史面板不得随页面后续设置变化
              // 取生效分辨率(与实际提交同一口径):片段没存该字段时,面板要显示真正出片的档位
              resolution: resolveEffectiveVideoResolution(
                episode.videoResolution,
                get().videoModels.find((m: any) => m.id === episode.model),
              ),
            },
          });
        }

        // 占位错串排查:提交前打印本片段视频字段——本片段此前应「无 url 或有本片段旧 url」,
        // 若此处出现其他片段的 url,说明在「上一片段完成 → 本片段提交」之间被外部写脏
        {
          const preEp = get().episodes.find((e) => e.id === episodeId);
          console.log(
            `[generateEpisodeVideo/doGenerate] 提交前快照 episode=${episodeId} title=${preEp?.title} 现有url=${preEp?.generatedVideoUrl ? preEp.generatedVideoUrl.split('/').pop() : '(无)'} generatedVideos=[${(preEp?.generatedVideos || []).map((v) => v.url.split('/').pop()).join(' | ') || '(空)'}]`,
          );
        }
        set((state) => ({
          episodes: state.episodes.map((e) => {
            if (e.id !== episodeId) return e;
            const existingHistory = e.generatedVideos || [];
            const currentUrl = e.generatedVideoUrl;
            const snapshot = createGeneratedVideoSnapshot(e, existingHistory.length + 1);
            const newHistory = currentUrl && !existingHistory.some((v) => v.url === currentUrl) && snapshot
              ? [snapshot, ...existingHistory]
              : existingHistory;
            // 占位错串排查:归档进历史的必须是「本片段自己」的 url——若 currentUrl 是别的片段的
            // 视频,此处会把它永久压进本片段历史,占位立即显示 2 个视频且衍生选料会拿错参考
            console.log(
              `[generateEpisodeVideo/doGenerate] 归档判断 episode=${e.id} title=${e.title} currentUrl=${currentUrl ? currentUrl.split('/').pop() : '(无,不归档)'} 归档后历史=${newHistory.length}条`,
            );
            return {
              ...e,
              isGenerating: true,
              generatedVideoUrl: '',
              generatedVideoAssetId: undefined,
              videoTaskId: undefined,
              videoGenerationProgress: VIDEO_PROGRESS_START,
              // 提交前置为 processing 并立即落库（见下方 saveToServer）：
              // 手机端等跨设备场景以服务端数据为准识别「在途生成」，
              // 防止 PC 正在生成（尤其开源版同步阻塞模式，期间拿不到 taskId）时手机端重复提交
              videoTaskStatus: 'processing' as const,
              videoTaskError: undefined,
              generatedVideos: newHistory,
            };
          }),
        }));

        // 「生成中」标记立即持久化（非阻塞）：与拿到 videoTaskId 后的落库同理，
        // 保证手机端打开项目时按钮呈「生成中」置灰，而非可点击的「生成视频」
        try {
          const currentState = get();
          saveToServer(currentState, currentState.currentEpisodeNumber ?? 1, { origin: 'auto' }).catch((e: any) => {
            console.warn('[generateEpisodeVideo] 生成中标记持久化失败（非阻塞）:', e?.message);
          });
        } catch (saveErr: any) {
          console.warn('[generateEpisodeVideo] 生成中标记持久化失败（非阻塞）:', saveErr?.message);
        }

        // 提交后立即启动模拟进度计时器，避免提交 API 期间（可能耗时数十秒）进度停留在 0%
        startVideoProgressTimer(episodeId);

        console.log(`[generateEpisodeVideo/doGenerate] START episodeId=${episodeId}, generationMode=${generationMode}, taskId=${taskId}`);

        let response: any;
        let jobId: string | undefined;

        try {
          // 构造提交计划(与 H3 批量预热共用同一构造,参数字节级一致)并执行真实提交
          const submitPlan = buildEpisodeVideoSubmitRequest(deps, episodeId);
          // 实际提交模型可能已因首尾帧/参考能力发生回退；命名快照必须取提交计划，
          // 不能取 episode.model，否则 Phase2 轮询会用另一个模型名保存同一产物。
          const videoTaskNaming = {
            episodeNumber: deps.episodeNumber,
            episodeIndex: deps.episodeIndex,
            modelId: submitPlan.prewarm.model || episode.model,
            resolution: resolveEffectiveVideoResolution(
              episode.videoResolution,
              get().videoModels.find(
                (m: any) => m.id === (submitPlan.prewarm.model || episode.model),
              ),
            ),
            referenceMode: submitPlan.mode === 'references',
          };
          set((state) => ({
            episodes: state.episodes.map((e) =>
              e.id === episodeId ? { ...e, videoTaskNaming } : e
            ),
          }));
          console.log(`[generateEpisodeVideo/doGenerate] 提交 ${submitPlan.mode} episode=${episodeId} 条目=${taskId.slice(0, 12)} promptLen=${submitPlan.prewarm.videoPrompt.length} model=${submitPlan.prewarm.model} naming=${videoTaskNaming.episodeNumber}/${videoTaskNaming.episodeIndex}/${videoTaskNaming.modelId}`);
          response = await submitPlan.invoke();
          console.log(`[generateEpisodeVideo/doGenerate] ${submitPlan.mode} 提交响应:`, response);

          // 停止竞态检查点:提交在途期间用户点了「停止批量/取消」(cancelEpisodeVideo 已置
          // CANCELLED_GENERATIONS 并把条目/片段清为取消态)——此刻返回的 jobId/videoTaskId
          // 属于应取消的任务,不得据此把条目翻回 polling 启动轮询(停止失效/任务复活的根因);
          // 改为尽力取消远端任务后按已取消终结
          if (CANCELLED_GENERATIONS.has(episodeId)) {
            CANCELLED_GENERATIONS.delete(episodeId);
            const cancelData = (response?.data || {}) as any;
            const cancelJobId = cancelData.jobId as string | undefined;
            const cancelVideoTaskId = cancelData.taskId as string | undefined;
            if (cancelVideoTaskId) {
              workflowApi.cancelVideoTaskApi(episodeId, cancelVideoTaskId, episode.model, get().currentProjectId).catch(() => {});
            } else if (cancelJobId) {
              workflowApi.cancelQueueJobApi(cancelJobId).catch(() => {});
            }
            useTaskQueueStore.getState().updateTask(taskId, { status: 'cancelled', error: '已手动取消' });
            stopVideoProgressTimer(episodeId);
            set((state) => ({
              episodes: state.episodes.map((e) =>
                e.id === episodeId
                  ? { ...e, isGenerating: false, videoGenerationProgress: 0, videoTaskId: undefined, videoTaskStatus: undefined, videoTaskError: '已手动取消' }
                  : e
              ),
            }));
            console.log(`[generateEpisodeVideo/doGenerate] ⛔停止竞态拦截: 提交在途期间已被取消,不启动轮询(episode=${episodeId} 远端jobId=${cancelJobId || '-'} 远端taskId=${cancelVideoTaskId || '-'} 条目=${taskId.slice(0, 12)})`);
            return;
          }

          const responseData = response.data as any;
          jobId = responseData?.jobId;
          // 后端失败响应中也可能保留 taskId（视频实际已提交，超时未返回）
          const fallbackTaskId = responseData?.taskId;

          if (!response.success || (!jobId && !fallbackTaskId && !responseData?.videoUrl)) {
            // 排查日志:后端把真实错误掩码成「系统繁忙」,完整响应只在此可见
            console.error(`[generateEpisodeVideo/doGenerate] 提交失败 episode=${episodeId} model=${episode.model}:`, JSON.stringify(response));
            const errMsg = response.message || '提交失败';
            const err: any = new Error(errMsg);
            err.taskId = fallbackTaskId;
            throw err;
          }

          if (responseData?.videoUrl) {
            // 直接返回视频 URL：建行到项目资产库，通过 assetId 关联
            const videoAssetIds = await createEpisodeVideoAssetRows(
              get().currentProjectId,
              get().currentEpisodeNumber ?? 1,
              [responseData.videoUrl],
              { episodeId, title: episode.title, generationMode: episode.videoGenerationMode, model: episode.model },
            );
            const newVideoAssetId = videoAssetIds.get(responseData.videoUrl);
            const existingVideos = episode.generatedVideos || [];
            const previousVideo = createGeneratedVideoSnapshot(episode, existingVideos.length + 1);
            const newVideoHistory = previousVideo
              ? [...existingVideos, previousVideo]
              : existingVideos;
            set((state) => ({
              episodes: state.episodes.map((e) =>
                e.id === episodeId
                  ? { ...e, isGenerating: false, generatedVideoUrl: responseData.videoUrl, generatedVideoAssetId: newVideoAssetId, videoGenerationProgress: 100, generatedVideos: newVideoHistory, videoTaskStatus: undefined, videoTaskError: undefined }
                  : e
              ),
            }));
            completeTask(taskId, { videoUrl: responseData.videoUrl }, Date.now() - taskStartTime);
            return;
          }

          // 异步任务：优先使用 taskId（第二阶段轮询）
          const videoTaskId = responseData?.taskId;
          if (videoTaskId) {
            set((state) => ({
              episodes: state.episodes.map((e) =>
                e.id === episodeId
                  ? { ...e, videoTaskId, isGenerating: true }
                  : e
              ),
            }));

            // 将任务标记为 polling，避免 finally 清理；并记录 videoTaskId 供恢复用
            useTaskQueueStore.getState().updateTask(taskId, {
              status: 'polling',
              metadata: { ...useTaskQueueStore.getState().tasks.find(t => t.id === taskId)?.metadata, videoTaskId },
            });
            syncEpisodeVideoRemoteIds(taskId, { videoTaskId });

            // 拿到 videoTaskId 后立即持久化到后端，确保页面刷新后可恢复轮询
            try {
              const currentState = get();
              const currentEpisodeNumber = get().currentEpisodeNumber ?? 1;
              saveToServer(currentState, currentEpisodeNumber, { origin: 'auto' }).catch((e: any) => {
                console.warn(`[generateEpisodeVideo] videoTaskId ${videoTaskId} 持久化失败（非阻塞）:`, e?.message);
              });
            } catch (saveErr: any) {
              console.warn(`[generateEpisodeVideo] videoTaskId ${videoTaskId} 持久化失败（非阻塞）:`, saveErr?.message);
            }

            get().pollVideoTaskStatus(episodeId, videoTaskId, taskId);
            return;
          }

          // Bull 队列：使用 jobId 进入第一阶段轮询
          if (jobId) {
            useTaskQueueStore.getState().updateTask(taskId, {
              status: 'polling',
              metadata: { ...useTaskQueueStore.getState().tasks.find(t => t.id === taskId)?.metadata, videoJobId: jobId },
            });
            syncEpisodeVideoRemoteIds(taskId, { videoJobId: jobId });
            get().resumeBullVideoPolling(taskId, jobId, episodeId);
          }
        } catch (error: any) {
          // 排查日志:打印错误全部可用字段(status/body/stack),网络层错误只有这里能看到原始形态
          console.error(`[generateEpisodeVideo] 视频生成失败 episode=${episodeId}:`, {
            message: error?.message,
            status: error?.status,
            body: error?.body ?? error?.response,
            taskId: error?.taskId,
            stack: error?.stack,
            raw: error,
          });
          const errMsg = error?.message || String(error);
          // 失败但保留了 taskId：说明后端服务端轮询超时但任务仍在生成
          // 转为继续客户端轮询，而非直接标记 failed
          const preservedTaskId = error?.taskId;
          if (preservedTaskId) {
            console.warn(`[generateEpisodeVideo] 后端提交返回失败但携带 taskId=${preservedTaskId}，转为客户端轮询`);
            // 将任务标记为 polling，避免 finally 清理
            useTaskQueueStore.getState().updateTask(taskId, {
              status: 'polling',
              metadata: { ...useTaskQueueStore.getState().tasks.find(t => t.id === taskId)?.metadata, videoTaskId: preservedTaskId },
            });
            syncEpisodeVideoRemoteIds(taskId, { videoTaskId: preservedTaskId });
            set((state) => ({
              episodes: state.episodes.map((e) =>
                e.id === episodeId
                  ? { ...e, videoTaskId: preservedTaskId, isGenerating: true, videoTaskStatus: 'processing' as const, videoTaskError: undefined }
                  : e
              ),
            }));
            get().pollVideoTaskStatus(episodeId, preservedTaskId, taskId);
            return;
          }
          // 429 防重拦截 → 接管在途任务而非失败:同片段已有任务在运行(典型:停止
          // 瞬间在途的提交成为后端孤儿 job,前端条目已被停止流程终结、无人轮询;
          // 新批量提交被防重正确拦截)。反查 job-by-episode 接管轮询——批量队列
          // 不熔断、条目显示「生成中」,产物照常回流(build 版排障 2026-10-20:
          // 此前表现为「失败/轮询0次」,用户感知为任务错乱+反复 429)
          if (error?.status === 429 || errMsg.includes('已有视频生成任务在运行')) {
            // 429 = 后端防重：该片段**已有在途任务**，本次提交并未真正落到后端。
            // ★ 2026-11-18 修正：旧实现在这里把在途旧 job **静默接管成本次「重新生成」**
            //   的任务——旧任务一完成，界面就显示「生成成功」（用的其实是上一轮的视频），
            //   同片段还会多出一条重复条目（用户观感：重新生成直接生成成功）。
            // 新口径：接管仍然必要（刷新后恢复等场景，后端已花钱的产物要有人收），
            //   但必须①明确告知用户「本次未发起新生成」、②条目标记来源，不得冒充新生成。
            try {
              const token = document.cookie.match(/(?:^| )member_token=([^;]+)/)?.[1];
              const resp = await fetch(
                buildUrl(`/api/creator/queue/job-by-episode/${episodeId}`),
                { headers: token ? { Authorization: `Bearer ${token}` } : {} },
              );
              if (resp.ok) {
                const json = await resp.json();
                const found = (json?.data?.data || json?.data) as
                  | { jobId?: string; state?: string }
                  | undefined;
                const foundJobId = found?.jobId;
                // 接管判定：除非该 job **已失败**，否则都接管。
                // 后端 job-by-episode 的优先级是 active>waiting>delayed>completed>failed，
                // 且不按任务名过滤 —— 可能返回一个已完成/已失败的**历史** job：
                // - state='completed'：结果里可能已带着产出的视频（taskId/videoUrl）→ 仍须接管，
                //   否则后端已花钱产出的视频没人收（接管后由 resumeBullVideoPolling 收集）。
                //   万一结果里两者都没有，链会走「完成兜底」分支把片段复位为失败（2026-11-07 修复），
                //   队列据此推进，不会再死等。
                // - state='failed'：没有任何可收集的产物 → 不接管，直接按失败处理（可读原因）。
                const foundState = found?.state;
                if (foundJobId && foundState !== 'failed') {
                  console.warn(`[generateEpisodeVideo] 429 拦截但存在可接管的 job jobId=${foundJobId} state=${foundState}，转为接管轮询(不判失败)`);
                  useTaskQueueStore.getState().updateTask(taskId, {
                    status: 'polling',
                    error: undefined,
                    metadata: {
                      ...useTaskQueueStore.getState().tasks.find((t) => t.id === taskId)?.metadata,
                      videoJobId: String(foundJobId),
                      // 来源标记：本次提交被 429 拒绝，条目代表的是「接回的既有任务」
                      // （抽屉据此展示「接回既有任务」，不再冒充本次「重新生成」）
                      adoptedExistingTask: true,
                    },
                  });
                  // 接管的是**别人遗留的在途 job**，本次提交并没有真正落到后端 ——
                  // 必须把 jobId 落进后端 llm_tasks.request_data，否则刷新/换设备后
                  // 后端行里没有任何可恢复 ID → 接管链断掉 → 片段永远停在「生成中」
                  // → 批量队列死等该片段（后端已花钱产出的视频没人收）。
                  syncEpisodeVideoRemoteIds(taskId, { videoJobId: String(foundJobId) });
                  set((state) => ({
                    episodes: state.episodes.map((e) =>
                      e.id === episodeId ? { ...e, isGenerating: true, videoTaskError: undefined } : e
                    ),
                  }));
                  get().resumeBullVideoPolling(taskId, String(foundJobId), episodeId);
                  message.warning(
                    `「${episode.title || '该片段'}」已有生成任务在运行，本次未发起新生成，已接回既有任务进度（如需重新生成请先取消该任务）`,
                  );
                  return;
                }
                // 反查到的是**已失败**的历史 job → 没有任何可收集的产物，也不该接管。
                // 明确按失败处理并给出可读原因（否则下游拿到的是「已有视频生成任务在运行」
                // 这句与实情不符的文案），批量队列据此判该条目失败并继续后续片段。
                if (foundJobId) {
                  const reason = `该片段存在一个已失败的历史任务（state=${foundState}），无可接管的生成结果，请重新生成`;
                  console.warn(`[generateEpisodeVideo] 429 拦截但反查到的 job 已结束,按失败处理: episode=${episodeId} jobId=${foundJobId} state=${foundState}`);
                  useTaskQueueStore.getState().failTask(taskId, reason, Date.now() - taskStartTime);
                  set((state) => ({
                    episodes: state.episodes.map((e) =>
                      e.id === episodeId
                        ? { ...e, isGenerating: false, videoGenerationProgress: 0, videoTaskStatus: 'failed' as const, videoTaskError: reason }
                        : e
                    ),
                  }));
                  return;
                }
              }
            } catch (probeErr: any) {
              console.warn(`[generateEpisodeVideo] 429 接管反查失败(按失败处理): ${probeErr?.message}`);
            }
          }
          // 瞬态传输错误：任务可能实际已提交成功、只是响应在网关/代理层丢失（典型场景：
          // 生成过程中刷新页面或后端重启，vite 代理在后端不可达窗口返回空 502）。
          // 延迟自动重试提交（有上限），而不是立即标失败；重试前把任务标记 polling，
          // 避免 finally 按 running 清理掉条目，重试时复用同一任务（抽屉条目不闪断）。
          // 代价：若首次请求实际已到达后端，重试会产生一个孤儿远端任务（无服务端索引可回收）。
          if (isTransientVideoSubmitError(errMsg)) {
            // 瞬态错误（网关/代理层丢响应）—— 2026-11-07 修正：
            // 旧实现在这里排一个 30s 后的自动重试，但**该重试是死代码**：doGenerate 的
            // 「重试反查」守卫判 `cur.isGenerating` 就跳过，而 isGenerating 恰恰是本函数
            // 在提交前自己置上的 → 重试 100% 被吞 → 片段永远停在「生成中」，
            // 批量队列的 waitEpisodeVideoDone 死等它 → 批次永远不再推进
            // （实测「只生成一个就停住」的一种触发形态）。
            // 现在直接判失败并给出可读原因：队列据此推进该条目、用户可在任务面板重试。
            // （自动重试已移除 —— 它从未真正执行过；真要重试需要「远端是否已建任务」的判据。）
            const reason = `提交遇瞬态错误（${errMsg}），请重试该片段`;
            console.warn(`[generateEpisodeVideo] 提交遇瞬态错误（${errMsg}），判失败并交由用户重试`);
            useTaskQueueStore.getState().failTask(taskId, reason, Date.now() - taskStartTime);
            set((state) => ({
              episodes: state.episodes.map((e) =>
                e.id === episodeId
                  ? { ...e, isGenerating: false, videoGenerationProgress: 0, videoTaskStatus: 'failed' as const, videoTaskError: reason }
                  : e
              ),
            }));
            return;
          }
          if (errMsg.includes('输入图片可能包含真实人物') || errMsg.includes('敏感内容')) {
            Modal.error({
              title: '生成失败',
              content: '输入图片可能包含真实人物或敏感内容，请更换参考图片后再试。',
            });
          } else {
            // 节流:429/瞬态失败循环时防 antd 通知风暴击穿 React(Maximum update depth 根因)
            throttledError(errMsg || '视频生成失败，请稍后重试');
          }
          failTask(taskId, errMsg, Date.now() - taskStartTime);
          set((state) => ({
            episodes: state.episodes.map((e) =>
              e.id === episodeId
                ? { ...e, isGenerating: false, videoGenerationProgress: 0, videoTaskStatus: 'failed' as const, videoTaskError: errMsg }
                : e
            ),
          }));
        } finally {
          const task = useTaskQueueStore.getState().tasks.find(t => t.id === taskId);
          // 只有仍在 running 的任务才需要清理；polling 任务会继续由 pollVideoTaskStatus / resumeBullVideoPolling 管理
          if (task && task.status === 'running') {
            removeTask(taskId);
          }
          // 释放重入锁（提交+启动轮询已完成），后续允许重新生成；
          // 轮询期间由 episode.isGenerating 防止用户重复点击
          GENERATING_EPISODES.delete(episodeId);
        }
      };

      if (shouldPreview() && previewRequestData) {
        triggerPreview(previewRequestData, doGenerate);
        return;
      }

      await doGenerate();
    },

    /**
     * 取消片段的视频生成（卡片「生成视频」旁的取消按钮，二次确认后调用）：
     * - 已提交（有 videoTaskId/轮询中）：停止轮询、取消任务条目、清除片段任务状态
     *   （远端任务无法召回，仍在后台运行，但不再等待其结果）
     * - 未提交（批量队列排队中）：从队列取消该条目，不提交 API
     */
    pollVideoTaskStatus: async (episodeId: string, taskId: string, taskQueueTaskId?: string) => {
      const maxAttempts = 1080; // 最多轮询1080次 (3小时)
      const interval = 10000; // 每10秒轮询一次
      const pollStartTime = Date.now();

      // 命名上下文**每轮重算**（2026-11-07 修复）：
      // 页面刷新后恢复轮询时，workflow 数据可能还没加载完 →
      // get().episodes 为空 → findIndex 返回 -1 → 若把这个值当命名参数发出去，
      // 后端会因「episodeIndex 必须 >= 0」直接抛错 → 状态查询失败 →
      // 正在生成的任务被前端判成失败（实测请求 episodeNumber=1&episodeIndex=-1）。
      // 每轮重算 → 数据加载完成后的下一轮自动用上正确的 index；
      // 加载完成前 index 仍为 -1 时，API 层会**同时省略** episodeNumber/episodeIndex，
      // 让后端退回旧随机命名（不再报错），任务继续正常轮询。
      const resolveNaming = () => {
        const episode = get().episodes.find((e) => e.id === episodeId);
        const { modelId, ...namingContext } = resolveVideoTaskNamingContext(episode, {
          episodeNumber: get().currentEpisodeNumber ?? 1,
          episodeIndex: get().episodes.findIndex((e) => e.id === episodeId),
        });
        return { modelId, namingContext };
      };

      // 恢复轮询场景（页面刷新后）也启动计时器；幂等，不会打断已在运行的计时器
      startVideoProgressTimer(episodeId);

      // 重入守卫：同一任务的轮询只启动一次
      const pollKey = `${episodeId}:${taskId}`;
      if (ACTIVE_VIDEO_POLLS.has(pollKey)) {
        console.log(`[pollVideoTaskStatus] ${pollKey} 已在轮询中，跳过重复启动`);
        return;
      }
      ACTIVE_VIDEO_POLLS.add(pollKey);
      // 登记活链（2026-11-07）：批量队列靠这张表判断「完成信号还会不会来」。
      // 本链（Phase2）不依赖任务条目存在，条目被删也照常轮询并写回视频。
      retainEpisodeChain(episodeId);

      try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        // 用户取消：静默退出（cancelEpisodeVideo 已清理片段状态与任务条目）
        if (CANCELLED_VIDEO_POLLS.has(pollKey)) {
          CANCELLED_VIDEO_POLLS.delete(pollKey);
          ACTIVE_VIDEO_POLLS.delete(pollKey);
          return;
        }
        // 每轮重算命名上下文（数据加载完成后自动纠正 index，见上方注释）
        const { modelId, namingContext } = resolveNaming();
        // 心跳（2026-11-08）：本链还活着 —— 批量队列据此判断「完成信号还会不会来」。
        // 登记泄漏时心跳会过期，队列便不会把一条死链当成活链永久等待。
        touchEpisodeChain(episodeId);
        console.log(`[pollVideoTaskStatus] 轮询任务状态: ${taskId}, 第${attempt}次, 模型: ${modelId || '默认'}`);
        if (taskQueueTaskId) {
          try { useTaskQueueStore.getState().incrementPollCount(taskQueueTaskId); } catch {}
        }

        try {
          const response = await Promise.race([
            workflowApi.queryVideoTaskStatusApi(
              episodeId,
              taskId,
              modelId,
              get().currentProjectId,
              namingContext,
            ),
            // 后端完成态要下载 ComfyUI 产物并转存 OSS,慢链路(大视频/弱网)可能超过
            // 15s——超时前端会再发一次查询,后端重复转存出新 OSS URL,同一任务两次
            // 写回把首个 URL 归档成「历史视频」,占位出现 2 个视频(衍生片段双视频根因之一)
            // 计时放 Web Worker:后台 tab 中主线程 setTimeout 被节流为 1 次/分钟,超时判定的
            // 60s 会被拖成 60s+(不提前误判,但依赖此超时的重试节奏失真);Worker timer 不受节流
            new Promise<never>((_, reject) =>
              workerSleep(60000).then(() => reject(new Error('查询任务状态超时'))),
            ),
          ]);

          if (!response.success) {
            // 后端把厂商真实失败（含 ComfyUI 执行失败）以 success:false + status:'failed' 透传，
            // 必须归为不可恢复立即终止轮询；仅无 status 的笼统服务端错误（'系统繁忙'/'查询任务状态失败'）才是可重试瞬态
            if (response.data?.status === 'failed' || response.data?.error) {
              const err: any = new Error(response.data.error?.message || response.message || '视频生成任务失败');
              err.unrecoverable = true; // 后端已确认终态,不受 catch 文案关键词误判（fixes-20261021-05）
              err.detail = (response.data as any)?.errorDetail; // 厂商原始 JSON,点击查看详情（fixes-20261021-06）
              throw err;
            }
            throw new Error(response.message || '查询任务状态失败');
          }

          if (response.data.status === 'failed' || response.data.error) {
            // 诊断：打印判定失败时的完整响应，定位是后端真失败还是数据残留/错串
            console.error('[pollVideoTaskStatus] 判定失败，完整响应:', JSON.stringify({
              episodeId, taskId, modelId,
              status: response.data.status,
              error: response.data.error,
              videoUrl: response.data.videoUrl,
              success: response.success,
              message: response.message,
            }));
            const err: any = new Error(response.data.error?.message || '视频生成任务失败');
            err.unrecoverable = true; // status=failed 是后端/厂商确认的终态,笼统文案(系统繁忙)会漏过 catch 关键词白名单（fixes-20261021-05）
            err.detail = (response.data as any)?.errorDetail; // 厂商原始 JSON,点击查看详情（fixes-20261021-06）
            throw err;
          }

          const completedStatuses = ['completed', 'success', 'succeeded', 'done'];
          const isCompleted = completedStatuses.includes(response.data.status || '');

          if (response.success && response.data.videoUrl && isCompleted) {
            const currentEpisode = get().episodes.find((e) => e.id === episodeId);
            // ★ 产物归属的**权威判据**（2026-11-18 修复"产物已生成但片段没更新"）：
            // 片段的 isGenerating / videoTaskId 是**运行期字段**——服务端不持久化
            // isGenerating（extractEpisodeData 归一为 false，除非有 pending videoTaskId），
            // 因此生成期间任何一次整集重载/跨标签页刷新都会让它们失真。
            // 旧实现用这两个字段判「过期」→ 失真时把**真实产物直接丢弃**：
            // ComfyUI 已生成成功、任务历史显示成功，但片段仍是旧视频（2026-11-18 实测：
            // 第9集片段82/83 连续丢两条已付费产物）。
            // 现在以**本链任务条目的存活**为权威：条目仍在途（polling）→ 本次结果就是
            // 该片段当前唯一在途生成的产物 → 必须写回。
            const entryAlive = !!(
              taskQueueTaskId &&
              useTaskQueueStore.getState().tasks.find((t) => t.id === taskQueueTaskId)?.status === 'polling'
            );
            // 占位错串排查:写回前打印 片段↔任务↔新旧URL 三元组——
            // 若 newUrl 不属于本片段的任务产物,可据此判定错串发生在轮询写回环节
            console.log(
              `[pollVideoTaskStatus] 完成写回 episode=${episodeId} taskId=${taskId} title=${currentEpisode?.title} oldUrl=${currentEpisode?.generatedVideoUrl || '(空)'} newUrl=${response.data.videoUrl} entryAlive=${entryAlive}`,
            );
            // 幂等保护:同一任务因前端查询超时等原因被多次写回时,后到的相同 URL 不得
            // 再归档进历史——否则占位会出现 2 个相同视频(衍生片段占位双视频根因之一)
            if (currentEpisode?.generatedVideoUrl === response.data.videoUrl) {
              console.log(`[pollVideoTaskStatus] 重复完成回调,URL 相同,跳过写回 episode=${episodeId} taskId=${taskId}`);
              if (taskQueueTaskId) {
                try { useTaskQueueStore.getState().completeTask(taskQueueTaskId, { videoUrl: response.data.videoUrl }, Date.now() - pollStartTime); } catch {}
              }
              ACTIVE_VIDEO_POLLS.delete(pollKey);
              return;
            }
            // 过期轮询保护：片段已被更新的任务接管（重新生成/重复提交产生了新 taskId）时，
            // 本次晚到的完成结果不得覆盖新任务的状态——否则「最新生成的视频被压进历史、
            // 占位显示旧视频」
            // ★ 例外：条目仍在途（entryAlive）时，片段上的 taskId 只是重载后的陈旧值，
            //   不是「被新任务接管」——此时不得丢弃（否则真实产物丢失）。
            if (currentEpisode?.videoTaskId && currentEpisode.videoTaskId !== taskId && !entryAlive) {
              console.warn(`[pollVideoTaskStatus] 过期轮询结果丢弃: episode=${episodeId} 当前 taskId=${currentEpisode.videoTaskId} 与完成轮询 taskId=${taskId} 不一致`);
              if (taskQueueTaskId) {
                try { useTaskQueueStore.getState().removeTask(taskQueueTaskId); } catch {}
              }
              ACTIVE_VIDEO_POLLS.delete(pollKey);
              return;
            }
            // 过期写回守卫：片段已不在生成状态（无 isGenerating 且无在途 taskId）时，
            // 任何晚到的完成结果都不得写回——否则导入「不载入视频」或手动取消后，
            // 旧标签页残留的轮询从 ComfyUI history 拿到该任务的历史完成态，
            // 会把旧视频写进同 id 的刚导入片段（实测：导入后片段2「莫名其妙」出现视频，
            // 服务端保存的数据无视频，唯一写入者即这条残留轮询）
            // ★ 例外同上：条目仍在途 → 是本次生成的产物，必须写回。
            if (currentEpisode && !currentEpisode.isGenerating && !currentEpisode.videoTaskId && !entryAlive) {
              console.warn(`[pollVideoTaskStatus] 过期完成结果丢弃: episode=${episodeId} 已不在生成状态 taskId=${taskId}`);
              if (taskQueueTaskId) {
                try { useTaskQueueStore.getState().removeTask(taskQueueTaskId); } catch {}
              }
              ACTIVE_VIDEO_POLLS.delete(pollKey);
              return;
            }
            if (currentEpisode) {
              // 主视频 + 附加视频全部建行到项目资产库，通过 assetId 关联
              const extraUrlsPoll: string[] = response.data.videoUrls?.slice(1) || [];
              const videoAssetIds = await createEpisodeVideoAssetRows(
                get().currentProjectId,
                get().currentEpisodeNumber ?? 1,
                [response.data.videoUrl, ...extraUrlsPoll],
                { episodeId, title: currentEpisode.title, generationMode: currentEpisode.videoGenerationMode, model: currentEpisode.model },
              );
              const existingVideos = currentEpisode.generatedVideos || [];
              const previousVideo = createGeneratedVideoSnapshot(currentEpisode, existingVideos.length + 1);
              let newVideoHistory = previousVideo
                ? [...existingVideos, previousVideo]
                : existingVideos;
              if (extraUrlsPoll.length > 0) {
                const extraVideos = extraUrlsPoll.map((url: string, idx: number) => {
                  const snapshot = createGeneratedVideoSnapshot(
                    {
                      ...currentEpisode,
                      generatedVideoUrl: url,
                      generatedVideoAssetId: videoAssetIds.get(url),
                    },
                    newVideoHistory.length + idx + 1,
                  );
                  if (!snapshot) throw new Error('附加视频快照缺少 URL');
                  return snapshot;
                });
                newVideoHistory = [...extraVideos, ...newVideoHistory];
              }

              set((state) => ({
                episodes: state.episodes.map((e) =>
                  e.id === episodeId
                    ? { ...e, isGenerating: false, generatedVideoUrl: response.data.videoUrl, generatedVideoAssetId: videoAssetIds.get(response.data.videoUrl), videoGenerationProgress: 100, generatedVideos: newVideoHistory, videoTaskStatus: undefined, videoTaskError: undefined }
                    : e
                ),
              }));
              message.success(`${currentEpisode.title} 视频生成完成`);
              // 占位错串排查:写回后打印该片段的视频字段最终值——generatedVideoUrl 与
              // generatedVideos 必须是本片段任务的产物;下一任务开始时占位出现 2 个视频,
              // 对比此处快照与「下一任务提交前快照」即可锁定变异时间点
              {
                const afterEp = get().episodes.find((e) => e.id === episodeId);
                console.log(
                  `[pollVideoTaskStatus] 写回后快照 episode=${episodeId} url=${afterEp?.generatedVideoUrl ? afterEp.generatedVideoUrl.split('/').pop() : '(无)'} generatedVideos=[${(afterEp?.generatedVideos || []).map((v) => v.url.split('/').pop()).join(' | ') || '(空)'}]`,
                );
              }
            } else {
              set((state) => ({
                episodes: state.episodes.map((e) =>
                  e.id === episodeId
                    ? { ...e, isGenerating: false, generatedVideoUrl: response.data.videoUrl, videoGenerationProgress: 100, videoTaskStatus: undefined, videoTaskError: undefined }
                    : e
                ),
              }));
            }
            if (taskQueueTaskId) {
              try { useTaskQueueStore.getState().completeTask(taskQueueTaskId, { videoUrl: response.data.videoUrl }, Date.now() - pollStartTime); } catch {}
            }
            ACTIVE_VIDEO_POLLS.delete(pollKey);
            return;
          }

          // 进度由独立的模拟计时器（startVideoProgressTimer）平滑更新，轮询循环无需再计算

          // 后台 tab 防节流:Worker timer 不受页面可见性影响,轮询间隔在后台仍为真实 interval
          await workerSleep(interval);
        } catch (error: any) {
          console.error(`[pollVideoTaskStatus] 轮询失败:`, error);
          const errMsg = error?.message || String(error);
          // unrecoverable 标记优先：后端 status:'failed' 分支抛出时打标，不再靠文案关键词猜
          // ——厂商失败原因被笼统化（如「系统繁忙」）时关键词白名单会漏判，把终态失败
          // 当瞬态无限重试（轮询假跑 2 小时的根因，fixes-20261021-05）。关键词白名单仅作
          // 无标记错误（如 60s 查询超时、网络中断）的兜底
          const isUnrecoverableError =
            error?.unrecoverable === true ||
            errMsg.includes('输入图片可能包含真实人物') ||
            errMsg.includes('敏感内容') ||
            errMsg.includes('任务失败') ||
            errMsg.includes('查询任务状态失败') ||
            errMsg.includes('任务不存在') ||
            errMsg.includes('不存在') ||
            errMsg.includes('已过期') ||
            errMsg.includes('无效') ||
            errMsg.includes('非法') ||
            errMsg.includes('未找到') ||
            errMsg.includes('aborted') ||
            errMsg.includes('abort') ||
            errMsg.includes('timeout') ||
            errMsg.includes('timed out');

          if (isUnrecoverableError) {
            if (taskQueueTaskId) {
              try { useTaskQueueStore.getState().failTask(taskQueueTaskId, errMsg, Date.now() - pollStartTime); } catch {}
              // 厂商原始返回全量 JSON 写回任务条目 metadata，错误区只显示短状态，
              // 「查看详情」弹窗读 metadata.errorDetail（fixes-20261021-06）
              if (error?.detail) {
                const cur = useTaskQueueStore.getState().tasks.find((t) => t.id === taskQueueTaskId);
                try {
                  useTaskQueueStore.getState().updateTask(taskQueueTaskId, {
                    metadata: { ...cur?.metadata, errorDetail: String(error.detail) },
                  });
                } catch {}
              }
            }
            set((state) => ({
              episodes: state.episodes.map((e) =>
                e.id === episodeId
                  ? { ...e, isGenerating: false, videoGenerationProgress: 0, videoTaskStatus: 'failed' as const, videoTaskError: errMsg }
                  : e
              ),
            }));
            ACTIVE_VIDEO_POLLS.delete(pollKey);
            throw error;
          }
          // 后台 tab 防节流:Worker timer 不受页面可见性影响,轮询间隔在后台仍为真实 interval
          await workerSleep(interval);
        }
      }

      console.error('[pollVideoTaskStatus] 轮询超时');
      if (taskQueueTaskId) {
        try { useTaskQueueStore.getState().failTask(taskQueueTaskId, '视频生成超时', Date.now() - pollStartTime); } catch {}
      }
      set((state) => ({
        episodes: state.episodes.map((e) =>
          e.id === episodeId
            ? {
                ...e,
                isGenerating: false,
                videoGenerationProgress: 0,
                videoTaskStatus: 'timeout' as const,
                videoTaskError: '视频生成超时，请点击继续生成',
              }
            : e
        ),
      }));
      ACTIVE_VIDEO_POLLS.delete(pollKey);
      } finally {
        // 活链登记的释放（2026-11-07）：无论正常完成/失败/取消/抛错，都必须释放，
        // 否则批量队列会一直认为「还有链在跑」→ 永不判失联 → 卡死。
        releaseEpisodeChain(episodeId);
      }
    },

    /**
     * 按既有 videoTaskId 恢复轮询（fixes-20261020-13，任务历史「重试」优先路径）：
     * 轮询超时/前端失败的条目，远端任务往往仍在跑或已完成——续轮询直接取结果，
     * 不重新提交（重新提交 = 新一次计费）。远端真死时 queryTaskStatus 会秒级返回
     * 「不存在/已过期」类终态错误，条目再次失败并展示真实原因，不会挂起。
     * 返回 false = 恢复被拒（片段缺失/已有视频/正在生成中），调用方不得回退重新提交。
     */
    resumeVideoTaskByTaskId: async (episodeId, videoTaskId, taskQueueTaskId) => {
      const ep = get().episodes.find((e) => e.id === episodeId);
      if (!ep || ep.deleted) {
        message.warning('片段不存在（可能已删除），无法恢复');
        return false;
      }
      if (ep.generatedVideoUrl) {
        message.info('该片段已有视频，无需恢复');
        return false;
      }
      if (ep.isGenerating) {
        message.info('该片段正在生成中，请稍候');
        return false;
      }
      // 条目翻回 polling 并清错误（metadata 保留 videoTaskId，与 checkPendingVideoTasks
      // 恢复分支的 updateTask 形态一致）；随后片段置生成中并启动 Phase2 轮询
      useTaskQueueStore.getState().updateTask(taskQueueTaskId, {
        status: 'polling',
        error: undefined,
      });
      set((state) => ({
        episodes: state.episodes.map((e) =>
          e.id === episodeId
            ? { ...e, isGenerating: true, videoTaskId, videoTaskStatus: undefined, videoTaskError: undefined }
            : e
        ),
      }));
      console.log(`[resumeVideoTaskByTaskId] 按既有 taskId 恢复轮询 episode=${episodeId} taskId=${videoTaskId} 条目=${taskQueueTaskId.slice(0, 12)}`);
      get().pollVideoTaskStatus(episodeId, videoTaskId, taskQueueTaskId);
      return true;
    },

    checkPendingVideoTasks: () => {
      const { episodes } = get();
      const taskQueueState = useTaskQueueStore.getState();

      const staleGeneratingEpisodes = episodes.filter((e) => {
        if (!e.isGenerating) return false;
        if (e.videoTaskId) return false;
        // 批量队列自有片段豁免（2026-11-07）：队列在提交前已建好条目，
        // 若此刻条目尚在「pending」窗口（队列刚建条目、尚未转 running），
        // 本判定会把片段 isGenerating 复位为 false → 队列的 waitEpisodeVideoDone
        // 立刻读到「非生成中且无 URL」→ 误判失败并跳过该片段的真实结果。
        if (isEpisodeOwnedByRunningQueue(e.id)) return false;
        const hasActiveTask = taskQueueState.tasks.some(
          (t) =>
            t.type === 'episode-video' &&
            (t.metadata?.episodeId === e.id || t.metadata?.subId === e.id) &&
            (t.status === 'running' || t.status === 'polling'),
        );
        return !hasActiveTask;
      });

      if (staleGeneratingEpisodes.length > 0) {
        console.log(`[checkPendingVideoTasks] 修复 ${staleGeneratingEpisodes.length} 个状态不一致的 episode（isGenerating=true 但无活跃任务且无 videoTaskId）`);
        set((state) => ({
          episodes: state.episodes.map((e) =>
            staleGeneratingEpisodes.some((se) => se.id === e.id)
              ? { ...e, isGenerating: false, videoGenerationProgress: 0 }
              : e
          ),
        }));
      }

      const pendingEpisodes = get().episodes.filter(
        (e) => e.videoTaskId && !e.generatedVideoUrl
      );

      // 中断/超时任务恢复（与 pendingEpisodes 是否存在无关，始终执行）：
      // 之前仅在「无 Phase2 待恢复片段」时才走这里，导致有 pending 片段时
      // 「页面刷新中断/轮询超时」的任务永远不会被重新查询——其远端实际已生成
      const recoverInterruptedTasks = () => {
        // 「页面刷新中断」与「Bull 轮询超时」的失败任务都尝试恢复：
        // 超时只代表前端停止轮询，后端 Bull job 可能已完成并产出 taskId
        // 「任务中断且无法恢复」是此前缺少 jobId 被标记的，本轮起可通过 episodeId 反查后端任务恢复
        const interruptedVideoTasks = taskQueueState.tasks.filter(
          (t) => t.type === 'episode-video' && (
            (t.status === 'failed' &&
              (t.error === '页面刷新，任务中断' || t.error === 'Bull 任务轮询超时' || t.error === '任务中断且无法恢复（缺少 jobId/videoTaskId）')) ||
            (t.status === 'cancelled' && t.metadata?.refreshInterrupted === true)
          )
        );

        const pollingWithVideoTaskId = taskQueueState.tasks.filter(
          (t) => t.type === 'episode-video' && t.status === 'polling' && t.metadata?.videoTaskId
        );

        const pollingWithOnlyJobId = taskQueueState.tasks.filter(
          (t) => t.type === 'episode-video' && t.status === 'polling'
            && t.metadata?.videoJobId && !t.metadata?.videoTaskId
        );

        // 提交响应丢失的 stuck 任务：polling 但既无 videoTaskId 也无 videoJobId——
        // 生成中刷新页面/后端重启窗口 vite 代理空 502，自动重试随旧页面销毁而未执行。
        // 仅处理创建超过 5 分钟的，避免误伤正常提交窗口（秒级）内的任务
        const STUCK_NO_ID_AGE_MS = 5 * 60 * 1000;
        const stuckNoIdPolling = taskQueueState.tasks.filter(
          (t) => t.type === 'episode-video' && t.status === 'polling'
            && !t.metadata?.videoTaskId && !t.metadata?.videoJobId
            && Date.now() - t.createdAt > STUCK_NO_ID_AGE_MS
        );

        if (interruptedVideoTasks.length === 0 && pollingWithVideoTaskId.length === 0 && pollingWithOnlyJobId.length === 0 && stuckNoIdPolling.length === 0) {
          console.log('[checkPendingVideoTasks] 没有未完成的中断任务');
          return;
        }

        // 关键修复：polling 状态任务与 failed 任务不再互斥早退——
        // 此前只要存在任一 failed 任务，已被任务队列层恢复为 polling 的任务就永远无人接管，
        // 任务抽屉里一直停在「生成中」却没有任何轮询在跑（页面刷新后任务不查询结果的根因）
        if (pollingWithOnlyJobId.length > 0) {
          console.log(`[checkPendingVideoTasks] 发现 ${pollingWithOnlyJobId.length} 个 polling 任务（Bull 队列阶段），启动 Bull 轮询`);
          for (const task of pollingWithOnlyJobId) {
            const jobId = task.metadata?.videoJobId as string;
            const episodeId = task.metadata?.episodeId as string;
            if (!jobId) continue;
            // 恢复 episode 生成状态：Phase 1 阶段 episode 无 videoTaskId，
            // cleanEpisodesAndGetRecovery 会把 isGenerating 重置为 false，
            // 此处需重新置 true，避免右侧视频占位/按钮 loading 在刷新后消失
            //（对齐 phase1Tasks 分支处理）
            set((state) => ({
              episodes: state.episodes.map((e) =>
                e.id === episodeId
                  ? { ...e, isGenerating: true }
                  : e
              ),
            }));
            console.log(`[checkPendingVideoTasks] 启动 resumeBullVideoPolling: taskId=${task.id}, jobId=${jobId}`);
            get().resumeBullVideoPolling(task.id, jobId, episodeId);
          }
        }

        if (pollingWithVideoTaskId.length > 0) {
          console.log(`[checkPendingVideoTasks] 发现 ${pollingWithVideoTaskId.length} 个已恢复 polling 的任务，同步 episode 并进入 Phase 2`);
          for (const task of pollingWithVideoTaskId) {
            const videoTaskId = task.metadata?.videoTaskId as string;
            const episodeId = task.metadata?.episodeId as string;
            if (!videoTaskId || !episodeId) continue;

            // 导入重置/无主观测：同 id 片段没有任何在途生成迹象时，条目必是失效的旧会话
            // 残留（多标签页可把已清除的条目重新写回 localStorage，刷新后被恢复出来）——
            // 直接恢复会置 isGenerating=true 绕过过期写回守卫，从 ComfyUI history 把
            // 旧视频写回刚导入的片段（实测：导入「不载入视频」刷新后片段视频复活）
            // fixes-20261020-12 豁免：片段属于「运行中」的批量队列时条目是合法在途任务——
            // 队列场景的运行时字段（isGenerating/videoTaskId/videoTaskStatus）本就不持久化，
            // 刷新后 episode 必然无在途迹象，不豁免会把待接管的续跑条目误杀（点击继续无反应根因）。
            // 导入复活保护不受影响：useWorkflowImport 导入即 stopBatchVideoQueue 并删除
            // shotlib:batch-video-queue: 前缀的全部持久化队列，此场景豁免两路判定均不成立。
            const ep = get().episodes.find((e) => e.id === episodeId);
            // 统一口径（2026-11-07）：内存队列 + 持久化队列双视角
            //（刷新后到弹窗确认前内存队列尚未恢复，persist(q) 在 onOk 才执行）
            const inRunningQueue = isEpisodeOwnedByRunningQueue(episodeId);
            if (ep && !inRunningQueue && !ep.isGenerating && !ep.videoTaskId && ep.videoTaskStatus !== 'processing') {
              console.warn(`[checkPendingVideoTasks] 丢弃无主的 polling 条目: episode=${episodeId} 片段无在途生成迹象 taskId=${videoTaskId}`);
              taskQueueState.updateTask(task.id, {
                status: 'failed',
                error: '任务已过期（后端无对应任务记录），请重新生成',
              });
              continue;
            }

            // 批量队列自有片段的活链保护（2026-11-07）：
            // 队列的活链持有片段当前的 videoTaskId；若此处用条目 metadata 里的
            // 旧 taskId 覆盖它，活链完成时会命中 pollVideoTaskStatus 的
            // 「过期轮询结果丢弃」→ 视频不写回 + 片段永远 isGenerating=true
            // → 批量队列死等该片段 → 「只生成一个就停住」。
            if (inRunningQueue && ep?.videoTaskId && ep.videoTaskId !== videoTaskId) {
              console.log(
                `[checkPendingVideoTasks] 片段 ${episodeId} 属于运行中的批量队列且已有活链 videoTaskId=${ep.videoTaskId}，跳过恢复链覆盖(条目旧值=${videoTaskId})`,
              );
              continue;
            }

            set((state) => ({
              episodes: state.episodes.map((e) =>
                e.id === episodeId
                  ? { ...e, videoTaskId, isGenerating: true }
                  : e
              ),
            }));
            console.log(`[checkPendingVideoTasks] 同步 episode=${episodeId} videoTaskId=${videoTaskId}，进入 Phase 2`);
            get().pollVideoTaskStatus(episodeId, videoTaskId, task.id);
          }
        }

        const phase2Tasks = interruptedVideoTasks.filter(t => t.metadata?.videoTaskId);
        const phase1Tasks = interruptedVideoTasks.filter(t => !t.metadata?.videoTaskId && t.metadata?.videoJobId);
        const noIdTasks = interruptedVideoTasks.filter(t => !t.metadata?.videoTaskId && !t.metadata?.videoJobId);

        if (phase2Tasks.length > 0) {
          const { episodes: currentEpisodes } = get();
          let recovered = false;
          for (const task of phase2Tasks) {
            const videoTaskId = task.metadata?.videoTaskId as string;
            const taskEpisodeId = task.metadata?.episodeId as string;
            if (!videoTaskId) continue;

            const matchedEpisode = taskEpisodeId
              ? currentEpisodes.find(e => e.id === taskEpisodeId)
              : currentEpisodes.find(e => task.name.includes(e.title));

            // 同守卫：片段无任何在途生成迹象时，条目的 videoTaskId 属于失效旧会话
            // （导入重置 + 多标签页写回残留条目场景），恢复会把旧视频从 ComfyUI
            // history 写回刚导入的片段——标记过期而非恢复
            if (matchedEpisode && !matchedEpisode.isGenerating && !matchedEpisode.videoTaskId && matchedEpisode.videoTaskStatus !== 'processing') {
              console.warn(`[checkPendingVideoTasks] Phase2 丢弃无主条目: episode=${matchedEpisode.id} 片段无在途生成迹象 taskId=${videoTaskId}`);
              taskQueueState.updateTask(task.id, {
                status: 'failed',
                error: '任务已过期（后端无对应任务记录），请重新生成',
              });
              continue;
            }

            if (matchedEpisode && videoTaskId) {
              // 批量队列自有片段的活链保护（2026-11-07）：同 pollingWithVideoTaskId 分支——
              // 队列活链持有的 videoTaskId 不能被恢复链的旧值覆盖，否则活链完成时
              // 命中「过期轮询结果丢弃」→ 视频丢失 + 队列死等该片段。
              if (
                isEpisodeOwnedByRunningQueue(matchedEpisode.id) &&
                matchedEpisode.videoTaskId &&
                matchedEpisode.videoTaskId !== videoTaskId
              ) {
                console.log(
                  `[checkPendingVideoTasks] Phase2 跳过：片段 ${matchedEpisode.id} 属于运行中的批量队列且已有活链 videoTaskId=${matchedEpisode.videoTaskId}（条目旧值=${videoTaskId}）`,
                );
                continue;
              }
              taskQueueState.updateTask(task.id, {
                status: 'polling',
                error: undefined,
                metadata: { ...task.metadata, episodeId: matchedEpisode.id, videoTaskId },
              });
              set((state) => ({
                episodes: state.episodes.map((e) =>
                  e.id === matchedEpisode!.id
                    ? { ...e, videoTaskId, isGenerating: true }
                    : e
                ),
              }));
              console.log(`[checkPendingVideoTasks] Phase2 恢复: episode=${matchedEpisode.title} videoTaskId=${videoTaskId}`);
              get().pollVideoTaskStatus(matchedEpisode.id, videoTaskId, task.id);
              recovered = true;
            }
          }

          if (!recovered && currentEpisodes.length === 0) {
            console.log(`[checkPendingVideoTasks] 有 ${phase2Tasks.length} 个 Phase2 中断任务但 episodes 未加载，1s 后重试`);
            setTimeout(() => get().checkPendingVideoTasks(), 1000);
          }
        }

        if (phase1Tasks.length > 0) {
          console.log(`[checkPendingVideoTasks] 发现 ${phase1Tasks.length} 个 Phase1 中断任务（Bull 队列阶段），开始恢复`);
          for (const task of phase1Tasks) {
            const jobId = task.metadata?.videoJobId as string;
            const episodeId = task.metadata?.episodeId as string;
            if (!jobId) continue;

            taskQueueState.updateTask(task.id, {
              status: 'polling',
              error: undefined,
            });

            set((state) => ({
              episodes: state.episodes.map((e) =>
                e.id === episodeId
                  ? { ...e, isGenerating: true }
                  : e
              ),
            }));

            get().resumeBullVideoPolling(task.id, jobId, episodeId);
          }
        }

        // 中断任务缺少 jobId/videoJobId（提交响应返回前页面刷新，jobId 未写入本地），
        // 先通过 episodeId 反查后端 Bull 任务——job 实际存在（甚至可能已完成），找回 jobId 即可恢复；
        // stuckNoIdPolling 任务（提交响应丢失）走同一反查通道
        const noIdTasksAll = [...noIdTasks, ...stuckNoIdPolling];
        if (noIdTasksAll.length > 0) {
          console.log(`[checkPendingVideoTasks] ${noIdTasksAll.length} 个中断任务缺少 jobId/videoTaskId，尝试按 episodeId 反查后端任务`);
        }
        for (const task of noIdTasksAll) {
          if (NO_ID_RECOVERY_PROBES.has(task.id)) continue;
          const recoveryMetadata = task.metadata;
          const clearRefreshInterrupted = () => {
            // 终态才清除标记：反查窗口内再次刷新仍可接管；同时读取最新metadata，避免擦掉他处写入的任务ID。
            const fresh = useTaskQueueStore.getState().tasks.find((t) => t.id === task.id);
            if (fresh?.metadata?.refreshInterrupted) {
              taskQueueState.updateTask(task.id, {
                metadata: { ...fresh.metadata, refreshInterrupted: false },
              });
            }
          };
          const taskEpisodeId = (recoveryMetadata?.episodeId as string | undefined)
            || (recoveryMetadata?.subId as string | undefined);
          if (!taskEpisodeId) {
            clearRefreshInterrupted();
            continue;
          }
          NO_ID_RECOVERY_PROBES.add(task.id);

          void (async () => {
            const markUnrecoverable = () => {
              clearRefreshInterrupted();
              // 该 episode 可能已被其他恢复路径接管（pendingEpisodes 分支用服务端持久化的
              // videoTaskId 恢复了轮询）——此时不得覆盖，否则会把正在恢复的生成状态打回失败
              const currentEp = get().episodes.find((e) => e.id === taskEpisodeId);
              if (currentEp?.videoTaskId) {
                console.log(`[checkPendingVideoTasks] 反查未命中但 episode=${taskEpisodeId} 已被服务端 videoTaskId 接管，跳过 markUnrecoverable`);
                return;
              }
              // 改写 error，使其不再匹配 interruptedVideoTasks 的过滤条件（避免下次刷新重复进入），
              // 但保留可反查的语义文案；同时复位 episode 生成状态
              taskQueueState.updateTask(task.id, {
                status: 'failed',
                error: '任务已过期（后端无对应任务记录），请重新生成',
              });
              set((state) => ({
                episodes: state.episodes.map((e) =>
                  e.id === taskEpisodeId
                    ? {
                        ...e,
                        isGenerating: false,
                        videoGenerationProgress: 0,
                        videoTaskStatus: 'failed' as const,
                        videoTaskError: '视频生成中断（服务器重启或提交失败），请重新生成',
                      }
                    : e
                ),
              }));
            };

            /** 单轮探测：episode 服务端 videoTaskId 或 Bull job-by-episode，命中即恢复并返回 true */
            const probeOnce = async (): Promise<boolean> => {
              // 反查前置：提交成功后 videoTaskId 随分集数据持久化到服务端——刷新落在
              // 「提交返回后、本地 metadata 写入前」的窗口时，本地任务无 id 但服务端 episode 有，
              // 直接用服务端 videoTaskId 恢复 Phase 2 轮询（优先于 Bull job 反查）
              const matchedEp = get().episodes.find((e) => e.id === taskEpisodeId);
              if (matchedEp?.videoTaskId && !matchedEp.generatedVideoUrl) {
                console.log(`[checkPendingVideoTasks] 反查前置命中: episode=${taskEpisodeId} 服务端存有 videoTaskId=${matchedEp.videoTaskId}，恢复 Phase 2 轮询`);
                taskQueueState.updateTask(task.id, {
                  status: 'polling',
                  error: undefined,
                  metadata: { ...recoveryMetadata, refreshInterrupted: false, episodeId: taskEpisodeId, videoTaskId: matchedEp.videoTaskId },
                });
                set((state) => ({
                  episodes: state.episodes.map((e) =>
                    e.id === taskEpisodeId ? { ...e, isGenerating: true } : e
                  ),
                }));
                get().pollVideoTaskStatus(taskEpisodeId, matchedEp.videoTaskId, task.id);
                return true;
              }

              const token = document.cookie.match(/(?:^| )member_token=([^;]+)/)?.[1];
              const resp = await fetch(
                buildUrl(`/api/creator/queue/job-by-episode/${taskEpisodeId}`),
                { headers: token ? { Authorization: `Bearer ${token}` } : {} },
              );
              if (resp.ok) {
                const json = await resp.json();
                const data = json?.data?.data || json?.data;
                const foundJobId = data?.jobId;
                if (foundJobId) {
                  console.log(`[checkPendingVideoTasks] 反查命中: episode=${taskEpisodeId} → jobId=${foundJobId}，恢复 Bull 轮询`);
                  taskQueueState.updateTask(task.id, {
                    status: 'polling',
                    error: undefined,
                    metadata: { ...recoveryMetadata, refreshInterrupted: false, videoJobId: String(foundJobId) },
                  });
                  set((state) => ({
                    episodes: state.episodes.map((e) =>
                      e.id === taskEpisodeId ? { ...e, isGenerating: true } : e
                    ),
                  }));
                  get().resumeBullVideoPolling(task.id, String(foundJobId), taskEpisodeId);
                  return true;
                }
              }
              return false;
            };

            try {
              // 刷新发生在「提交返回前」的窗口时，后端提交请求仍在继续（Bull job / videoTaskId
              // 会晚几秒才落库），单次即时反查必然落空——指数退避多轮探测（约 70s），
              // 全部落空才判不可恢复
              const PROBE_DELAYS_MS = [0, 8000, 20000, 40000, 70000];
              for (let i = 0; i < PROBE_DELAYS_MS.length; i++) {
                if (i > 0) {
                  await new Promise((r) => setTimeout(r, PROBE_DELAYS_MS[i] - PROBE_DELAYS_MS[i - 1]));
                }
                // 任务已被其他恢复路径接管（pendingEpisodes 分支/用户重新生成）则停止探测
                const fresh = useTaskQueueStore.getState().tasks.find((t) => t.id === task.id);
                if (!fresh || fresh.status === 'polling' || fresh.status === 'completed') {
                  clearRefreshInterrupted();
                  return;
                }
                if (await probeOnce()) return;
              }
            } catch {
              // 探测过程出错按不可恢复处理
            }
            markUnrecoverable();
          })().finally(() => {
            NO_ID_RECOVERY_PROBES.delete(task.id);
          });
        }
      };

      // 先恢复中断/超时任务（重新查询真实结果），再恢复 Phase2 待轮询片段
      recoverInterruptedTasks();

      if (pendingEpisodes.length === 0) return;

      console.log(`[checkPendingVideoTasks] 发现 ${pendingEpisodes.length} 个未完成的视频任务，开始恢复轮询`);

      const failedVideoTasks = taskQueueState.tasks.filter(
        (t) => t.type === 'episode-video' && t.status === 'failed' && t.error === '页面刷新，任务中断'
      );

      const episodeIdToTaskId = new Map<string, string>();
      for (const ft of failedVideoTasks) {
        const metaEpisodeId = ft.metadata?.episodeId as string | undefined;
        if (metaEpisodeId) {
          episodeIdToTaskId.set(metaEpisodeId, ft.id);
        }
      }
      for (const ft of failedVideoTasks) {
        if (ft.metadata?.episodeId) continue;
        for (const ep of pendingEpisodes) {
          if (ft.name.includes(ep.title)) {
            episodeIdToTaskId.set(ep.id, ft.id);
            break;
          }
        }
      }

      console.log(`[checkPendingVideoTasks] 找到 ${failedVideoTasks.length} 个被中断的任务队列条目，匹配到 ${episodeIdToTaskId.size} 个`);

      for (const episode of pendingEpisodes) {
        if (episode.videoTaskId) {
          // 孤儿 taskId 判定：非 processing 状态且任务抽屉无活跃条目认领——
          // 这是上一会话幽灵写回后 autosave 进 localStorage 缓存的旧标记，
          // 一旦恢复就会从 ComfyUI history 把旧视频写回刚导入/重置的片段（实测根因）。
          // 正规路径要么带 processing（提交即落库），要么任务抽屉有对应活跃条目。
          const tqHasRef = useTaskQueueStore.getState().tasks.some(
            (t) =>
              t.type === 'episode-video' &&
              (t.metadata?.episodeId === episode.id || t.metadata?.subId === episode.id) &&
              (t.status === 'pending' || t.status === 'running' || t.status === 'polling'),
          );
          if (episode.videoTaskStatus !== 'processing' && !tqHasRef) {
            // 批量队列自有片段豁免（2026-11-07）：videoTaskStatus 是运行期字段、不持久化，
            // episodes 被服务端数据整体替换后它会变 undefined。此时若队列条目恰好不在
            // 任务抽屉（清历史/条目被删），本分支会把仍在后端生成的片段的
            // videoTaskId + isGenerating 一起抹掉 → 队列立刻读到「非生成中且无 URL」
            // → 误判该片段失败（后端已花钱产出的视频没人收）。
            if (isEpisodeOwnedByRunningQueue(episode.id)) {
              console.log(
                `[checkPendingVideoTasks] 片段 ${episode.id} 属于运行中的批量队列，跳过孤儿 videoTaskId 清理`,
              );
              continue;
            }
            console.warn(`[checkPendingVideoTasks] 清除孤儿 videoTaskId: episode=${episode.id} title=${episode.title} taskId=${episode.videoTaskId}（非 processing 且无任务条目认领，判定为缓存残留）`);
            set((state) => ({
              episodes: state.episodes.map((e) =>
                e.id === episode.id
                  ? { ...e, videoTaskId: undefined, isGenerating: false, videoTaskStatus: undefined, videoTaskError: undefined, videoGenerationProgress: 0 }
                  : e
              ),
            }));
            continue;
          }

          const recoveredTaskId = episodeIdToTaskId.get(episode.id);

          if (recoveredTaskId) {
            taskQueueState.updateTask(recoveredTaskId, {
              status: 'polling',
              error: undefined,
              metadata: {
                ...taskQueueState.tasks.find(t => t.id === recoveredTaskId)?.metadata,
                episodeId: episode.id,
                videoTaskId: episode.videoTaskId,
              },
            });
            console.log(`[checkPendingVideoTasks] 恢复任务队列条目: ${recoveredTaskId} → episode: ${episode.title}`);
          }

          set((state) => ({
            episodes: state.episodes.map((e) =>
              e.id === episode.id
                ? { ...e, isGenerating: true }
                : e
            ),
          }));

          get().pollVideoTaskStatus(episode.id, episode.videoTaskId, recoveredTaskId || undefined);
        }
      }
    },

    resumeBullVideoPolling: async (taskQueueTaskId: string, jobId: string, episodeId: string) => {
      // 重入守卫：同一 Bull job 只允许一条活链在轮询（恢复链路多入口可能重复触发）。
      // 2026-11-07：旧实现是 Set，只知「有人在轮询」不知「是谁」——
      // 若旧链条目的任务条目已被删（用户点任务面板「清空历史」），旧链其实已死，
      // 但 Set 仍让本次直接 return → 新条目永远停在「生成中」、无人轮询，
      // 完成信号永远不会来（批量队列死等该片段 → 「只生成一个就停住」）。
      // 现在记录「条目次 + 世代号 + 心跳」：
      // - 旧链的心跳还新鲜（近 BULL_POLL_HEARTBEAT_STALE_MS 内有拍）→ 旧链确实在跑 → 跳过；
      // - 否则（旧链已死：条目被删/被改状态，或链因异常静默死亡）→ 本次接管，
      //   并递增世代号让**旧链自己退出**（否则新旧两条链同时对同一片段写回，
      //   后到的会把先到的视频归档进历史 → 占位出现 2 个视频）。
      // ⚠ 判据用**心跳**而不是「条目是否 polling」：链因未捕获异常静默死亡后，
      //   条目仍停在 'polling'，用条目当判据会让这个 job 永远无法再被接管轮询。
      const prev = ACTIVE_BULL_POLLS.get(jobId);
      if (prev) {
        const beatAge = Date.now() - (prev.lastTickAt || 0);
        const prevTask = useTaskQueueStore.getState().tasks.find((t) => t.id === prev.entryId);
        if (beatAge < BULL_POLL_HEARTBEAT_STALE_MS && prevTask && prevTask.status === 'polling') {
          console.log(
            `[resumeBullVideoPolling] jobId=${jobId} 已在轮询中(条目=${prev.entryId},心跳${Math.round(beatAge / 1000)}s前),跳过重复启动`,
          );
          return;
        }
        console.warn(
          `[resumeBullVideoPolling] jobId=${jobId} 旧轮询链已失效(条目=${prev.entryId} status=${prevTask?.status ?? '已删除'} 心跳${Math.round(beatAge / 1000)}s前),本次接管(旧链将自行退出)`,
        );
      }
      const myGen = ++bullPollGenSeq;
      ACTIVE_BULL_POLLS.set(jobId, { entryId: taskQueueTaskId, gen: myGen, lastTickAt: Date.now() });
      // 登记活链（2026-11-07）：批量队列靠这张表判断「完成信号还会不会来」
      if (episodeId) retainEpisodeChain(episodeId);

      const startTime = Date.now();
      const maxWaitMs = 3 * 60 * 60 * 1000; // 3小时

      // 链终止的统一出口：释放 Bull 登记位 + 释放活链登记（幂等，防重复释放冲掉别的链）
      let chainEnded = false;
      const endChain = () => {
        if (chainEnded) return;
        chainEnded = true;
        releaseBullPoll(jobId, myGen);
        if (episodeId) releaseEpisodeChain(episodeId);
      };

      // Bull 队列阶段（后端排队/执行）也可能持续数分钟，启动模拟进度；幂等，跨阶段进度连续
      startVideoProgressTimer(episodeId);

      const markPollTimeout = () => {
        useTaskQueueStore.getState().updateTask(taskQueueTaskId, {
          status: 'failed',
          error: 'Bull 任务轮询超时',
        });
        set((state) => ({
          episodes: state.episodes.map((e) =>
            e.id === episodeId
              ? { ...e, isGenerating: false, videoTaskStatus: 'timeout' as const, videoTaskError: '视频生成超时，请点击继续生成' }
              : e
          ),
        }));
      };

      const poll = async () => {
        try {
        // 世代校验（2026-11-07）：本链已被新链接管 → 立即退出，避免双链写回同一片段
        const cur = ACTIVE_BULL_POLLS.get(jobId);
        if (!cur || cur.gen !== myGen) {
          console.warn(
            `[resumeBullVideoPolling] jobId=${jobId} 本链已被更新一代接管(当前gen=${cur?.gen ?? '无'})，退出以免双链写回`,
          );
          if (episodeId) releaseEpisodeChain(episodeId);
          return;
        }
        // 心跳（2026-11-07）：本链还活着（接管判定用 —— 条目状态在链异常死亡后仍是 polling，
        // 拿它当判据会让这个 job 永远无法被接管轮询）
        cur.lastTickAt = Date.now();
        // 心跳（2026-11-08）：同步到活链登记表 —— 批量队列据此判断「完成信号还会不会来」
        touchEpisodeChain(episodeId);
        const task = useTaskQueueStore.getState().tasks.find(t => t.id === taskQueueTaskId);
        if (!task || task.status !== 'polling') {
          // 本链终止（任务条目被删/被清空历史/被改状态）
          endChain();
          // 片段若已无主（没有别的链在跑）→ 复位为终态，
          // 否则批量队列的 waitEpisodeVideoDone 会永远死等它 → 批次永远不再推进
          // （实测：批量生成视频只生成一个就停住）。
          resetOrphanedEpisode(episodeId, '生成任务的轮询已终止（任务条目被清除），请重新生成');
          return;
        }

        // 已查询次数实时可见：Bull 阶段（server-side 轮询期间全程在此）此前从不计数，
        // 任务抽屉「已查询 N 次」只在 phase2 才出现——现在与 phase2 一致每轮递增
        // （fixes-20261021-02）
        try { useTaskQueueStore.getState().incrementPollCount(taskQueueTaskId); } catch {}

        const timedOut = Date.now() - startTime > maxWaitMs;

        // 先查询真实状态再判定超时：Bull job 可能在轮询窗口结束后恰好完成，
        // 超时前这最后一次查询能拿到 taskId/视频结果，避免误报「轮询超时」
        let jobData: any;
        let jobNotFound = false;
        let queryTimedOut = false;
        try {
          const url = buildUrl(`/api/creator/queue/job/${jobId}`);
          const token = document.cookie.match(/(?:^| )member_token=([^;]+)/)?.[1];
          const headers: Record<string, string> = {};
          if (token) headers['Authorization'] = `Bearer ${token}`;

          // 超时保护（2026-11-07）：裸 fetch 没有超时，代理半开连接会让 fetch 永不 settle
          // → 链停在 await 里、再也不会被调度 → 片段永远不出终态（而链还「活着」，
          //   队列完全信任它 → 一直等到 5h 上限）。与 Phase2 同样用 Promise.race 兜超时。
          const resp = await Promise.race([
            fetch(url, { headers }),
            workerSleep(60000).then(() => { throw new Error(BULL_QUERY_TIMEOUT_FLAG); }),
          ]);
          // Bull 任务已被清理（完成的 job 有保留期）：永久失败，允许重新生成
          if (resp.status === 404) jobNotFound = true;
          const json = await resp.json();
          jobData = json?.data?.data || json?.data;
        } catch (e: any) {
          if (e?.message === BULL_QUERY_TIMEOUT_FLAG) {
            queryTimedOut = true;
            console.warn(`[resumeBullVideoPolling] jobId=${jobId} 查询 Bull 任务状态超时(60s),下一拍重试`);
          }
          jobData = undefined;
        }

        // await 之后再校验世代（2026-11-07）：fetch 期间本链可能已被新链接管，
        // 不校验就会让旧链在新链之后写回 → 同一片段出现 2 个视频（占位错串）。
        const after = ACTIVE_BULL_POLLS.get(jobId);
        if (!after || after.gen !== myGen) {
          console.warn(
            `[resumeBullVideoPolling] jobId=${jobId} 查询期间本链已被接管，丢弃本次结果(避免双链写回)`,
          );
          if (episodeId) releaseEpisodeChain(episodeId);
          return;
        }
        if (queryTimedOut && !jobData && !timedOut) {
          // 本拍只是查询超时：不算失败，下一拍继续
          void workerSleep(5000).then(poll);
          return;
        }

        if (jobNotFound) {
          useTaskQueueStore.getState().updateTask(taskQueueTaskId, {
            status: 'failed',
            error: '任务已过期（后端任务记录不存在），请重新生成',
          });
          set((state) => ({
            episodes: state.episodes.map((e) =>
              e.id === episodeId
                ? { ...e, isGenerating: false, videoGenerationProgress: 0, videoTaskStatus: 'failed' as const, videoTaskError: '任务已过期，请重新生成' }
                : e
            ),
          }));
          endChain();
          return;
        }

        if (!jobData) {
          if (timedOut) {
            markPollTimeout();
            endChain();
            return;
          }
          void workerSleep(5000).then(poll);
          return;
        }

        if (jobData.state === 'completed') {
          const result = jobData?.result?.data;
          // 过期任务守卫：片段已不在生成状态（手动取消/导入重置/已被接管）时，
          // Bull 完成结果不再写回片段状态（同类根因：残留轮询把旧视频写进刚导入的同 id 片段）
          // ★ 2026-11-18 修正：isGenerating 是**运行期字段**（服务端不持久化），
          //   生成期间一次整集重载/跨标签页刷新就会让它变 false → 旧实现把**真实产物**
          //   当"过期"丢弃（ComfyUI 已生成、任务历史成功，片段视频却没更新——第9集
          //   片段82/83 连续丢两条已付费产物）。以**本链条目是否仍在途**为权威判据：
          //   条目还在（polling）→ 这是该片段当前唯一在途的生成 → 产物必须收下。
          const completedEp = get().episodes.find((e) => e.id === episodeId);
          const entryAlive =
            useTaskQueueStore.getState().tasks.find((t) => t.id === taskQueueTaskId)?.status === 'polling';
          if (!completedEp?.isGenerating && !entryAlive) {
            console.warn(`[resumeBullVideoPolling] 过期任务结果丢弃: episode=${episodeId} 已不在生成状态 jobId=${jobId}`);
            useTaskQueueStore.getState().completeTask(taskQueueTaskId, result);
            endChain();
            return;
          }
          if (result?.taskId) {
            useTaskQueueStore.getState().updateTask(taskQueueTaskId, {
              metadata: { ...task.metadata, videoTaskId: result.taskId },
            });
            syncEpisodeVideoRemoteIds(taskQueueTaskId, { videoTaskId: result.taskId });
            set((state) => ({
              episodes: state.episodes.map((e) =>
                e.id === episodeId
                  ? { ...e, videoTaskId: result.taskId, isGenerating: true }
                  : e
              ),
            }));
            // 关键修复：拿到 videoTaskId 后立即持久化，避免刷新后丢失 Phase2 任务
            try {
              const currentState = get();
              const currentEpisodeNumber = currentState.currentEpisodeNumber ?? 1;
              saveToServer(currentState, currentEpisodeNumber, { origin: 'auto' }).catch((e: any) => {
                console.warn(`[resumeBullVideoPolling] videoTaskId ${result.taskId} 持久化失败（非阻塞）:`, e?.message);
              });
            } catch (saveErr: any) {
              console.warn(`[resumeBullVideoPolling] videoTaskId ${result.taskId} 持久化失败（非阻塞）:`, saveErr?.message);
            }
            console.log(`[resumeBullVideoPolling] Bull 任务完成，进入 Phase 2: taskId=${result.taskId}`);
            endChain();
            get().pollVideoTaskStatus(episodeId, result.taskId, taskQueueTaskId);
            return;
          }
          if (result?.videoUrl) {
            // Bull 任务直接产出视频 URL（恢复场景）：建行到项目资产库并写回片段，
            // 与 generateEpisodeVideo 直出路径（responseData.videoUrl 分支）行为一致
            const episode = get().episodes.find((e) => e.id === episodeId);
            const videoAssetIds = await createEpisodeVideoAssetRows(
              get().currentProjectId,
              get().currentEpisodeNumber ?? 1,
              [result.videoUrl],
              { episodeId, title: episode?.title, generationMode: episode?.videoGenerationMode, model: episode?.model },
            );
            const existingVideos = episode?.generatedVideos || [];
            const previousVideo = episode
              ? createGeneratedVideoSnapshot(episode, existingVideos.length + 1)
              : null;
            const newVideoHistory = previousVideo
              ? [...existingVideos, previousVideo]
              : existingVideos;
            set((state) => ({
              episodes: state.episodes.map((e) =>
                e.id === episodeId
                  ? { ...e, isGenerating: false, generatedVideoUrl: result.videoUrl, generatedVideoAssetId: videoAssetIds.get(result.videoUrl), videoGenerationProgress: 100, generatedVideos: newVideoHistory, videoTaskStatus: undefined, videoTaskError: undefined }
                  : e
              ),
            }));
            useTaskQueueStore.getState().completeTask(taskQueueTaskId, result);
            endChain();
            return;
          }
          // Bull 完成但结果里既无 taskId 也无 videoUrl（后端 returnvalue 为空 /
          // 完成路径未回这两项）：只 completeTask 会让任务条目显示「已完成」，
          // 片段却永远停在 isGenerating=true —— 批量队列的 waitEpisodeVideoDone
          // 死等该片段 → 后续片段一个都不再提交（实测「只生成一个就停住」）。
          // 此处必须把片段复位为终态，让队列能判失败并继续后续片段。
          console.error(
            `[resumeBullVideoPolling] Bull 任务完成但结果无 taskId/无 videoUrl,片段复位为失败: episode=${episodeId} jobId=${jobId}`,
          );
          useTaskQueueStore.getState().completeTask(taskQueueTaskId, result);
          // 先结束本链（释放活链登记）再复位片段：resetOrphanedEpisode 以「已无链在跑」
          // 为复位前提，顺序反了会判成「还有别的链在管」→ 不复位 → 片段卡在生成中。
          endChain();
          resetOrphanedEpisode(episodeId, '生成任务已完成但未返回可用结果（无 taskId/无视频地址），请重新生成');
          return;
        }

        if (jobData.state === 'failed') {
          const errMsg = jobData.failedReason || '后端任务执行失败';
          useTaskQueueStore.getState().updateTask(taskQueueTaskId, {
            status: 'failed',
            error: errMsg,
          });
          // 复位 episode 生成状态，避免按钮/占位卡在 loading（对齐超时分支处理）
          set((state) => ({
            episodes: state.episodes.map((e) =>
              e.id === episodeId
                ? { ...e, isGenerating: false, videoGenerationProgress: 0, videoTaskStatus: 'failed' as const, videoTaskError: errMsg }
                : e
            ),
          }));
          endChain();
          return;
        }

        // 仍在排队/执行中：此时才判定超时（已经过上方真实状态查询）
        if (timedOut) {
          markPollTimeout();
          endChain();
          return;
        }

        // 仍在排队/执行：把并发队列信息 + Bull job 状态写入任务 metadata，供 UI 区分
        // 「排队中 / 提交中 / 生成中」（fixes-20261021-04：此前在途条目一律显示生成中）。
        // 仅在排队中或有状态跃迁时写（jobState 全程 active 时不每 5s 空转同步后端）；
        // queue 缺席时保留旧值（后端仅排队阶段返回，直接覆盖会抹掉位置信息）
        const curTaskMeta = useTaskQueueStore.getState().tasks.find((t) => t.id === taskQueueTaskId);
        if (jobData.state !== curTaskMeta?.metadata?.jobState || jobData.queue) {
          useTaskQueueStore.getState().updateTask(taskQueueTaskId, {
            metadata: {
              ...curTaskMeta?.metadata,
              ...(jobData.queue ? { queue: jobData.queue } : {}),
              jobState: jobData.state,
            },
          });
        }

        // 远端 taskId 即时可见：提交成功后 handler 立即把 taskId 写进 job.progress,
        // 此前要等 job 完成（result.taskId）才落到条目——用户全程看不到任务标识;
        // 现在每轮检测,出现即写入条目 metadata（updateTask 咽喉点会同步后端 llm_tasks,
        // 刷新后「任务」chip 仍在）。仅变化时写一次,避免每 5s 空转同步（fixes-20261021-02）
        const liveTaskId = jobData.progress?.taskId as string | undefined;
        if (liveTaskId && task.metadata?.videoTaskId !== liveTaskId) {
          const curTask = useTaskQueueStore.getState().tasks.find((t) => t.id === taskQueueTaskId);
          useTaskQueueStore.getState().updateTask(taskQueueTaskId, {
            metadata: { ...curTask?.metadata, videoTaskId: liveTaskId },
          });
        }

        // 后台 tab 防节流:Bull job 轮询自调度移入 Worker timer——单片段提交与批量队列的
        // 状态写回(isGenerating/generatedVideoUrl)都依赖本循环,后台被节流会导致下一片段提交空窗分钟级
        void workerSleep(5000).then(poll);
        } catch (e: any) {
          // 异常兜底（2026-11-07）：本链此前**没有** try/catch —— poll() 内任何未捕获异常
          // （set()/updateTask 的订阅回调抛错、createEpisodeVideoAssetRows 抛错…）都会让
          // 自调度 promise 变成 unhandled rejection → 链**静默死亡**：
          //   ① 活链登记表泄漏 → 队列认为「还有链在跑」→ 失联/停滞检测同时失效 → 只能等硬上限；
          //   ② Bull 登记位残留 → 之后任何接管都被短路 → 该 job 永远无人轮询。
          // 这里终止本链并把片段复位为终态，让队列能判失败并继续后续片段。
          console.error('[resumeBullVideoPolling] 轮询异常,终止本链:', e);
          endChain();
          const reason = `生成轮询异常终止：${(e as Error)?.message || String(e)}`;
          try { useTaskQueueStore.getState().failTask(taskQueueTaskId, reason, Date.now() - startTime); } catch {}
          try { resetOrphanedEpisode(episodeId, reason); } catch {}
        }
      };

      void workerSleep(3000).then(poll).catch((e: any) => {
        console.error('[resumeBullVideoPolling] 轮询启动失败:', e);
        endChain();
        resetOrphanedEpisode(episodeId, '生成轮询启动失败，请重新生成');
      });
    },
  };
}

/**
 * 导入专用：清除指定项目/片段集合的 episode-video 残留任务条目并停止其轮询。
 *
 * 为什么需要：任务抽屉条目持久化在 localStorage，导入复用导出文件的项目/片段 id 后，
 * checkPendingVideoTasks 的恢复机制（recoverInterruptedTasks/phase2Tasks）会把这些
 * 旧条目接回同 id 的刚导入片段——恢复路径会置 isGenerating=true + videoTaskId，
 * 「不在生成状态丢弃」守卫被合法绕过，轮询从 ComfyUI history 拿到旧任务完成态
 * 把视频写回（实测：导入「不载入视频」后片段 1/2 视频以「生成完成」姿态出现，
 * 服务端无视频，唯一写入者即恢复后的旧轮询）。导入即彻底清除。
 *
 * @param episodeIds 导入文件中的片段 id 集合（id 原样保留，可作精确匹配；
 *   为空时退化为按 metadata.projectId 匹配）
 * @returns 清除的条目数
 */
export function purgeVideoTaskEntriesForImport(projectId: string, episodeIds: Set<string>): number {
  const tq = useTaskQueueStore.getState();
  let removed = 0;
  for (const t of [...tq.tasks]) {
    if (t.type !== 'episode-video') continue;
    const epId = (t.metadata?.episodeId || t.metadata?.subId) as string | undefined;
    const matchesProject = t.metadata?.projectId === projectId;
    if (epId) {
      if (episodeIds.size > 0 ? !episodeIds.has(epId) : !matchesProject) continue;
    } else if (!matchesProject) {
      continue;
    }
    // 停止可能仍在跑的轮询循环（完成写回守卫是第二道防线，这里尽量先停）
    const tid = t.metadata?.videoTaskId as string | undefined;
    if (epId && tid) {
      CANCELLED_VIDEO_POLLS.add(`${epId}:${tid}`);
    }
    tq.removeTask(t.id);
    removed++;
  }
  if (removed > 0) {
    console.warn(`[purgeVideoTaskEntriesForImport] 已清除 ${removed} 条残留视频任务条目（项目 ${projectId}），防止恢复机制把旧轮询接回导入片段`);
  }
  return removed;
}

/**
 * 缓存载入消杀：剥离缓存 episodes 里无主的在途生成标记。
 *
 * 与 checkPendingVideoTasks 孤儿判定同一标准——videoTaskId 非 processing 状态
 * 且任务抽屉无活跃条目认领的，是历史幽灵写回后 autosave 进缓存的旧标记。
 * 不消杀的话，每次 load 效应重跑都会从缓存重新注入 taskId/isGenerating，
 * 与清除逻辑形成永动振荡（实测：load→注入→清除→load 循环刷陷阱日志）。
 * 正规在途生成不受影响：提交即落库 processing，或任务抽屉有对应活跃条目。
 */
export function sanitizeCachedEpisodes<T extends { id?: string; videoTaskId?: string; isGenerating?: boolean; videoTaskStatus?: string; title?: string }>(eps: T[]): T[] {
  if (!Array.isArray(eps) || eps.length === 0) return eps;
  let tqTasks: Array<{ type: string; status: string; metadata?: Record<string, unknown> }> = [];
  try {
    tqTasks = useTaskQueueStore.getState().tasks;
  } catch { /* taskQueue 未就绪时按无认领处理 */ }
  return eps.map((e) => {
    if (!e || (!e.videoTaskId && !e.isGenerating)) return e;
    const claimed = tqTasks.some(
      (t) =>
        t.type === 'episode-video' &&
        (t.metadata?.episodeId === e.id || t.metadata?.subId === e.id) &&
        (t.status === 'pending' || t.status === 'running' || t.status === 'polling'),
    );
    if (e.videoTaskStatus === 'processing' || claimed) return e;
    console.warn(`[sanitizeCachedEpisodes] 剥离缓存片段的在途标记: ${e.title || e.id} taskId=${e.videoTaskId}`);
    return {
      ...e,
      videoTaskId: undefined,
      isGenerating: false,
      videoTaskStatus: undefined,
      videoTaskError: undefined,
      videoGenerationProgress: 0,
    };
  });
}
