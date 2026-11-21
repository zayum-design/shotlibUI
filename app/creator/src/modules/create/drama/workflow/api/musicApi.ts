/**
 * 音乐（短剧配乐）API
 *
 * - 配乐类型目录：GET /api/creator/music/prompt-types
 * - 音乐提示词生成：POST /api/creator/music/prompts
 * - 音乐模型列表：GET /api/creator/music/models
 * - 音乐生成：POST /api/creator/music/generate
 */
import { buildUrl, apiRequest, loggedFetch } from '@/shared/config/api';
import type { ApiResponse } from './types';
import { consumeSseStream } from './scriptApi';

/** 配乐类型（后端目录，前端按此渲染输入框） */
export interface MusicPromptType {
  id: string;
  name: string;
  usage: string;
}

/** 一条音乐提示词（对应「基调提示词」+「音乐提示词」两个输入框） */
export interface MusicPromptItem {
  id: string;
  name: string;
  usage: string;
  /** 基调提示词：该类型在本剧中的基调定位 */
  basis?: string;
  /** 音乐提示词：在基调之上的具体化 */
  prompt: string;
}

/** 可用音乐模型 */
export interface MusicModel {
  id: string;
  name: string;
  type?: string;
  description?: string;
  maxDuration?: number;
  supportsLyrics?: boolean;
  creditPrice?: number;
}

/** 生成后的音乐 */
export interface GeneratedMusic {
  id: string;
  title?: string;
  prompt?: string;
  audioUrl: string;
  coverUrl?: string;
  duration?: number;
  createdAt?: string;
  /** 质量提示（如"疑似单一乐器/长延音贯穿"，提示调整提示词或重试） */
  warning?: string;
}

/** 本剧音乐参数建议（调性/速度/语言）——与提示词同源，避免模型收到两套调性导致刺耳 */
export interface MusicDirection {
  bpm?: number;
  keyscale?: string;
  language?: string;
}

/** 生成音乐提示词的请求体（创作语境：时代/国别/题材/风格/梗概） */
export interface GenerateMusicPromptsRequest {
  /** 文本模型 ID */
  model?: string;
  /** 创作模式 */
  creationMode?: string;
  /** 剧本类型 */
  genre?: string;
  /** 电影风格 */
  agentType?: string;
  /** 子风格 */
  subStyle?: string;
  /** 画风 */
  artStyle?: string;
  /** 故事梗概 */
  summary?: string;
  /** 历史时代名称 */
  eraName?: string;
  /** 年代范围 */
  eraYear?: string;
  /** 国别与地域 */
  eraLocation?: string;
  /** 文化特征 */
  eraCulture?: string;
  /** 社会背景 */
  eraSocial?: string;
  /** 已确认的音乐基调（用户编辑过；传入则模型必须严格遵循） */
  styleAxis?: string;
  /** 本集剧情节拍清单（片段标题 + 简介逐行拼接） */
  plotBeats?: string;
  /** 本集剧本正文摘录 */
  scriptExcerpt?: string;
}

/** 生成音乐请求体 */
export interface GenerateMusicRequest {
  prompt: string;
  model?: string;
  title?: string;
  typeId?: string;
  projectId?: string;
  /** 速度（与提示词生成的调性建议配套） */
  bpm?: number;
  /** 调性（如 C minor） */
  keyscale?: string;
  /** 歌词语言 */
  language?: string;
  /** 音乐时长（秒）——ACE-Step 建议 30（时长越长尾部越易退化） */
  duration?: number;
}

/** 生成音乐响应 */
export interface GenerateMusicResponse {
  /** 队列模式：轮询 job 状态 */
  jobId?: string;
  /** 无队列兜底模式：轮询任务状态 */
  taskId?: string;
  status?: string;
  mode?: 'queue' | 'sync';
}

/** 音乐任务状态（无队列兜底模式轮询用） */
export interface MusicTaskStatus {
  id: string;
  status: string;
  progress?: number;
  result?: GeneratedMusic[];
  error?: string;
}

/** GET /api/creator/music/prompt-types —— 配乐类型目录 */
export async function getMusicPromptTypesApi(): Promise<
  ApiResponse<{ types: MusicPromptType[] }>
> {
  return apiRequest<ApiResponse<{ types: MusicPromptType[] }>>(
    buildUrl('/api/creator/music/prompt-types'),
  );
}

/** POST /api/creator/music/prompts —— 按当前创作信息生成全部类型的音乐提示词 */
export async function generateMusicPromptsApi(
  body: GenerateMusicPromptsRequest,
): Promise<
  ApiResponse<{ prompts: MusicPromptItem[]; styleAxis: string; music: MusicDirection }>
> {
  return apiRequest<
    ApiResponse<{ prompts: MusicPromptItem[]; styleAxis: string; music: MusicDirection }>
  >(buildUrl('/api/creator/music/prompts'), {
    method: 'POST',
    // 提示词生成走文本模型（推理模型可能较慢），放宽到 10 分钟
    timeout: 10 * 60 * 1000,
    body,
  });
}

/** GET /api/creator/music/models —— 可用音乐模型 */
export async function getMusicModelsApi(): Promise<
  ApiResponse<{ models: MusicModel[] }>
> {
  return apiRequest<ApiResponse<{ models: MusicModel[] }>>(
    buildUrl('/api/creator/music/models'),
  );
}

/** POST /api/creator/music/generate —— 提交音乐生成任务 */
export async function generateMusicApi(
  body: GenerateMusicRequest,
): Promise<ApiResponse<GenerateMusicResponse>> {
  return apiRequest<ApiResponse<GenerateMusicResponse>>(
    buildUrl('/api/creator/music/generate'),
    {
      method: 'POST',
      body,
    },
  );
}

/** GET /api/creator/music/tasks/:taskId —— 查询音乐任务状态（无队列兜底模式） */
export async function getMusicTaskApi(
  taskId: string,
): Promise<ApiResponse<MusicTaskStatus>> {
  return apiRequest<ApiResponse<MusicTaskStatus>>(
    buildUrl(`/api/creator/music/tasks/${encodeURIComponent(taskId)}`),
  );
}

// ============ 深度思考流式生成音乐提示词（SSE） ============

/** 音乐提示词流事件 */
export type MusicPromptStreamEvent =
  | { type: 'reasoning'; delta: string }
  | { type: 'content'; delta: string }
  | { type: 'done'; prompts: MusicPromptItem[]; styleAxis?: string; music?: MusicDirection }
  | { type: 'error'; message: string };

export interface MusicPromptStreamHandlers {
  onEvent: (ev: MusicPromptStreamEvent) => void;
  onDone?: () => void;
  onError?: (err: Error) => void;
  signal?: AbortSignal;
}

/**
 * POST /api/creator/music/prompts-stream（SSE）
 * 深度思考模型流式生成音乐提示词：思考过程（reasoning）与正文（content）逐事件下发，
 * 结束时下发解析好的逐类提示词（done.prompts）与音乐基调（done.styleAxis）。
 */
export async function generateMusicPromptsStreamApi(
  body: GenerateMusicPromptsRequest,
  handlers: MusicPromptStreamHandlers,
): Promise<void> {
  try {
    const res = await loggedFetch('/api/creator/music/prompts-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: handlers.signal,
      source: 'music-prompts-stream',
      skipResponseBody: true,
      // SSE 长流：推理模型思考+正文可很久，须大于后端 2400s 总上限
      timeout: 2700000,
    });
    await consumeSseStream(
      res,
      (ev) => handlers.onEvent(ev as MusicPromptStreamEvent),
      handlers.onDone,
    );
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      handlers.onDone?.();
      return;
    }
    handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
  }
}
