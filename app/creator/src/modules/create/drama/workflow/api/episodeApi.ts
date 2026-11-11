/**
 * 片段生成、视频生成、首帧/尾帧 API
 */
import type { Character, Scene, Episode, Prop } from '@/shared/types/index';
import { buildUrl, apiRequest, loggedFetch, API_ENDPOINTS } from '@/shared/config/api';
import type { ApiResponse } from './types';
import { consumeSseStream } from './scriptApi';
import { filterCharacterPortraitsByEpisode, getCurrentProjectAspectRatio } from '../utils/workflowUtils';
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

export interface GenerateEpisodesRequest {
  script: string;
  characters: Character[];
  scenes: Scene[];
  model?: string;
}

export interface GenerateEpisodesResponse {
  episodes: Episode[];
}

/**
 * 从 workflowStore 提取当前分集的事件分桶文本（事件密度防火墙）。
 * 无纲要数据时返回 undefined，后端模板条件块自动移除。
 */
function buildEpisodeOutlineText(episodeNumber?: number): string | undefined {
  const outlines = useWorkflowStore.getState().episodeOutlines;
  if (!Array.isArray(outlines) || outlines.length === 0) return undefined;
  const outline =
    outlines.find((o) => o.episodeNumber === episodeNumber) ?? outlines[0];
  const buckets = outline?.eventBuckets;
  if (!buckets) return undefined;
  const lines: string[] = [];
  const push = (label: string, items?: string[]) => {
    if (Array.isArray(items) && items.length > 0) {
      lines.push(`${label}:`);
      items.forEach((e) => lines.push(`- ${e}`));
    }
  };
  push('thisEpisode（本集可演事件）', buckets.thisEpisode);
  push('reservedForLater（留待后续集，只可埋伏笔不得揭晓）', buckets.reservedForLater);
  push('doNotShowYet（连暗示都不允许）', buckets.doNotShowYet);
  return lines.length > 0 ? lines.join('\n') : undefined;
}

/**
 * 构建 LLM 资产清单（整集生成与单片段按简介重新生成共用）：
 * 1. 可选 activeIds 过滤（单片段重生成按当前分集 activeCharacterIds/activeSceneIds/activePropIds
 *    收窄清单，避免 LLM 引用其它分集资产；active 为空时回退全量）
 * 2. 按分集过滤形象照，避免引用其他分集的形象照
 * 3. 字段过滤（对齐后端 DTO）+形象照名附加进 description 供 AI 标注
 */
export function buildEpisodeAssetPayloads(
  characters: Character[],
  scenes: Scene[],
  props: Prop[] | undefined,
  episodeNumber: number | undefined,
  activeIds?: { characterIds?: string[]; sceneIds?: string[]; propIds?: string[] },
) {
  const characterSource =
    activeIds?.characterIds?.length
      ? characters.filter((c) => activeIds.characterIds!.includes(c.id))
      : characters;
  const sceneSource =
    activeIds?.sceneIds?.length
      ? scenes.filter((s) => activeIds.sceneIds!.includes(s.id))
      : scenes;
  const propSource =
    activeIds?.propIds?.length
      ? (props || []).filter((p) => activeIds.propIds!.includes(p.id))
      : (props || []);

  // 按分集过滤形象照，避免片段生成时引用其他分集的形象照
  const episodeCharacters = episodeNumber !== undefined
    ? filterCharacterPortraitsByEpisode(characterSource, episodeNumber)
    : characterSource;

  // 过滤字段，只保留后端 DTO 中定义的属性，避免 400 Bad Request
  const filteredCharacters = episodeCharacters.map((c) => {
    // 收集角色的形象照名称，附加到 description 中供 AI 参考；
    // 无形象照的角色回退「多视图」托底照——凡出镜角色必须有照可标，
    // LLM 按清单名标注【形象照:多视图】，解析层按名字回退 multiViewImages
    const portraitNames = (c.fullBodyImages || [])
      .filter((img: any) => img?.name && img?.imageUrl)
      .map((img: any) => img.name);
    const hasPortrait = portraitNames.length > 0;
    if (!hasPortrait && (c.multiViewImages || []).some((img: any) => img?.imageUrl)) {
      portraitNames.push('多视图');
    }
    const portraitInfo = portraitNames.length > 0
      ? `\n可用形象照: ${portraitNames.join('、')}${hasPortrait ? '' : '(多视图托底)'}`
      : '';
    return {
      id: c.id,
      name: c.name,
      description: (c.description || '') + portraitInfo,
      // 年龄信息：帮助片段生成区分年龄阶段拆分角色
      age: c.age != null ? String(c.age) : undefined,
      avatarUrl: c.avatarImages?.[c.currentAvatarIndex || 0]?.imageUrl,
      fullBodyUrl: c.multiViewImages?.[0]?.imageUrl,
    };
  });

  const filteredScenes = sceneSource.map((s) => ({
    id: s.id,
    name: s.name,
    description: s.description,
    imageUrl: s.imageUrls?.[0],
  }));

  // 道具清单：分镜提示词通过【道具:名】标记引用，图片 URL 供参考图关联
  const filteredProps = propSource.map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    imageUrl: p.resolvedImageUrls?.[0] || p.imageUrls?.[0],
  }));

  return { filteredCharacters, filteredScenes, filteredProps };
}

/**
 * 构建片段生成请求体（队列/同步与流式深度思考端点共用）：
 * 分集过滤形象照、字段过滤（对齐后端 DTO）、事件分桶、时长上限
 *
 * ⚠ 「请求预览」也必须复用本函数（2026-11-06）：预览此前手搓了一份最小字段集，
 * 漏掉 artStyle/subStyle/agentType 与 aspectRatio → 预览渲染出的 systemPrompt
 * 缺「视觉风格契约」「画幅镜头合同」两个条件块，用户看预览会误以为合同没生效。
 */
export function buildGenerateEpisodesBody(
  script: string,
  characters: Character[],
  scenes: Scene[],
  model: string,
  preview: boolean | undefined,
  asyncMode: boolean | undefined,
  episodeNumber: number | undefined,
  maxEpisodeDuration: number | undefined,
  props: Prop[] | undefined,
  creationMode?: string,
) {
  const { filteredCharacters, filteredScenes, filteredProps } =
    buildEpisodeAssetPayloads(characters, scenes, props, episodeNumber);

  return {
    script,
    characters: filteredCharacters,
    scenes: filteredScenes,
    props: filteredProps,
    model,
    preview,
    async: asyncMode,
    projectId: getProjectId(),
    // 分集号：后端据此注入上集结尾状态（连续性锚点）
    episodeNumber,
    // 事件分桶：事件密度防火墙，防止提前表演未来情节
    episodeOutline: buildEpisodeOutlineText(episodeNumber),
    // 片段时长上限(秒):15 或 30,30s 仅长片段模型(如 seedance2.5)支持
    maxEpisodeDuration,
    // 创作模式（项目级，step1 选择）：后端据此注入片段分解的模式叠加层（drama/story/mood）
    creationMode,
    // 剧本类型（项目级，step1 选择）：后端据此注入片段分解的题材指引块
    // （不同题材 → 不同分镜：爽点/必备元素/节奏悬念/禁忌）。与创作模式同源取 store。
    genre: useWorkflowStore.getState().genre || undefined,
    // 风格三要素（step1 选择，项目级）：后端解析为视觉风格契约 styleGuide 注入片段分解系统提示词
    agentType: useWorkflowStore.getState().agentType || undefined,
    subStyle: useWorkflowStore.getState().subStyle || undefined,
    artStyle: useWorkflowStore.getState().artStyle || undefined,
    // 项目画幅（2026-11-06 画幅镜头合同）：后端按画幅注入画幅镜头合同，
    // 让分镜的构图/运镜符合该画幅。**必须与视频提交用的 ratio 同源**
    // （那边用的是同一个 getCurrentProjectAspectRatio()），否则分镜与成片画幅不一致
    aspectRatio: getCurrentProjectAspectRatio(),
  };
}

/** 按片段简介重新生成分镜的请求体(由 store 组装) */
export interface RegenerateEpisodeShotsApiBody {
  model?: string;
  /** true=进 AI 队列（任务面板可见进度，前端轮询结果）；缺省=同步（保留兼容） */
  async?: boolean;
  title?: string;
  description: string;
  episodeIndex: number;
  characters?: any[];
  scenes?: any[];
  props?: any[];
  episodeNumber?: number;
  episodeOutline?: string;
  maxEpisodeDuration?: number;
  creationMode?: string;
  /** 剧本类型 id（项目级）：注入单片段重生成提示词的题材指引块，与整集生成同源 */
  genre?: string;
  agentType?: string;
  subStyle?: string;
  artStyle?: string;
  /** 项目画幅（9:16 / 16:9 / 1:1 / 21:9）：后端按画幅注入画幅镜头合同 */
  aspectRatio?: string;
  anchorPrevious?: string;
  anchorNext?: string;
}

export interface RegenerateEpisodeShotsResponse {
  episode: any;
  truncated?: boolean;
  repairStrategy?: string;
  /** async=true 队列模式:后端返回 { jobId, status:'queued' },前端轮询 job 完成后取 episode */
  jobId?: string;
  status?: string;
}

/** 分镜重生成流事件：done 携带单片段 episode（与 EpisodeStreamEvent 同构） */
export type ShotsRegenerationStreamEvent =
  | { type: 'reasoning'; delta: string }
  | { type: 'content'; delta: string }
  | { type: 'done'; episode: any; truncated?: boolean; repairStrategy?: string }
  | { type: 'error'; message: string };

/**
 * POST /api/creator/episode/regenerate-shots-stream（SSE）
 * 深度思考模型流式重新生成分镜：思考过程逐事件下发，done 携带 episode
 */
export async function regenerateEpisodeShotsStreamApi(
  body: RegenerateEpisodeShotsApiBody,
  handlers: { onEvent: (ev: ShotsRegenerationStreamEvent) => void; onDone?: () => void; onError?: (err: Error) => void },
): Promise<void> {
  try {
    const res = await loggedFetch(buildUrl(API_ENDPOINTS.EPISODE_REGENERATE_SHOTS_STREAM), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, projectId: getProjectId() }),
    });
    if (!res.ok) {
      handlers.onError?.(new Error(`请求失败: ${res.status}`));
      return;
    }
    await consumeSseStream(res, (ev) => handlers.onEvent(ev as ShotsRegenerationStreamEvent), handlers.onDone);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      handlers.onDone?.();
      return;
    }
    handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
  }
}

/**
 * POST /api/creator/episode/regenerate-shots
 * 单片段按新简介重新生成分镜提示词(Step4 片段卡片「重新生成分镜提示词」按钮)
 */
export async function regenerateEpisodeShotsApi(
  body: RegenerateEpisodeShotsApiBody,
): Promise<ApiResponse<RegenerateEpisodeShotsResponse>> {
  const url = buildUrl(API_ENDPOINTS.EPISODE_REGENERATE_SHOTS);
  return apiRequest<ApiResponse<RegenerateEpisodeShotsResponse>>(url, {
    method: 'POST',
    // 与整集生成同量级(单片段约 1 分钟内),同步 10 分钟兜底
    timeout: 10 * 60 * 1000,
    body: { ...body, projectId: getProjectId() },
  });
}

/** 一句话故事描述生成片段简介的请求体(Step4 片段卡片「生成简介」弹窗组装) */
export interface GenerateEpisodeSynopsisApiBody {
  model?: string;
  /** 一句话故事描述(唯一剧情来源) */
  idea: string;
  /** 角色清单(按当前分集 activeCharacterIds 过滤;id/name 必填——后端 DTO id 为必填字段) */
  characters?: Array<{ id: string; name: string; description?: string; age?: string }>;
  /** 场景清单(按当前分集 activeSceneIds 过滤;id/name 必填——后端 DTO id 为必填字段) */
  scenes?: Array<{ id: string; name: string; description?: string }>;
}

/**
 * POST /api/creator/episode/generate-synopsis
 * 一句话故事描述 → 80-150字片段简介(同步轻量纯文本任务,结果预览后回填简介)
 */
export async function generateEpisodeSynopsisApi(
  body: GenerateEpisodeSynopsisApiBody,
): Promise<ApiResponse<{ synopsis: string }>> {
  const url = buildUrl(API_ENDPOINTS.EPISODE_GENERATE_SYNOPSIS);
  return apiRequest<ApiResponse<{ synopsis: string }>>(url, {
    method: 'POST',
    // 与 regenerate-shots 同量级兜底(推理模型的思考过程也计入输出预算,可能拖长)
    timeout: 10 * 60 * 1000,
    body: { ...body, projectId: getProjectId() },
  });
}

/**
 * POST /api/creator/episode/generate
 * 根据剧本和角色生成片段
 */
export async function generateEpisodesApi(
  script: string,
  characters: Character[],
  scenes: Scene[],
  model: string = 'deepseek',
  preview?: boolean,
  async?: boolean,
  episodeNumber?: number,
  maxEpisodeDuration?: number,
  props?: Prop[],
  creationMode?: string,
): Promise<ApiResponse<GenerateEpisodesResponse>> {
  const url = buildUrl(API_ENDPOINTS.EPISODE_GENERATE);

  return apiRequest<ApiResponse<GenerateEpisodesResponse>>(url, {
    method: 'POST',
    // 整集片段生成耗时常超过默认 180s（不使用深度思考时无 SSE 保活），放宽到 10 分钟
    timeout: 10 * 60 * 1000,
    body: buildGenerateEpisodesBody(script, characters, scenes, model, preview, async, episodeNumber, maxEpisodeDuration, props, creationMode),
  });
}

// ============ 流式生成片段 API（深度思考模型专用，SSE） ============

/** 片段生成流事件：done 携带解析补全好的 episodes 数组（truncated=输出截断经修复的部分结构标记） */
export type EpisodeStreamEvent =
  | { type: 'reasoning'; delta: string }
  | { type: 'content'; delta: string }
  | { type: 'done'; episodes: any[]; truncated?: boolean; repairStrategy?: string }
  | { type: 'error'; message: string };

/**
 * POST /api/creator/episode/generate-stream（SSE）
 * 深度思考模型流式生成片段：思考过程（节拍覆盖/提示词一致性/资产引用/时长自检）逐事件下发
 */
export async function generateEpisodesStreamApi(
  script: string,
  characters: Character[],
  scenes: Scene[],
  model: string,
  episodeNumber: number | undefined,
  maxEpisodeDuration: number | undefined,
  props: Prop[] | undefined,
  handlers: { onEvent: (ev: EpisodeStreamEvent) => void; onDone?: () => void; onError?: (err: Error) => void },
  creationMode?: string,
): Promise<void> {
  try {
    const body = buildGenerateEpisodesBody(script, characters, scenes, model, undefined, undefined, episodeNumber, maxEpisodeDuration, props, creationMode);
    const res = await loggedFetch('/api/creator/episode/generate-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      source: 'episode-generate-stream',
      skipResponseBody: true,
      // SSE 长流：kimi-k3 大继承提示词深度思考生成实测可超 20 分钟，须大于后端 2400s 总上限，
      // 否则 AbortController 会掐断流（表现为思考行中途消失/误报未生成分段）
      timeout: 2700000,
    });
    await consumeSseStream(res, (ev) => handlers.onEvent(ev as EpisodeStreamEvent), handlers.onDone);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      handlers.onDone?.();
      return;
    }
    handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
  }
}

// ============ 片段视频生成 API ============

export interface VideoAssetNamingContext {
  episodeNumber?: number;
  episodeIndex?: number;
}

export interface GenerateEpisodeVideoRequest extends VideoAssetNamingContext {
  videoPrompt: string;
  model?: string;
}

export interface GenerateEpisodeVideoResponse {
  videoUrl: string;
  videoUrls?: string[];
  taskId?: string;
}

export interface GenerateEpisodeVideoWithFramesRequest extends VideoAssetNamingContext {
  videoPrompt: string;
  firstFrameUrl: string;
  lastFrameUrl: string;
  model?: string;
  generateAudio?: boolean;
  ratio?: string;
  duration?: number;
  resolution?: string;
  frames?: number;
  seed?: number;
  cameraFixed?: boolean;
  serviceTier?: string;
  executionExpiresAfter?: number;
  returnLastFrame?: boolean;
  callbackUrl?: string;
  safetyIdentifier?: string;
  draft?: boolean;
  draftTaskId?: string;
  tools?: Array<{ type: string; [key: string]: any }>;
  referenceVideos?: string[];
  referenceAudios?: string[];
}

export interface GenerateEpisodeVideoWithFramesResponse {
  videoUrl: string;
  videoUrls?: string[];
  taskId?: string;
}

export interface GenerateEpisodeVideoWithReferencesRequest extends VideoAssetNamingContext {
  videoPrompt: string;
  referenceImageUrls: string[];
  model?: string;
  ratio?: string;
  duration?: number;
  resolution?: string;
  frames?: number;
  seed?: number;
  cameraFixed?: boolean;
  serviceTier?: string;
  executionExpiresAfter?: number;
  returnLastFrame?: boolean;
  callbackUrl?: string;
  safetyIdentifier?: string;
  draft?: boolean;
  draftTaskId?: string;
  tools?: Array<{ type: string; [key: string]: any }>;
  referenceVideos?: string[];
  referenceAudios?: string[];
  /** 音频与图片的映射关系：key 为图片URL，value 为对应音频URL（供 Aliyun wan2.7-r2v 绑定 reference_voice 用） */
  referenceAudioMap?: Record<string, string>;
  /** 第一个分镜的参考图URL（供 VolcEngine 全能参考模式首帧引导语用） */
  firstFrameUrl?: string;
  /** 最后一个分镜的参考图URL（供 VolcEngine 全能参考模式尾帧引导语用） */
  lastFrameUrl?: string;
  /**
   * 衍生尾帧后置拼接(H3 Context-IR 新契约):仅在 model.supports.context_ir 的模型上发送。
   * 尾帧图不混入 referenceImageUrls、提示词不含首帧引导语(IR 只吃片段基础态,缓存签名稳定);
   * 由 ComfyUI 适配器在 IR 返回后追加为参考数组最后一张并按分镜注入「首帧严格参考 <Picture N>」。
   */
  derivativeFirstFrames?: Array<{ shotIndex: number; imageUrl: string }>;
}

export interface GenerateEpisodeVideoWithReferencesResponse {
  videoUrl: string;
  videoUrls?: string[];
  taskId?: string;
}

// ============ 首帧/尾帧图片生成 API ============

export interface GenerateFrameImageRequest {
  prompt: string;
  model?: string;
  globalPrompt?: string;
  referenceImageUrl?: string;
  referenceImageUrls?: string[];
}

export interface GenerateFrameImageResponse {
  imageUrl: string;
  imageAssetId?: string;
  // 图片生成参数（prompt/type/modelId/steps/cfgScale/seed 等），落盘到 asset.data.metadata
  metadata?: Record<string, any>;
}

/**
 * POST /api/creator/episode/{id}/video
 * 生成片段视频
 */
export async function generateEpisodeVideoApi(
  episodeId: string,
  videoPrompt: string,
  model: string = 'SVD',
  duration: number = 5,
  preview?: boolean,
  async?: boolean,
  timeout?: number,
  ratio?: string,
  resolution?: string,
  namingContext?: VideoAssetNamingContext,
): Promise<ApiResponse<GenerateEpisodeVideoResponse>> {
  const url = buildUrl(API_ENDPOINTS.EPISODE_VIDEO, { id: episodeId });

  return apiRequest<ApiResponse<GenerateEpisodeVideoResponse>>(url, {
    method: 'POST',
    body: { videoPrompt, model, duration, ratio, resolution, ...namingContext, preview, async, projectId: getProjectId() },
    timeout,
  });
}

/**
 * POST /api/creator/episode/{id}/video-with-frames
 * 使用首尾帧生成片段视频
 */
export async function generateEpisodeVideoWithFramesApi(
  episodeId: string,
  videoPrompt: string,
  firstFrameUrl: string,
  lastFrameUrl?: string,
  model: string = '', // 空字符串由后端按 model.json 配置解析默认视频模型，禁止硬编码模型 ID
  generateAudio: boolean = true,
  ratio: string = 'adaptive',
  duration: number = 15,
  extraParams?: Omit<GenerateEpisodeVideoWithFramesRequest, 'videoPrompt' | 'firstFrameUrl' | 'lastFrameUrl' | 'model' | 'generateAudio' | 'ratio' | 'duration'>,
  async?: boolean,
  timeout?: number,
): Promise<ApiResponse<GenerateEpisodeVideoWithFramesResponse>> {
  const url = buildUrl(API_ENDPOINTS.EPISODE_VIDEO_WITH_FRAMES, { id: episodeId });

  const body: any = {
    videoPrompt,
    firstFrameUrl,
    model,
    generateAudio,
    ratio,
    duration,
    ...extraParams,
    async,
    projectId: getProjectId(),
  };
  if (lastFrameUrl) {
    body.lastFrameUrl = lastFrameUrl;
  }

  return apiRequest<ApiResponse<GenerateEpisodeVideoWithFramesResponse>>(url, {
    method: 'POST',
    body,
    timeout,
  });
}

/**
 * POST /api/creator/episode/{id}/video-with-references
 * 使用全能参考生成片段视频
 */
export async function generateEpisodeVideoWithReferencesApi(
  episodeId: string,
  videoPrompt: string,
  referenceImageUrls: string[],
  model: string = '', // 空字符串由后端按 model.json 配置解析默认视频模型，禁止硬编码模型 ID
  ratio: string = '16:9',
  duration: number = 15,
  extraParams?: Omit<GenerateEpisodeVideoWithReferencesRequest, 'videoPrompt' | 'referenceImageUrls' | 'model' | 'ratio' | 'duration'>,
  async?: boolean,
  timeout?: number,
): Promise<ApiResponse<GenerateEpisodeVideoWithReferencesResponse>> {
  const url = buildUrl(API_ENDPOINTS.EPISODE_VIDEO_WITH_REFERENCES, { id: episodeId });

  return apiRequest<ApiResponse<GenerateEpisodeVideoWithReferencesResponse>>(url, {
    method: 'POST',
    body: {
      videoPrompt,
      referenceImageUrls,
      model,
      ratio,
      duration,
      ...extraParams,
      async,
      projectId: getProjectId(),
    },
    timeout,
  });
}

// ============ 视频任务查询 API ============

/**
 * POST /api/creator/episode/{id}/minimaxh3-ir-preprocess
 * 预热片段的 H3 Context-IR 提示词优化(批量生成前置;不扣积分不建任务,失败无害)
 */
export async function preprocessMinimaxH3IrApi(
  episodeId: string,
  body: {
    videoPrompt: string;
    model?: string;
    duration?: number;
    ratio?: string;
    firstFrameUrl?: string;
    lastFrameUrl?: string;
    referenceImageUrls?: string[];
    /** 手动重新优化:跳过已有缓存,按当前完整参数强制重跑 */
    reprocess?: boolean;
  },
): Promise<ApiResponse<{ status: 'cached' | 'processing' | 'skipped' }>> {
  const url = buildUrl(API_ENDPOINTS.EPISODE_MINIMAXH3_IR_PREPROCESS, { id: episodeId });

  return apiRequest<ApiResponse<{ status: 'cached' | 'processing' | 'skipped' }>>(url, {
    method: 'POST',
    body: { ...body, projectId: getProjectId() },
  });
}

/**
 * GET /api/creator/episode/minimaxh3-ir/status?episodeIds=a,b,c
 * 批量查询片段 IR 状态(任务面板 IR 条目轮询): processing/irProcessed/error
 */
export async function fetchMinimaxH3IrStatusApi(
  episodeIds: string[],
): Promise<
  ApiResponse<Record<string, { processing: boolean; irProcessed: boolean; error?: string }>>
> {
  return apiRequest(`${API_ENDPOINTS.MINIMAXH3_IR_STATUS}?episodeIds=${episodeIds.join(',')}`, {
    method: 'GET',
  });
}

/**
 * POST /api/creator/episode/{id}/minimaxh3-ir-reset
 * 片段提示词修改后重置 H3 Context-IR 优化状态(下次生成重新优化)。幂等。
 * reprocess=true 时(任务历史「重新IR优化」):重置后立即后台重新优化并落库。
 */
export async function resetMinimaxH3IrApi(
  episodeId: string,
  reprocess?: { model?: string },
): Promise<ApiResponse<{ success: boolean }>> {
  const url = buildUrl(API_ENDPOINTS.EPISODE_MINIMAXH3_IR_RESET, { id: episodeId });

  return apiRequest<ApiResponse<{ success: boolean }>>(url, {
    method: 'POST',
    body: { reprocess: !!reprocess, model: reprocess?.model, projectId: getProjectId() },
  });
}

/** 片段 IR 详情(任务历史「IR优化」条目弹窗):原始/IR 后提示词与状态 */
export interface EpisodeIrDetail {
  originalPrompt: string | null;
  processedPrompt: string | null;
  irProcessed: boolean;
  backend: string;
  modelVariant: string;
  duration: number;
  ratio: string;
  /** 缓存行创建/更新时间(ISO 字符串,后端透传表行时间戳) */
  createdAt: string;
  updatedAt: string;
}

/**
 * GET /api/creator/episode/{id}/minimaxh3-ir-detail
 * 查询片段 IR 优化详情(任务历史弹窗)
 */
export async function fetchEpisodeIrDetailApi(
  episodeId: string,
): Promise<ApiResponse<EpisodeIrDetail | null>> {
  return apiRequest<ApiResponse<EpisodeIrDetail | null>>(
    buildUrl(API_ENDPOINTS.EPISODE_MINIMAXH3_IR_DETAIL, { id: episodeId }),
    { method: 'GET' },
  );
}

/**
 * 导出的 IR 行(2026-11-06,工作流导出携带 IR 优化内容)
 *
 * 除产物外含**重建 IR 输入所需的全部要素**:参考图 URL 序列(导入时图片被转存
 * → URL 变 → 签名必变,须按新 URL 重算)、提示词快照(导入时角色/场景 id 被
 * 重映射 → prompt 变 → 快照须重算)、时长/画幅/变体/后端。
 */
export interface IrExportRow {
  /** 前端片段 id(IR 表 episode_id 即此 id) */
  episodeId: string;
  modelVariant: string;
  promptSnapshot: string;
  processedPrompt: string | null;
  irProcessed: boolean;
  duration: number;
  ratio: string;
  imagesSig: string;
  irBackend: string;
  /** 参考图 URL 序列:导入侧据此按新 URL 重算签名 */
  referenceImageUrls: string[];
}

/**
 * POST /api/creator/episode/minimaxh3-ir/export
 * 批量导出片段 IR 优化内容(工作流导出用)
 *
 * 用 POST+body 而非 GET query:片段多时 query string 会超 nginx 请求行上限(8k)→ 414。
 */
export async function exportMinimaxH3IrApi(
  episodeIds: string[],
): Promise<ApiResponse<IrExportRow[]>> {
  return apiRequest<ApiResponse<IrExportRow[]>>(API_ENDPOINTS.MINIMAXH3_IR_EXPORT, {
    method: 'POST',
    body: { episodeIds: episodeIds.filter(Boolean) },
  });
}

/**
 * 导入的 IR 行(2026-11-06)
 *
 * referenceImageUrls / promptSnapshot 由**导入侧**按导入后的新状态提供
 * (URL 已转存、角色/场景 id 已重映射)——后端据此重算签名与快照,
 * 使导入的 IR 行真正可命中缓存(省一次 MiniMax IR 调用)。
 */
export interface IrImportRow {
  episodeId: string;
  modelVariant: string;
  promptSnapshot: string;
  processedPrompt: string | null;
  duration: number;
  ratio: string;
  imagesSig?: string;
  irBackend: string;
  /** 导入后的新参考图 URL 序列(用于重算签名) */
  referenceImageUrls: string[];
  /**
   * 导入后的首帧 URL(fl2v 用)
   *
   * 首尾帧(fl2v)片段的参考媒体是首/尾帧,不是角色/场景参考图 ——
   * 与 r2v 的签名口径完全不同(roles 是 first_frame/last_frame),
   * 必须由后端按模板判定后用权威函数组装,不可手写拼接。
   */
  firstFrameUrl?: string;
  /** 导入后的尾帧 URL(fl2v 用) */
  lastFrameUrl?: string;
  /**
   * 导入后的片段提示词(原始,未加反AI后缀)
   *
   * 后端据此用**权威的反AI后缀模板 + 标签转换**现算 prompt_snapshot ——
   * 前端复现会与提交路径漂移(反AI后缀是后端 prompt 模板,前端无权威副本)。
   */
  videoPrompt?: string;
}

/**
 * POST /api/creator/episode/minimaxh3-ir/import
 * 导入片段 IR 优化内容(工作流导入恢复 IR 用)
 */
export async function importMinimaxH3IrApi(
  rows: IrImportRow[],
): Promise<ApiResponse<{ imported: number; degraded: number }>> {
  return apiRequest<ApiResponse<{ imported: number; degraded: number }>>(
    API_ENDPOINTS.MINIMAXH3_IR_IMPORT,
    { method: 'POST', body: { rows } },
  );
}

export interface QueryVideoTaskResponse {
  videoUrl: string;
  videoUrls?: string[];
  taskId: string;
  lastFrameUrl?: string;
  status?: string;
  error?: { code?: string; message?: string };
  /** 厂商/后端原始返回全量 JSON（ComfyUI 执行事件流等），供「查看详情」弹窗展示 */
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
 * 查询视频生成任务状态
 */
export async function queryVideoTaskStatusApi(
  episodeId: string,
  taskId: string,
  modelId?: string,
  projectId?: string,
  namingContext?: VideoAssetNamingContext & {
    resolution?: string;
    referenceMode?: boolean;
  },
): Promise<ApiResponse<QueryVideoTaskResponse>> {
  let url = buildUrl(API_ENDPOINTS.EPISODE_VIDEO_TASK, { id: episodeId, taskId });

  // 拼接 query 参数：modelId / projectId
  // projectId 用于后端把视频转存到正确的 OSS 目录（uploads/ai-assets/{uid}/drama/{projectId}/video）
  const params = new URLSearchParams();
  if (modelId) params.set('modelId', modelId);
  if (projectId) params.set('projectId', projectId);
  // 命名参数（episodeNumber + episodeIndex）必须**成对**发送：
  // 后端 buildDramaVideoAssetNaming 的契约是「两个都缺省 → 沿用旧随机命名；
  // 只传一个 → 直接报错」。页面刷新后恢复轮询时若 store 的 episodes 尚未加载，
  // findIndex 会返回 -1 —— 只传 episodeNumber 会让后端抛
  // 「视频资产命名要求 episodeIndex 为大于等于 0 的整数」，
  // 整个状态查询失败 → 前端把正在生成的任务判成失败（实测 dev 48 次请求里 4 次）。
  // 故：episodeIndex 非法时**两个都不发**，让后端退回旧随机命名，任务继续轮询。
  const hasValidIndex =
    namingContext?.episodeIndex !== undefined &&
    Number.isInteger(namingContext.episodeIndex) &&
    namingContext.episodeIndex >= 0;
  if (hasValidIndex) {
    params.set('episodeNumber', String(namingContext!.episodeNumber));
    params.set('episodeIndex', String(namingContext!.episodeIndex));
  }
  if (namingContext?.resolution) params.set('resolution', namingContext.resolution);
  if (namingContext?.referenceMode) params.set('referenceMode', 'true');
  const qs = params.toString();
  if (qs) url = `${url}?${qs}`;

  return apiRequest<ApiResponse<QueryVideoTaskResponse>>(url, {
    method: 'GET',
  });
}

/**
 * POST /api/creator/episode/{id}/video-task/{taskId}/cancel
 * 取消视频生成任务(尽力而为:ComfyUI /interrupt + 删 history)
 */
export async function cancelVideoTaskApi(
  episodeId: string,
  taskId: string,
  modelId?: string,
  projectId?: string
): Promise<ApiResponse<{ cancelled: boolean }>> {
  let url = buildUrl(API_ENDPOINTS.EPISODE_VIDEO_TASK, { id: episodeId, taskId });
  url = `${url}/cancel`;
  const params = new URLSearchParams();
  if (modelId) params.set('modelId', modelId);
  if (projectId) params.set('projectId', projectId);
  const qs = params.toString();
  if (qs) url = `${url}?${qs}`;

  return apiRequest<ApiResponse<{ cancelled: boolean }>>(url, {
    method: 'POST',
  });
}

/**
 * 构建首帧生成请求体（业务语义 body）。尺寸由 aspectRatio 派生。
 * generateFirstFrameApi 与预览 triggerPreview 共用此函数。
 */
export function buildGenerateFirstFrameRequestBody(
  prompt: string,
  model: string,
  globalPrompt?: string,
  referenceImageUrls?: string[],
  aspectRatio?: string,
  preview?: boolean,
  async?: boolean,
  episodeNumber?: number,
): any {
  return {
    prompt,
    model,
    globalPrompt,
    referenceImageUrls,
    aspectRatio,
    preview,
    async,
    projectId: getProjectId(),
    episodeNumber,
  };
}

/**
 * POST /api/creator/episode/{id}/first-frame
 * 生成片段首帧图片
 */
export async function generateFirstFrameApi(
  episodeId: string,
  prompt: string,
  model: string,
  globalPrompt?: string,
  referenceImageUrls?: string[],
  aspectRatio?: string,
  preview?: boolean,
  async?: boolean,
  episodeNumber?: number,
): Promise<ApiResponse<GenerateFrameImageResponse>> {
  const url = buildUrl(API_ENDPOINTS.EPISODE_FIRST_FRAME, { id: episodeId });
  return apiRequest<ApiResponse<GenerateFrameImageResponse>>(url, {
    method: 'POST',
    body: buildGenerateFirstFrameRequestBody(prompt, model, globalPrompt, referenceImageUrls, aspectRatio, preview, async, episodeNumber),
  });
}

/**
 * 构建尾帧生成请求体（业务语义 body）。尺寸由 aspectRatio 派生。
 * generateLastFrameApi 与预览 triggerPreview 共用此函数。
 */
export function buildGenerateLastFrameRequestBody(
  prompt: string,
  model: string,
  globalPrompt?: string,
  referenceImageUrls?: string[],
  aspectRatio?: string,
  preview?: boolean,
  async?: boolean,
  episodeNumber?: number,
): any {
  return {
    prompt,
    model,
    globalPrompt,
    referenceImageUrls,
    aspectRatio,
    preview,
    async,
    projectId: getProjectId(),
    episodeNumber,
  };
}

/**
 * POST /api/creator/episode/{id}/last-frame
 * 生成片段尾帧图片
 */
export async function generateLastFrameApi(
  episodeId: string,
  prompt: string,
  model: string,
  globalPrompt?: string,
  referenceImageUrls?: string[],
  aspectRatio?: string,
  preview?: boolean,
  async?: boolean,
  episodeNumber?: number,
): Promise<ApiResponse<GenerateFrameImageResponse>> {
  const url = buildUrl(API_ENDPOINTS.EPISODE_LAST_FRAME, { id: episodeId });
  return apiRequest<ApiResponse<GenerateFrameImageResponse>>(url, {
    method: 'POST',
    body: buildGenerateLastFrameRequestBody(prompt, model, globalPrompt, referenceImageUrls, aspectRatio, preview, async, episodeNumber),
  });
}

// ============ 模型列表 API ============


/**
 * POST /api/creator/episode/compose
 * [Step5] 合并当前分集已生成的片段视频为完整短片
 */
export async function composeEpisodeVideosApi(
  segments: Array<{ videoUrl?: string }>,
  projectId?: string,
): Promise<ApiResponse<{ videoUrl: string }>> {
  const url = buildUrl(API_ENDPOINTS.EPISODE_COMPOSE);
  return apiRequest<ApiResponse<{ videoUrl: string }>>(url, {
    method: 'POST',
    body: { segments, projectId },
    // 合成涉及下载多个片段 + ffmpeg 转码，耗时较长
    timeout: 5 * 60 * 1000,
  });
}
