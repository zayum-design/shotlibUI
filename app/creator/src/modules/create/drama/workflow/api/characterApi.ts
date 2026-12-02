/**
 * 角色图像生成 API
 */
import { buildUrl, apiRequest, API_ENDPOINTS } from '@/shared/config/api';
import type { ApiResponse } from './types';
import { useWorkflowStore } from '../stores/workflowStore';
import { useProjectStore } from '@/shared/stores/projectStore';

function getProjectId(): string | undefined {
  // workflow 页面取 workflowStore；instant 页面不设置 workflowStore，
  // 回退到共享 projectStore 的当前项目（避免上传路径 projectId 段落为 unknown）
  return (
    useWorkflowStore.getState().currentProjectId ??
    useProjectStore.getState().currentProjectId ??
    undefined
  );
}

// ============ 请求体构造（业务语义 body）============
// generateXxxApi 与 slice triggerPreview 共用这些纯函数，保证「预览 local = 真实提交」。
// 尺寸用业务语义 aspectRatio 直传（厂商层解析 size）；avatar 固定方形不携带尺寸字段。
// 注：generateXxxApi 保留原签名透传所有参数（含 aspectRatio/async/episodeNumber），
// 供 workflow slice 与 instant 模块共用；仅 body 构造下沉到 build 纯函数。

/**
 * 构建头像生成请求体（业务语义 body）。service 固定 2048x2048，不携带尺寸字段。
 * generateAvatarApi 与预览 triggerPreview 共用此函数。
 *
 * resolution：交付分辨率档位（业务语义 1k/2k/4k）。厂商按各自 model.json 的
 * 能力声明出图——支持 4K 的出 4K，不支持的自动降级到自身最高档；
 * 不传则走厂商默认档（非目标路径零改动）。
 */
export function buildGenerateAvatarRequestBody(
  avatarPrompt: string,
  model: string,
  globalPrompt?: string,
  preview?: boolean,
  async?: boolean,
  episodeNumber?: number,
  referenceAvatarUrl?: string,
  overwriteAssetId?: string,
  styleHint?: string,
  resolution?: string,
  /** 画风素材子分类系统提示词（头像段）：后端拼在角色描述之后、画风片段之前 */
  styleSystemPrompt?: string,
): any {
  return {
    avatarPrompt,
    model,
    globalPrompt,
    preview,
    async,
    projectId: getProjectId(),
    episodeNumber,
    referenceAvatarUrl,
    // 重新生成时携带旧资产 ID：新图覆盖写回同一存储地址（不产生新 URL）
    overwriteAssetId,
    // 画风提示词（纯风格词）：后端拼在模板段之后、角色描述之前
    styleHint,
    // 交付分辨率档位（4k）
    resolution,
    // 头像恒为 1:1（正方形大头照）：与后端一致，预览体与真实提交同口径。
    // ⚠️ 不声明的话，厂商层在「清空宽高改走画幅基准表」的分支里会回落默认 16:9
    //   ⇒ 单独生成的头像出成横图（批量 1:1 / 单个 16:9 的根因）。
    aspectRatio: '1:1',
    // 画风素材子分类系统提示词（头像段：画风相关的头饰/耳饰/帽冠）
    styleSystemPrompt,
  };
}

/**
 * 构建角色全身照/三视图请求体（业务语义 body）。尺寸由 aspectRatio 派生。
 * generateCharacterViewsApi 与预览 triggerPreview 共用此函数。
 */
export function buildGenerateCharacterViewsRequestBody(
  model: string,
  referenceAvatarUrl: string | undefined,
  globalPrompt: string | undefined,
  imagePrompt: string | undefined,
  aspectRatio: string | undefined,
  preview?: boolean,
  async?: boolean,
  episodeNumber?: number,
  styleHint?: string,
  /** 画风素材子分类系统提示词（形象照多视图段） */
  styleSystemPrompt?: string,
  /** 交付分辨率档位（业务语义 2k/4k）：厂商按能力声明出图，不支持的自动降级 */
  resolution?: string,
  /** 角色设定图版式（avatar_expressions）：后端开关（env CHARACTER_SHEET_REF）开启时携带 */
  sheetLayout?: string,
): any {
  return {
    model,
    referenceAvatarUrl,
    globalPrompt,
    imagePrompt,
    aspectRatio,
    preview,
    async,
    projectId: getProjectId(),
    episodeNumber,
    // 画风提示词（纯风格词）：后端拼在模板段之后、角色描述之前
    styleHint,
    // 画风素材子分类系统提示词（形象照多视图段：年代服饰/鞋履/手上饰物）
    styleSystemPrompt,
    // 交付分辨率档位（2k/4k）
    resolution,
    // 角色设定图版式（后端无参考头像时自动回退经典版式，响应回传实际版式）
    sheetLayout,
  };
}

/**
 * 构建重新生成单张全身照请求体（业务语义 body）。尺寸由 aspectRatio 派生。
 * regenerateViewApi 与预览 triggerPreview 共用此函数。
 */
export function buildRegenerateViewRequestBody(
  index: number,
  model: string,
  globalPrompt: string | undefined,
  aspectRatio: string | undefined,
  preview?: boolean,
  async?: boolean,
  episodeNumber?: number,
  overwriteAssetId?: string,
  styleHint?: string,
  imagePrompt?: string,
  /** 画风素材子分类系统提示词（形象照多视图段） */
  styleSystemPrompt?: string,
  /** 交付分辨率档位（业务语义 2k/4k） */
  resolution?: string,
  /** 参考头像 URL（设定图版式重新生成的左栏头像复现来源） */
  referenceAvatarUrl?: string,
  /** 角色设定图版式（avatar_expressions）：后端开关（env CHARACTER_SHEET_REF）开启时携带 */
  sheetLayout?: string,
): any {
  return {
    index,
    model,
    globalPrompt,
    aspectRatio,
    preview,
    async,
    projectId: getProjectId(),
    episodeNumber,
    // 重新生成时携带旧资产 ID：新图覆盖写回同一存储地址（不产生新 URL）
    overwriteAssetId,
    // 画风锚（step1 画风，2026-11-21 复审 M2）：后端用它判定渲染方式（动漫/写实）
    // 并把画风片段置尾 ⇒ 漏传 ⇒ 动漫项目「重新生成」出真人写实图（与首次生成两种画风）
    styleHint,
    // 用户描述（槽位 prompt）：此前完全没传 ⇒ 重生成只剩「模板 + globalPrompt」，
    // 角色外观/服装信息全丢
    imagePrompt,
    // 画风素材子分类系统提示词（形象照多视图段）
    styleSystemPrompt,
    // 交付分辨率档位（2k/4k）
    resolution,
    // 设定图版式 + 参考头像（后端无参考头像时回退经典版式，响应回传实际版式）
    referenceAvatarUrl,
    sheetLayout,
  };
}

/**
 * 构建扩图请求体（业务语义 body）。尺寸由 aspectRatio 派生。
 * expandCharacterViewApi 与预览 triggerPreview 共用此函数。
 */
export function buildExpandCharacterViewRequestBody(
  referenceImageUrl: string,
  model: string,
  globalPrompt: string | undefined,
  expandPrompt: string | undefined,
  aspectRatio: string | undefined,
  preview?: boolean,
  async?: boolean,
  episodeNumber?: number,
): any {
  return {
    model,
    referenceImageUrl,
    globalPrompt,
    expandPrompt,
    aspectRatio,
    preview,
    async,
    projectId: getProjectId(),
    episodeNumber,
  };
}

/**
 * 构建形象照请求体（业务语义 body）。透传 request 字段并补 projectId。
 * generateCharacterPortraitApi 与预览 triggerPreview 共用此函数。
 */
export function buildGenerateCharacterPortraitRequestBody(
  request: GenerateCharacterPortraitRequest & { episodeNumber?: number },
): any {
  return { ...request, projectId: getProjectId() };
}

export interface GenerateAvatarRequest {
  characterId: string;
  avatarPrompt: string;
  model?: string;
  globalPrompt?: string;
}

export interface GenerateAvatarResponse {
  avatarUrls: string[];
  avatarAssetIds?: string[];
}

/**
 * POST /api/creator/character/{id}/avatar
 * 生成角色头像
 */
export async function generateAvatarApi(
  characterId: string,
  avatarPrompt: string,
  model: string = 'SDXL',
  globalPrompt?: string,
  timeout?: number,
  preview?: boolean,
  async?: boolean,
  episodeNumber?: number,
  referenceAvatarUrl?: string,
  overwriteAssetId?: string,
  styleHint?: string,
  /** 交付分辨率档位（业务语义 2k/4k） */
  resolution?: string,
  /** 画风素材子分类系统提示词（头像段） */
  styleSystemPrompt?: string,
): Promise<ApiResponse<GenerateAvatarResponse>> {
  const url = buildUrl(API_ENDPOINTS.CHARACTER_AVATAR, { id: characterId });

  return apiRequest<ApiResponse<GenerateAvatarResponse>>(url, {
    method: 'POST',
    body: buildGenerateAvatarRequestBody(avatarPrompt, model, globalPrompt, preview, async, episodeNumber, referenceAvatarUrl, overwriteAssetId, styleHint, resolution, styleSystemPrompt),
    timeout,
  });
}

export interface GenerateCharacterViewsRequest {
  views?: Array<{
    type?: string;
    prompt?: string;
  }>;  // 已废弃，保留兼容性
  model?: string;
  referenceAvatarUrl?: string;
  globalPrompt?: string;
}

export interface GenerateCharacterViewsResponse {
  fullBodyUrls: string[];  // 全身照URL（现改为1张）
  fullBodyAssetIds?: string[];
  /** 实际产出的设定图版式（avatar_expressions）：仅新版式生效时返回，前端据此打 sheetAssetId 标记 */
  sheetLayout?: string;
}

/**
 * POST /api/creator/character/{id}/views
 * 生成角色全身照
 */
export async function generateCharacterViewsApi(
  characterId: string,
  model: string = 'SDXL',
  referenceAvatarUrl?: string,
  globalPrompt?: string,
  imagePrompt?: string,
  aspectRatio?: string,
  timeout?: number,
  preview?: boolean,
  async?: boolean,
  episodeNumber?: number,
  styleHint?: string,
  /** 画风素材子分类系统提示词（形象照多视图段） */
  styleSystemPrompt?: string,
  /** 交付分辨率档位（业务语义 2k/4k） */
  resolution?: string,
  /** 角色设定图版式（avatar_expressions）：后端开关（env CHARACTER_SHEET_REF）开启时携带 */
  sheetLayout?: string,
): Promise<ApiResponse<GenerateCharacterViewsResponse>> {
  const url = buildUrl(API_ENDPOINTS.CHARACTER_VIEWS, { id: characterId });

  return apiRequest<ApiResponse<GenerateCharacterViewsResponse>>(url, {
    method: 'POST',
    body: buildGenerateCharacterViewsRequestBody(model, referenceAvatarUrl, globalPrompt, imagePrompt, aspectRatio, preview, async, episodeNumber, styleHint, styleSystemPrompt, resolution, sheetLayout),
    timeout,
  });
}

export interface RegenerateViewRequest {
  index: number;
  model?: string;
  globalPrompt?: string;
}

export interface RegenerateViewResponse {
  imageUrl: string;
  imageAssetId?: string;
  index: number;
  /** 实际产出的设定图版式（avatar_expressions）：仅新版式生效时返回，前端据此打 sheetAssetId 标记 */
  sheetLayout?: string;
}

/**
 * POST /api/creator/character/{characterId}/fullbody/{index}
 * 重新生成单个全身照
 */
export async function regenerateViewApi(
  characterId: string,
  index: number,
  model: string = 'SDXL',
  globalPrompt?: string,
  aspectRatio?: string,
  preview?: boolean,
  async?: boolean,
  episodeNumber?: number,
  overwriteAssetId?: string,
  styleHint?: string,
  imagePrompt?: string,
  /** 画风素材子分类系统提示词（形象照多视图段） */
  styleSystemPrompt?: string,
  /** 交付分辨率档位（业务语义 2k/4k） */
  resolution?: string,
  /** 参考头像 URL（设定图版式重新生成的左栏头像复现来源） */
  referenceAvatarUrl?: string,
  /** 角色设定图版式（avatar_expressions） */
  sheetLayout?: string,
): Promise<ApiResponse<RegenerateViewResponse>> {
  const url = buildUrl(API_ENDPOINTS.CHARACTER_VIEW_REGENERATE, {
    characterId,
    viewType: String(index),  // 保持兼容性，使用viewType参数传递index
  });

  return apiRequest<ApiResponse<RegenerateViewResponse>>(url, {
    method: 'POST',
    body: buildRegenerateViewRequestBody(index, model, globalPrompt, aspectRatio, preview, async, episodeNumber, overwriteAssetId, styleHint, imagePrompt, styleSystemPrompt, resolution, referenceAvatarUrl, sheetLayout),
  });
}

export interface ExpandCharacterViewRequest {
  model?: string;
  referenceImageUrl: string;
  globalPrompt?: string;
  expandPrompt?: string;
}

export interface ExpandCharacterViewResponse {
  imageUrl: string;
}

/**
 * POST /api/creator/character/{id}/expand-view
 * 基于当前多视图扩图生成新的全身照
 */
export async function expandCharacterViewApi(
  characterId: string,
  referenceImageUrl: string,
  model: string = 'SDXL',
  globalPrompt?: string,
  expandPrompt?: string,
  aspectRatio?: string,
  preview?: boolean,
  async?: boolean,
  // 关键修复：扩图产物属于项目级资产（episode_number=0），跨集统一
  episodeNumber: number = 0,
  /** 交付分辨率档位（业务语义 1k/2k/4k）：厂商按能力声明出图，不支持的自动降级 */
  resolution?: string,
): Promise<ApiResponse<ExpandCharacterViewResponse>> {
  const url = buildUrl(API_ENDPOINTS.CHARACTER_EXPAND_VIEW, { id: characterId });

  return apiRequest<ApiResponse<ExpandCharacterViewResponse>>(url, {
    method: 'POST',
    body: buildExpandCharacterViewRequestBody(referenceImageUrl, model, globalPrompt, expandPrompt, aspectRatio, preview, async, episodeNumber),
  });
}

export interface GenerateCharacterPortraitRequest {
  avatarUrl: string;
  portraitPrompt: string;
  model?: string;
  count?: number;
  globalPrompt?: string;
  /** 画风提示词（纯风格词）：后端拼在模板段之后、角色描述之前 */
  styleHint?: string;
  /** 画风素材子分类系统提示词（形象照多视图段：年代服饰/鞋履/手上饰物） */
  styleSystemPrompt?: string;
  aspectRatio?: string;
  /** 交付分辨率档位（业务语义 1k/2k/4k）：厂商按能力声明出图，不支持的自动降级 */
  resolution?: string;
  preview?: boolean;
  async?: boolean;
  /** 重新生成时携带旧资产 ID：新图覆盖写回同一存储地址（不产生新 URL） */
  overwriteAssetId?: string;
  /** 角色设定图版式（avatar_expressions）：后端开关（env CHARACTER_SHEET_REF）开启时携带 */
  sheetLayout?: string;
}

export interface GenerateCharacterPortraitResponse {
  success: boolean;
  data?: {
    portraitUrls: string[];
    portraitAssetIds?: string[];
    /** 与 portraitUrls 下标对齐的实际产出版式（avatar_expressions）：仅新版式生效时返回 */
    portraitSheetLayouts?: string[];
  };
  message?: string;
  error?: string;
}

/**
 * POST /api/creator/character/{id}/portrait
 * 生成短剧角色形象图（基于头像参考图）
 */
export async function generateCharacterPortraitApi(
  characterId: string,
  request: GenerateCharacterPortraitRequest & {
    episodeNumber?: number;
    overwriteAssetId?: string;
  },
): Promise<GenerateCharacterPortraitResponse> {
  const url = buildUrl(API_ENDPOINTS.CHARACTER_PORTRAIT, { id: characterId });
  return apiRequest<GenerateCharacterPortraitResponse>(url, {
    method: 'POST',
    body: buildGenerateCharacterPortraitRequestBody(request),
    timeout: 300000,
  });
}

export interface VoiceDesignRequest {
  speakerId: string;
  text: string;
  voicePrompt?: string;
  language?: number;
}

export interface VoiceDesignResult {
  success: boolean;
  speakerId?: string;
  demoAudioUrl?: string;
  status?: number;
  availableTrainingTimes?: number;
  error?: string;
}

export interface VoiceDesignResponse {
  success: boolean;
  data: VoiceDesignResult;
  message?: string;
}

/**
 * POST /api/creator/voice/design
 * 音色设计：基于 speaker_id 和提示词生成角色音色
 */
export async function designVoiceApi(request: VoiceDesignRequest): Promise<VoiceDesignResponse> {
  return apiRequest<VoiceDesignResponse>(API_ENDPOINTS.VOICE_DESIGN, {
    method: 'POST',
    body: request,
    timeout: 60000,
  });
}

// ============ TTS 语音合成 API ============

export interface TTSVoiceItem {
  speaker_id: string;
  name: string;
  category: string;
  language: string;
  dialect: string;
  features: string;
  gender: string;
}

export interface TTSVoicesResponse {
  success: boolean;
  data: {
    version: string;
    model: string;
    voices: TTSVoiceItem[];
  };
}

/**
 * GET /api/creator/tts/voices
 * 获取 TTS 音色列表
 */
export async function getTTSVoicesApi(category?: string, language?: string): Promise<TTSVoicesResponse> {
  const params = new URLSearchParams();
  if (category) params.append('category', category);
  if (language) params.append('language', language);
  const query = params.toString();
  const url = `/api/creator/tts/voices${query ? `?${query}` : ''}`;
  return apiRequest<TTSVoicesResponse>(url, {
    method: 'GET',
    timeout: 30000,
  });
}

/**
 * 构建 TTS 预览音频 URL
 */
export function getTTSPreviewUrl(speakerId: string): string {
  return buildUrl(`/api/creator/tts/preview/${encodeURIComponent(speakerId)}`);
}

export interface TTSGenerateRequest {
  speakerId: string;
  text: string;
  format?: string;
  sampleRate?: number;
}

export interface TTSGenerateResponse {
  success: boolean;
  data?: {
    audioBase64: string;
    format: string;
    usage?: any;
  };
  error?: string;
}

/**
 * POST /api/creator/tts/generate
 * 为指定文本和音色生成 TTS 音频
 */
export async function generateTTSApi(request: TTSGenerateRequest): Promise<TTSGenerateResponse> {
  return apiRequest<TTSGenerateResponse>('/api/creator/tts/generate', {
    method: 'POST',
    body: request,
    timeout: 120000,
  });
}

// ============ 整段对白生成 API（Doubao-音频生成-1.0） ============

export interface GenerateDialogueRequest {
  /** 完整剧本式提示词：开头为各角色声音定义（参考音频角色用 @音频N 引用），随后逐句对白 */
  scriptPrompt: string;
  /** 参考音频 Base64 列表（最多 3 条，仅用户自上传音频），与 @音频N 编号顺序对应 */
  referenceAudios?: string[];
  format?: string;
}

/**
 * POST /api/creator/tts/generate-dialogue
 * 将完整剧本式提示词一次性交给 Doubao-音频生成-1.0 生成整段多角色对白音频（单次最长 120 秒）
 */
export async function generateDialogueAudioApi(
  request: GenerateDialogueRequest,
): Promise<TTSGenerateResponse> {
  return apiRequest<TTSGenerateResponse>('/api/creator/tts/generate-dialogue', {
    method: 'POST',
    body: request,
    timeout: 300000,
  });
}

// ============ 角色音色提示词 AI 生成 API ============

export interface VoicePromptInput {
  name: string;
  gender?: string;
  description?: string;
  sampleLines?: string[];
}

export interface VoicePromptResult {
  name: string;
  voicePrompt: string;
  sampleLine: string;
}

export interface GenerateVoicePromptsResponse {
  success: boolean;
  data?: {
    prompts: VoicePromptResult[];
  };
  error?: string;
}

/**
 * POST /api/creator/script/voice-prompts
 * 将角色设定与剧情梗概交给文本模型，返回官方格式的声音描述与示例台词（参考音频生成用）
 */
export async function generateVoicePromptsApi(
  characters: VoicePromptInput[],
  model?: string,
  summary?: string,
): Promise<GenerateVoicePromptsResponse> {
  return apiRequest<GenerateVoicePromptsResponse>('/api/creator/script/voice-prompts', {
    method: 'POST',
    body: { characters, model, summary },
    timeout: 300000,
  });
}
