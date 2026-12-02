/**
 * 片段（episode）生成与视频 API（步骤 11/12 + 合成）
 *
 * 端点与 body 字段严格按契约文档 §8/§9；
 * 类型字段名对照 creator episodeApi.ts
 * （GenerateEpisodesRequest / GenerateEpisodeVideo*Request / QueryVideoTaskResponse）。
 * pilot 统一为 body 对象入参；视频提交 async 恒传 true。
 */

import { apiRequest, buildUrl } from './client';
import type { ApiResponse, Episode } from '../contracts/types';
import type {
  EpisodeCharacterPayload,
  EpisodePropPayload,
  EpisodeScenePayload,
} from '../utils/assetPayload';

// ============ 片段分解（§8）============

/** 片段分解请求体（契约 §8） */
export interface GenerateEpisodesBody {
  script: string; // 必填
  /**
   * 角色/场景/道具清单 —— 类型即**后端 DTO 口径**（不是 pilot 的完整实体）：
   * 后端是强类型 DTO + 全局 forbidNonWhitelisted，多传一个字段就整请求 400。
   * 构造见 `pilot/utils/assetPayload.ts`（复用 creator 唯一事实源）。
   */
  characters?: EpisodeCharacterPayload[];
  scenes?: EpisodeScenePayload[];
  props?: EpisodePropPayload[];
  model?: string;
  /** 当前分集号 */
  episodeNumber?: number;
  /** 本集事件分桶文本（episodeOutline，无纲要时后端模板条件块自动移除） */
  episodeOutline?: string;
  /** 单片段时长上限（默认 15） */
  maxEpisodeDuration?: number;
  creationMode?: string;
  /** 剧本类型 id（项目级）：注入片段分解题材指引块（不同题材 → 不同分镜） */
  genre?: string;
  /** 风格三要素 */
  agentType?: string;
  subStyle?: string;
  artStyle?: string;
  /** 项目画幅（9:16 / 16:9 / 1:1 / 21:9）：后端按画幅注入画幅镜头合同。
   *  必须与 StepVideo 提交视频用的 aspectRatio 同源，否则分镜与成片画幅不一致 */
  aspectRatio?: string;
  /**
   * 分批生成（2026-11-15）：本批是第几批（0 起）
   *
   * ⚠️ **只有流式端点 `generate-stream` 生效**；异步队列路径（`episodes.service.generateEpisode`
   * 与 `ai-job.processor.handleGenerateEpisode`）目前**不读**这两个字段，
   * 队列路径仍会无条件注入「上一集结尾状态」⇒ 批次边界画面断裂。
   * ⇒ 队列路径下调用方需自备承接锚点（见 pilot/utils/episodeBatching 的补偿逻辑）。
   */
  batchIndex?: number;
  /** 上一批最后一个片段的收尾画面（lastFramePrompt）：batchIndex > 0 时注入 */
  prevBatchEnding?: string;
  projectId?: string;
  async?: boolean;
  preview?: boolean;
}

/** 片段分解响应 data（纯请求体驱动，不要求资产已入库） */
export interface GenerateEpisodesData {
  episodes: Episode[];
}

/**
 * POST /api/creator/episode/generate
 * 整集片段分解（✅preview 真实模板渲染不漂移；async 恒传 true）
 * 整集生成耗时常超默认 180s，放宽到 10 分钟（与 creator 一致）
 */
export async function generateEpisodesApi(
  body: GenerateEpisodesBody,
): Promise<ApiResponse<GenerateEpisodesData | { jobId: string; status: string }>> {
  console.log('[pilot-api] POST /api/creator/episode/generate episodeNumber:', body.episodeNumber, 'model:', body.model, 'maxDuration:', body.maxEpisodeDuration);
  return apiRequest<GenerateEpisodesData | { jobId: string; status: string }>(
    buildUrl('/api/creator/episode/generate'),
    { method: 'POST', body: { ...body, async: true }, timeoutMs: 10 * 60 * 1000 },
  );
}

// ============ IR 预热（§9，仅模型 supports.context_ir）============

/** IR 预处理请求体（契约 §9；来源对照 creator preprocessMinimaxH3IrApi） */
export interface PreprocessH3IrBody {
  videoPrompt: string;
  model?: string;
  duration?: number;
  ratio?: string;
  firstFrameUrl?: string;
  referenceImageUrls?: string[];
  referenceAudioUrls?: string[];
  /** 手动重新优化：跳过已有缓存，按当前完整参数强制重跑 */
  reprocess?: boolean;
  projectId?: string;
}

/**
 * POST /api/creator/episode/{id}/minimaxh3-ir-preprocess
 * H3 Context-IR 预热（失败不阻断主流程）
 */
export async function preprocessH3IrApi(
  episodeId: string,
  body: PreprocessH3IrBody,
): Promise<ApiResponse<{ status: 'cached' | 'processing' | 'skipped' }>> {
  console.log('[pilot-api] POST /api/creator/episode/{id}/minimaxh3-ir-preprocess episodeId:', episodeId, 'model:', body.model);
  return apiRequest<{ status: 'cached' | 'processing' | 'skipped' }>(
    buildUrl('/api/creator/episode/{id}/minimaxh3-ir-preprocess', { id: episodeId }),
    { method: 'POST', body },
  );
}

/**
 * GET /api/creator/episode/minimaxh3-ir/status?episodeIds=a,b,c
 * 批量查询片段 IR 状态（processing/irProcessed/error；任务面板 IR 条目轮询，同 creator episodeApi）
 */
export async function fetchH3IrStatusApi(
  episodeIds: string[],
): Promise<ApiResponse<Record<string, { processing: boolean; irProcessed: boolean; error?: string }>>> {
  console.log('[pilot-api] GET /api/creator/episode/minimaxh3-ir/status episodes:', episodeIds.length);
  return apiRequest<Record<string, { processing: boolean; irProcessed: boolean; error?: string }>>(
    buildUrl('/api/creator/episode/minimaxh3-ir/status', { episodeIds: episodeIds.join(',') }),
    { method: 'GET' },
  );
}

/**
 * GET /api/creator/episode/{id}/minimaxh3-ir-detail
 * 片段 IR 优化详情（backend/modelVariant 等；PC 版 IR 标识的「优化类型」来源）
 */
export interface EpisodeIrDetail {
  originalPrompt: string | null
  processedPrompt: string | null
  irProcessed: boolean
  backend: string
  modelVariant: string
  duration: number
  ratio: string
  createdAt: string
  updatedAt: string
}

export async function fetchH3IrDetailApi(
  episodeId: string,
): Promise<ApiResponse<EpisodeIrDetail | null>> {
  console.log('[pilot-api] GET /api/creator/episode/{id}/minimaxh3-ir-detail episodeId:', episodeId);
  return apiRequest<EpisodeIrDetail | null>(
    buildUrl('/api/creator/episode/{id}/minimaxh3-ir-detail', { id: episodeId }),
    { method: 'GET' },
  );
}

// ============ 片段视频提交（§9，async 恒 true）============

/** 视频资产命名上下文（来源：creator episodeApi.ts 的 VideoAssetNamingContext） */
export interface VideoNamingContext {
  episodeNumber?: number;
  episodeIndex?: number;
}

/** 零参考视频生成请求体（契约 §9；video 端点） */
export interface GenerateEpisodeVideoBody extends VideoNamingContext {
  videoPrompt: string;
  model?: string;
  duration?: number;
  ratio?: string;
  resolution?: string;
  projectId?: string;
  async?: boolean;
  preview?: boolean;
}

/** 参考图模式视频生成请求体（契约 §9；video-with-references 端点） */
export interface GenerateEpisodeVideoWithReferencesBody extends VideoNamingContext {
  videoPrompt: string;
  /** reference_image 模式参考图列表（衍生尾帧仅 H3，走 derivativeFirstFrames 不混此处） */
  referenceImageUrls: string[];
  model?: string;
  ratio?: string;
  duration?: number;
  resolution?: string;
  referenceVideos?: string[];
  referenceAudios?: string[];
  /** 音频与图片的映射：key 为图片URL，value 为对应音频URL（wan2.7-r2v 绑定 reference_voice 用） */
  referenceAudioMap?: Record<string, string>;
  /** 第一个分镜的参考图URL（VolcEngine 全能参考首帧引导语用） */
  firstFrameUrl?: string;
  /** 最后一个分镜的参考图URL（VolcEngine 全能参考尾帧引导语用） */
  lastFrameUrl?: string;
  /** H3 Context-IR 衍生尾帧后置拼接（仅 supports.context_ir 模型发送） */
  derivativeFirstFrames?: Array<{ shotIndex: number; imageUrl: string }>;
  projectId?: string;
  async?: boolean;
  preview?: boolean;
}

/**
 * 视频提交响应 data：含 taskId 直接进轮询阶段2；
 * 只有 jobId 时先 GET /queue/job/:jobId 挖远端 taskId（契约 §9 两阶段轮询）
 */
export interface GenerateEpisodeVideoData {
  videoUrl?: string;
  videoUrls?: string[];
  taskId?: string;
  jobId?: string;
  status?: string;
}

/**
 * POST /api/creator/episode/{id}/video
 * 零参考回退：生成片段视频（async 恒传 true）
 */
export async function generateEpisodeVideoApi(
  episodeId: string,
  body: GenerateEpisodeVideoBody,
): Promise<ApiResponse<GenerateEpisodeVideoData>> {
  console.log('[pilot-api] POST /api/creator/episode/{id}/video episodeId:', episodeId, 'model:', body.model, 'duration:', body.duration);
  return apiRequest<GenerateEpisodeVideoData>(
    buildUrl('/api/creator/episode/{id}/video', { id: episodeId }),
    { method: 'POST', body: { ...body, async: true } },
  );
}

/**
 * POST /api/creator/episode/{id}/video-with-references
 * 参考图模式（默认）：生成片段视频（async 恒传 true）
 */
export async function generateEpisodeVideoWithReferencesApi(
  episodeId: string,
  body: GenerateEpisodeVideoWithReferencesBody,
): Promise<ApiResponse<GenerateEpisodeVideoData>> {
  console.log('[pilot-api] POST /api/creator/episode/{id}/video-with-references episodeId:', episodeId, 'model:', body.model, 'refs:', body.referenceImageUrls?.length);
  return apiRequest<GenerateEpisodeVideoData>(
    buildUrl('/api/creator/episode/{id}/video-with-references', { id: episodeId }),
    { method: 'POST', body: { ...body, async: true } },
  );
}

// ============ 视频任务轮询（§9）============

/** 视频任务查询 query 参数（契约 §9：modelId/projectId/episodeNumber/episodeIndex/resolution/referenceMode） */
export interface QueryVideoTaskQuery {
  modelId?: string;
  projectId?: string;
  episodeNumber?: number;
  episodeIndex?: number;
  resolution?: string;
  referenceMode?: boolean;
}

/** 视频任务状态响应 data（来源：creator episodeApi.ts 的 QueryVideoTaskResponse，逐字段对照） */
export interface QueryVideoTaskData {
  videoUrl: string;
  videoUrls?: string[];
  taskId: string;
  lastFrameUrl?: string;
  /** completed/success/succeeded/done 即完成；failed/timeout 失败可重试 */
  status?: string;
  error?: { code?: string; message?: string };
  /** 厂商/后端原始返回全量 JSON，供「查看详情」展示 */
  errorDetail?: string;
  createdAt?: number;
  updatedAt?: number;
  seed?: number;
  resolution?: string;
  ratio?: string;
  duration?: number;
  frames?: number;
  framesPerSecond?: number;
  generateAudio?: boolean;
  draft?: boolean;
  draftTaskId?: string;
  serviceTier?: string;
  executionExpiresAfter?: number;
  usage?: {
    completionTokens?: number;
    totalTokens?: number;
    toolUsage?: { webSearch?: number };
  };
}

/**
 * GET /api/creator/episode/{id}/video-task/{taskId}
 * 查询视频生成任务状态（10s 间隔 workerSleep 轮询，由调用方控制）
 */
export async function queryVideoTaskStatusApi(
  episodeId: string,
  taskId: string,
  query?: QueryVideoTaskQuery,
): Promise<ApiResponse<QueryVideoTaskData>> {
  const params: Record<string, string | number | boolean | undefined> = { id: episodeId, taskId };
  if (query?.modelId) params.modelId = query.modelId;
  if (query?.projectId) params.projectId = query.projectId;
  if (query?.episodeNumber !== undefined) params.episodeNumber = query.episodeNumber;
  if (query?.episodeIndex !== undefined) params.episodeIndex = query.episodeIndex;
  if (query?.resolution) params.resolution = query.resolution;
  if (query?.referenceMode) params.referenceMode = 'true';
  console.log('[pilot-api] GET /api/creator/episode/{id}/video-task/{taskId} episodeId:', episodeId, 'taskId:', taskId);
  return apiRequest<QueryVideoTaskData>(
    buildUrl('/api/creator/episode/{id}/video-task/{taskId}', params),
    { method: 'GET' },
  );
}

// ============ 整集合成（§9）============

/** 合成请求体（契约 §9） */
export interface ComposeEpisodeVideosBody {
  segments: Array<{ videoUrl?: string }>;
  projectId?: string;
}

/**
 * POST /api/creator/episode/compose
 * ffmpeg 拼整集（❌preview；涉及下载多片段+转码，5min 超时）
 */
export async function composeEpisodeVideosApi(
  body: ComposeEpisodeVideosBody,
): Promise<ApiResponse<{ videoUrl: string }>> {
  console.log('[pilot-api] POST /api/creator/episode/compose segments:', body.segments?.length, 'projectId:', body.projectId);
  return apiRequest<{ videoUrl: string }>(
    buildUrl('/api/creator/episode/compose'),
    { method: 'POST', body, timeoutMs: 5 * 60 * 1000 },
  );
}
