/**
 * 音乐（短剧配乐）API
 *
 * - 配乐类型目录：GET /api/creator/music/prompt-types
 * - 音乐提示词生成：POST /api/creator/music/prompts
 * - 音乐模型列表：GET /api/creator/music/models
 * - 音乐生成：POST /api/creator/music/generate
 */
import {
  buildUrl,
  apiRequest,
  loggedFetch,
  getAuthToken,
} from '@/shared/config/api';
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
  /**
   * 用户改写后的「生成请求文本」
   *
   * 弹窗顶部文本框展示的就是发给文本模型的 system prompt；改完再提交则用这份
   * （覆盖后端模板渲染结果）。
   */
  customPrompt?: string;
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
  /** 目标音乐模型 id（决定提示词格式：ACE-Step=一句话流 tags；MiniMax=结构化 caption） */
  targetModel?: string;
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
  /** 音乐时长（秒）——ACE-Step 建议 60（时长越长尾部越易退化） */
  duration?: number;
  /** 随机种子（重试换 seed = 换一版，官方推荐方式） */
  seed?: number;
  /** 目标音乐模型 id（提示词体检按模型族分派） */
  targetModel?: string;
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
/**
 * 预览「生成音乐提示词」的请求文本
 *
 * 返回将发给文本模型的 system prompt（模板渲染后的全文），供弹窗顶部文本框展示与编辑；
 * 用户改完再提交时，把改后的文本作为 customPrompt 传回即可改写本次生成。
 */
export async function previewMusicPromptApi(
  body: GenerateMusicPromptsRequest,
): Promise<ApiResponse<{ requestText: string }>> {
  return apiRequest<ApiResponse<{ requestText: string }>>(
    buildUrl('/api/creator/music/prompt-preview'),
    {
      method: 'POST',
      body,
    },
  );
}

export async function generateMusicPromptsApi(
  body: GenerateMusicPromptsRequest,
): Promise<
  ApiResponse<{
    prompts: MusicPromptItem[];
    styleAxis: string;
    music: MusicDirection;
    /** 本次实际发给文本模型的请求文本（用户改写过的会原样回显） */
    requestText?: string;
  }>
> {
  return apiRequest<
    ApiResponse<{
    prompts: MusicPromptItem[];
    styleAxis: string;
    music: MusicDirection;
    /** 本次实际发给文本模型的请求文本（用户改写过的会原样回显） */
    requestText?: string;
  }>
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

/**
 * 音乐音频下载
 *
 * 音频在跨域资产域名上，`<a download>` 的文件名会被浏览器忽略 →
 * 走后端代理（Content-Disposition 决定文件名）。
 *
 * ⚠️ 必须走 buildUrl：生产环境配了 VITE_API_BASE_URL 时，
 *   手写相对路径会打到**前端源站** → 404（本文件其它接口都走 buildUrl）。
 *
 * @param audioUrl  原始音频地址（只取其 /uploads/ 路径部分）
 * @param filename 下载文件名（= 音乐类型名.ext）
 * @param inline   true 时返回音频流（前端 fetch 成 blob），false 时直接触发下载
 * @returns 下载地址；**null** = 该音频不是站点资产（data: URL / 直连 ComfyUI 地址）
 *   → 调用方要给出明确提示，而不是让后端返回 400「无效的音频路径」
 */
export function musicDownloadUrl(
  audioUrl: string,
  filename: string,
  inline = false,
): string | null {
  const pathname = musicAssetPath(audioUrl);
  if (!pathname) return null;
  const qs = new URLSearchParams({
    path: pathname,
    filename,
    ...(inline ? { inline: '1' } : {}),
  });
  return buildUrl(`/api/creator/music/download?${qs.toString()}`);
}

/**
 * 取音频的「站点资产相对路径」（后端下载代理只接受 /uploads/ 前缀）
 *
 * 返回 null = 不是站点资产：
 * - `data:` / `blob:` URL（本地数据，没有服务端路径）
 * - 直连 ComfyUI / 厂商对象存储的地址（路径不是 /uploads/...）
 *   → 这类地址走站内代理只会被后端 400 拒掉，前端要先提示用户。
 */
export function musicAssetPath(audioUrl: string): string | null {
  const raw = (audioUrl || '').trim();
  if (!raw) return null;
  if (/^(data|blob):/i.test(raw)) return null;
  let pathname = '';
  try {
    pathname = new URL(raw, window.location.origin).pathname;
  } catch {
    pathname = raw.startsWith('/') ? raw : '';
  }
  // 自定义域名可能带路径前缀（如 https://cdn.example.com/oss → /oss/uploads/...）
  // → 用「包含」判断，后端会负责剥掉域名前缀
  if (!pathname.includes('/uploads/')) return null;
  return pathname;
}

/**
 * 推断音频扩展名（**只看路径部分，不看 query**）
 *
 * 直连 ComfyUI 的地址形如 `.../view?filename=xxx.flac&type=output`，
 * 对整条 URL 跑扩展名正则会取到路径里的版本号（如 `.v2`）→ 扩展名错。
 */
export function musicFileExtension(audioUrl: string, fallback = 'flac'): string {
  let pathname = (audioUrl || '').trim();
  try {
    pathname = new URL(pathname, window.location.origin).pathname;
  } catch {
    pathname = pathname.split('?')[0];
  }
  const m = /\.([a-z0-9]{2,5})$/i.exec(pathname);
  return m ? m[1].toLowerCase() : fallback;
}

/**
 * 带鉴权取回音频二进制（fetch → blob）
 *
 * 为什么不能直接 `<a href>` 导航下载：后端下载接口受 MemberJwtGuard 保护，
 * **只有 Authorization 头缺失时**才回退读 member_token cookie →
 * cookie 缺失/过期时必然 401（而页面毫无提示）。
 * 这里显式带 `Authorization: Bearer <token>`，并用 credentials:'include' 兜底 cookie。
 */
export async function fetchMusicBlob(url: string): Promise<Blob> {
  const token = getAuthToken();
  const target = url.startsWith('http') ? url : buildUrl(url);
  const resp = await fetch(target, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    // cookie 兜底：扫码免登等只在 cookie 里有 token 的场景
    credentials: 'include',
  });
  if (!resp.ok) {
    let msg = `音频读取失败 HTTP ${resp.status}`;
    try {
      const text = await resp.text();
      const json = text ? JSON.parse(text) : null;
      if (json?.message) msg = json.message;
    } catch {
      /* ignore（非 JSON 错误体） */
    }
    throw new Error(msg);
  }
  return resp.blob();
}

/**
 * 触发浏览器下载（blob → objectURL → `<a download>` → 立刻 revoke）
 *
 * revoke 放在 click 之后立即执行：浏览器在 click 时已经把 blob 交给下载任务，
 * 延后 revoke 只会让 blob 在内存里多留一会儿。
 */
export function saveBlobAsFile(blob: Blob, filename: string): void {
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(href);
}

/**
 * 按 ComfyUI promptId 反查音乐产物（队列任务记录丢失时的兜底）
 *
 * 场景：ComfyUI 早已生成完成（用户能看到 prompt_id），但队列任务被清理 →
 * 轮询 404 → 弹窗卡 loading。本接口直接按 promptId 从 ComfyUI history 取回音频。
 */
export async function recoverMusicByPromptApi(params: {
  promptId: string;
  modelId?: string;
  projectId?: string;
}): Promise<ApiResponse<{ result: GeneratedMusic[] }>> {
  // ⚠️ apiRequest 内部会 JSON.stringify(body)，这里必须传**对象**，
  // 传 JSON 字符串会被二次编码 → 后端 400 "is not valid JSON"
  return apiRequest('/api/creator/music/recover-by-prompt', {
    method: 'POST',
    body: params,
  });
}

// ============ 深度思考流式生成音乐提示词（SSE） ============

/** 音乐提示词流事件 */
export type MusicPromptStreamEvent =
  | { type: 'reasoning'; delta: string }
  | { type: 'content'; delta: string }
  | {
      type: 'done';
      prompts: MusicPromptItem[];
      styleAxis?: string;
      music?: MusicDirection;
      /** 本次实际发给文本模型的请求文本 */
      requestText?: string;
    }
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
