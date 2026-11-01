/**
 * 创意模块（短视频创作）API
 * 仅承担 step1：类型预设获取 + 创意脚本生成（同步/异步/SSE 流式）
 * 成片链路（剧本编辑/分解/分镜/合成）复用 drama 现有端点，不在此文件内
 */
import { buildUrl, apiRequest, loggedFetch } from '@/shared/config/api';
import type { ApiResponse } from '@/modules/create/drama/workflow/api/types';
import { consumeSseStream } from '@/modules/create/drama/workflow/api/scriptApi';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { useProjectStore } from '@/shared/stores/projectStore';

/** 项目ID（异步队列模式随请求透传：后端入队后供刷新/关浏览器按项目反查任务找回） */
function getProjectId(): string | undefined {
  return (
    useWorkflowStore.getState().currentProjectId ??
    useProjectStore.getState().currentProjectId ??
    undefined
  );
}

// ============ 预设类型定义（对应 backend/src/assets/presets/creative/video-types.json） ============

/** 时长档（30秒/1分钟/3分钟/5分钟/10分钟） */
export interface CreativeDurationTier {
  id: string;
  name: string;
  maxBeats: number;
  wordCountHint: string;
  promptGuide: string;
}

/** 目标平台 */
export interface CreativePlatform {
  id: string;
  name: string;
  promptHint: string;
}

/** 类型下的子类型 */
export interface CreativeSubType {
  id: string;
  name: string;
  promptHint: string;
}

/** 热门创意快捷主题 */
export interface CreativeHotTopic {
  title: string;
  content: string;
  clicks: number;
}

/** 短视频类型（口播/种草/剧情短片/Vlog/测评/教程） */
export interface CreativeVideoType {
  id: string;
  name: string;
  icon: string;
  description: string;
  overlay: string;
  defaultDurationTier: string;
  supportedDurations: string[];
  subTypes: CreativeSubType[];
  hotTopics: CreativeHotTopic[];
}

/** video-types.json 全量内容 */
export interface CreativeVideoTypesData {
  durationTiers: CreativeDurationTier[];
  platforms: CreativePlatform[];
  types: CreativeVideoType[];
}

// ============ 创意生成 API ============

export interface GenerateCreativeIdeaRequest {
  topic: string;
  model?: string;
  videoType?: string;
  subType?: string;
  durationTier?: string;
  platform?: string;
  preview?: boolean;
  async?: boolean;
  projectId?: string;
}

export interface GenerateCreativeIdeaResponse {
  script: string;
  summary?: string;
}

/**
 * GET /api/creator/creative/video-types
 * 获取短视频类型预设（时长档/平台/类型与子类型等 step1 全部选项）
 */
export async function getCreativeVideoTypesApi(): Promise<ApiResponse<CreativeVideoTypesData>> {
  return apiRequest<ApiResponse<CreativeVideoTypesData>>(
    buildUrl('/api/creator/creative/video-types'),
  );
}

/**
 * POST /api/creator/creative/idea/generate
 * 生成短视频创意脚本（输出与 drama 剧本同构：# 故事梗概 + # 脚本正文）
 * 同步耗时可超过默认 180s，放宽到 10 分钟（与剧本生成一致）
 */
export async function generateCreativeIdeaApi(
  body: GenerateCreativeIdeaRequest,
): Promise<ApiResponse<GenerateCreativeIdeaResponse & { jobId?: number | string; status?: string }>> {
  return apiRequest<ApiResponse<GenerateCreativeIdeaResponse & { jobId?: number | string; status?: string }>>(
    buildUrl('/api/creator/creative/idea/generate'),
    {
      method: 'POST',
      timeout: 10 * 60 * 1000,
      body: { ...body, projectId: body.projectId ?? getProjectId() },
    },
  );
}

// ============ 流式生成创意 API（深度思考模型专用，SSE） ============

/** SSE 事件：思考增量 / 正文增量 / 完成 / 失败 */
export type CreativeIdeaStreamEvent =
  | { type: 'reasoning'; delta: string }
  | { type: 'content'; delta: string }
  | { type: 'done'; script: string; summary: string }
  | { type: 'error'; message: string };

export interface CreativeIdeaStreamHandlers {
  onEvent: (ev: CreativeIdeaStreamEvent) => void;
  onDone?: () => void;
  onError?: (err: Error) => void;
  signal?: AbortSignal;
}

/**
 * POST /api/creator/creative/idea/generate-stream（SSE）
 * 深度思考模型流式生成创意脚本：思考过程逐事件下发，结束时下发拆分好的 script/summary
 */
export async function generateCreativeIdeaStreamApi(
  body: GenerateCreativeIdeaRequest,
  handlers: CreativeIdeaStreamHandlers,
): Promise<void> {
  try {
    // 流式响应：不消费 body 到日志，SSE 流交给 reader
    const res = await loggedFetch('/api/creator/creative/idea/generate-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: handlers.signal,
      source: 'creative-idea-stream',
      skipResponseBody: true,
      // SSE 长流：kimi-k3 大提示词深度思考实测可超 20 分钟，缺省 180s 会掐流，须大于后端 2400s 总上限
      timeout: 2700000,
    });
    await consumeSseStream(res, (ev) => handlers.onEvent(ev as CreativeIdeaStreamEvent), handlers.onDone);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      handlers.onDone?.();
      return;
    }
    handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
  }
}
