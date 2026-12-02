/**
 * 场景图像生成 API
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

function getEpisodeNumber(): number {
  return useWorkflowStore.getState().currentEpisodeNumber ?? 1;
}

/**
 * 关键修复：场景图属于项目级资产（episode_number=0），
 * 跨集统一。任何调用 scene 图像 API 的地方都应使用 0。
 * 这里直接覆盖默认的当前分集号。
 */
function getProjectLevelEpisodeNumber(): number {
  return 0;
}

export interface GenerateSceneImageRequest {
  prompt: string;
  model?: string;
  numImages?: number;
}

// 与后端ImageProcessingResponse保持一致
export interface GenerateSceneImageResponse {
  images: string[];
  assetIds?: string[];
  modelId: string;
  type: string;
  processingTime: number;
  prompt?: string;
  metadata?: Record<string, any>;
}

// 场景视角配置
export const SCENE_VIEWS = [
  { name: '正面', angle: 'front', description: '正前方视角，展示场景的正面全貌' },
  { name: '左侧', angle: 'left', description: '正左方视角，从场景左侧90度角展示' },
  { name: '右侧', angle: 'right', description: '正右方视角，从场景右侧90度角展示' },
  { name: '背面', angle: 'back', description: '正后方视角，从场景背面180度展示' },
];

/**
 * 视角切换场景的约束句（替换 buildSceneFullPrompt 的默认约束句）。
 *
 * 为什么必须替换（2026-11-29 视角图提示词修正）：
 * 默认约束句要求「不改变场景本身的结构、空间关系与物体形态」且位于提示词末位
 * （权重最高），会直接压制「切换视角」指令 ⇒ 生成的左侧/右侧/背面与正面几乎一样。
 * 视角图必须把「切换视角」写成**正向要求**，只锁场景内容与画风的一致性。
 *
 * 参考图引用写「图1」（与 body.image 数组第 1 项对应）——与后端 referenceNoteStyle=indexed
 * 的既有口径一致（characters.service：「图1为该角色的头像」；方舟 Seedream 官方示例
 * 「将图1的服装换为图2的服装」）。不写「参考图1」：ComfyUI 适配器按 `图\s*(\d+)`
 * 把中文序号改写为 `<Picture N>`，「参考图1」会变成「参考<Picture 1>」。
 * natural 风格模型（Gemini 系）把「图1」理解为第 1 张输入图，同样成立。
 * 视角细节描述统一放在末位指令（buildGenerateSceneViewRequestBody），此处不重复。
 */
export function buildSceneViewSwitchConstraint(viewIndex: number): string {
  const view = SCENE_VIEWS[viewIndex];
  const name = view?.name || '';
  return `纯场景画面,无人物,无角色,空镜头,环境特写。本图为图1所示场景的「${name}视角」，仅观察视角不同，场景内容、陈设、材质、画风、光照与色调必须与图1保持一致。高细节密度，材质与光影细节清晰锐利，纹理精细自然`;
}

/**
 * 构建场景完整提示词：imagePrompt + 画风子分类系统提示词 + 纯场景后缀 + 画风提示词。
 * scene slice（regenerateSceneImage / generateSceneImages）与 batch slice（batchGenerateScenes）共用，
 * 保证批量预览 prompt 与单张提交 prompt 一致。
 *
 * @param styleSystemPrompt 画风素材子分类系统提示词（场景段：符合年代的建筑/室内装饰/家具）。
 *   插在**纯场景约束句之前**——约束句里"画风仅作为整体色调/光影/质感参考，不改变结构"
 *   是针对"画风表现手法"说的，而子分类段要求的是"年代与陈设的准确性"（结构性事实），
 *   若放在约束句之后会被那句降级说明否定。
 * @param constraintOverride 约束句替换（视角图生成专用，见 buildSceneViewSwitchConstraint）；
 *   不传/为空时使用默认约束句，既有调用方行为逐字节不变。
 */
export function buildSceneFullPrompt(
  scene: { imagePrompt?: string },
  artStylePromptHint?: string,
  styleSystemPrompt?: string,
  constraintOverride?: string,
): string {
  // 画风置尾（2026-11-14）：画风片段若夹在"画风仅作为整体色调/光影/质感参考"这句
  // 降级说明之前，模型会把画风当"参考"而非渲染方式（3D/2D 不生效）。
  // 置尾后当前画风成为末位权威信号，结构约束句仍在前（不改结构/物体形态）。
  // ⚠️ 画质描述必须与**档位无关**：实际分辨率由厂商按 model.json 的 supports.max_resolution
  //    降级（不支持 4K 的模型出 1K/2K）⇒ 提示词里写死"4K"会与实际交付不符。
  //    公共提示词不写死具体分辨率档位，只描述画质观感。
  const constraint = (constraintOverride || '').trim() || `纯场景画面,无人物,无角色,空镜头,环境特写。画风仅作为整体色调/光影/质感参考，不改变场景本身的结构、空间关系与物体形态，严禁出现融化的时钟、漂浮的物体、不可能几何等艺术家标志性符号。高细节密度，材质与光影细节清晰锐利，纹理精细自然`;
  const base = scene.imagePrompt || '';
  const sys = (styleSystemPrompt || '').trim();
  const withSys = sys ? `${base ? `${base},` : ''}${sys},${constraint}` : `${base ? `${base},` : ''}${constraint}`;
  return artStylePromptHint
    ? `${withSys},${artStylePromptHint}`
    : withSys;
}

/**
 * 构建场景图生成请求体（业务语义 body，零厂商参数）。
 * generateSceneImageApi 与预览 triggerPreview 共用此函数，保证预览 local = 真实提交。
 * 厂商参数（size/seed/steps/cfgScale/negativePrompt 等）全部由后端厂商 adapter 构造。
 *
 * resolution：交付分辨率档位（业务语义 1k/2k/4k）。厂商按各自 model.json 的
 * 能力声明出图——支持 4K 的出 4K，不支持的自动降级到自身最高档；
 * 不传则走厂商默认档（非目标路径零改动）。
 */
export function buildGenerateSceneImageRequestBody(
  prompt: string,
  model: string,
  numImages: number,
  globalPrompt?: string,
  aspectRatio?: string,
  referenceImages?: string[],
  sceneMultiView?: boolean,
  preview?: boolean,
  async?: boolean,
  resolution?: string,
): any {
  const finalPrompt = globalPrompt ? `${globalPrompt}，${prompt}` : prompt;
  return {
    modelId: model,
    type: 'generation',
    // 异步模式:入队即返 jobId,前端轮询取图(根治同步 180s 超时把长任务判死)
    async,
    data: {
      modelId: model,
      prompt: finalPrompt,
      promptType: 'scene',
      aspectRatio,
      numImages,
      sceneMultiView: !!sceneMultiView,
      referenceImages,
      // 交付分辨率档位（4k）
      resolution,
    },
    preview,
    projectType: 'drama',
    projectId: getProjectId(),
    assetType: 'scene_image',
    episodeNumber: getProjectLevelEpisodeNumber(),
  };
}

/**
 * 构建场景视角图请求体（业务语义 body，零厂商参数）。
 * generateSceneViewApi 与预览 triggerPreview 共用此函数。
 */
export function buildGenerateSceneViewRequestBody(
  prompt: string,
  model: string,
  viewIndex: number,
  referenceImageUrl?: string,
  globalPrompt?: string,
  aspectRatio?: string,
  preview?: boolean,
  async?: boolean,
  overwriteAssetId?: string,
  resolution?: string,
): any {
  const view = SCENE_VIEWS[viewIndex];
  const basePrompt = globalPrompt ? `${globalPrompt}，${prompt}` : prompt;
  // 视角切换指令（2026-11-29 提示词修正）：
  // - 仅「非正面 + 带参考图」时启用。旧写法视角指令在最前，而 basePrompt 末位的约束句
  //   「不改变场景本身的结构、空间关系与物体形态」权重最高，直接压制视角切换
  //   ⇒ 生成的左侧/右侧/背面与正面几乎一样。
  // - 新写法：视角指令**置尾**（末位权重最高）+ 显式最高优先级声明 +
  //   参考图一致性描述（锁内容、只换视角）。正面与无参考图场景保持原格式逐字节不变。
  const isViewSwitch = viewIndex > 0 && !!referenceImageUrl;
  const viewPrompt = isViewSwitch
    ? `${basePrompt}，【视角切换指令（最高优先级，覆盖前文任何"保持不变、不改变"类描述）】图1是同一场景的正面视角，请生成同一场景的「${view?.name ?? ''}视角」图：${view?.description ?? ''}。场景中的建筑、陈设、物体、材质、画风、光照方向与色调必须与图1保持一致，不得增删或改动任何场景元素；仅将观察视角切换到${view?.name ?? ''}方向观看该场景。`
    : `【${view?.name ?? ''}视角】${view?.description ?? ''}。${referenceImageUrl ? '图1为同一场景的另一视角，必须严格保持与图1一致的场景元素、风格、光照、色调。' : ''}\n\n${basePrompt}`;
  return {
    modelId: model,
    type: 'generation',
    // 异步模式:入队即返 jobId,前端轮询取图
    async,
    data: {
      modelId: model,
      prompt: viewPrompt,
      promptType: 'scene',
      aspectRatio,
      numImages: 1,
      referenceImage: referenceImageUrl,
      viewAngle: view?.angle,
      viewIndex,
      // 交付分辨率档位（4k）
      resolution,
    },
    preview,
    projectType: 'drama',
    projectId: getProjectId(),
    assetType: 'scene_image',
    episodeNumber: getProjectLevelEpisodeNumber(),
    // 重新生成时携带旧资产 ID：新图覆盖写回同一存储地址（不产生新 URL）
    overwriteAssetId,
  };
}

/**
 * POST /api/image-processing/generate
 * 生成场景图片（支持多视角链式生成）
 */
export async function generateSceneImageApi(
  prompt: string,
  model: string,
  numImages: number,
  globalPrompt?: string,
  aspectRatio?: string,
  timeout?: number,
  preview?: boolean,
  async?: false,
  referenceImages?: string[],
  sceneMultiView?: boolean,
  resolution?: string,
): Promise<GenerateSceneImageResponse>;
export async function generateSceneImageApi(
  prompt: string,
  model: string,
  numImages: number,
  globalPrompt?: string,
  aspectRatio?: string,
  timeout?: number,
  preview?: boolean,
  async?: true,
  referenceImages?: string[],
  sceneMultiView?: boolean,
  resolution?: string,
): Promise<ApiResponse<{ jobId: string; status: string }>>;
export async function generateSceneImageApi(
  prompt: string,
  model: string = 'SDXL',
  numImages: number = 4,
  globalPrompt?: string,
  aspectRatio?: string,
  timeout?: number,
  preview?: boolean,
  async?: boolean,
  referenceImages?: string[],
  sceneMultiView?: boolean,
  resolution?: string,
): Promise<GenerateSceneImageResponse | ApiResponse<{ jobId: string; status: string }>> {
  const url = buildUrl(API_ENDPOINTS.SCENE_IMAGE_GENERATE);

  // 多视角生成模式：由调用方根据模型配置中的 sequential_image_generation 能力传入
  const isMultiViewMode = numImages > 1 && !!sceneMultiView;

  // 业务语义 body（零厂商参数），与预览 triggerPreview 共用同一构造
  const requestBody = buildGenerateSceneImageRequestBody(
    prompt,
    model,
    numImages,
    globalPrompt,
    aspectRatio,
    referenceImages,
    sceneMultiView,
    preview,
    async,
    resolution,
  );

  console.log('[generateSceneImageApi] 发送请求体:', JSON.stringify(requestBody, null, 2));
  console.log(`[generateSceneImageApi] 多视角生成模式: ${isMultiViewMode ? '启用' : '禁用'}`);

  const response = await apiRequest<any>(url, {
    method: 'POST',
    body: requestBody,
    timeout,
  });

  // 处理后端 ResponseInterceptor 包装格式 { code, message, data }
  let data = response;
  if (response && typeof response === 'object' && 'code' in response && response.data !== undefined) {
    data = response.data;
  }

  // image-processing 控制器同步返回图片数据，包装为统一响应格式
  if (data && typeof data === 'object' && 'images' in data) {
    return { success: true, data } as any;
  }

  return data as any;
}

/**
 * 生成单个场景视角图片（用于重新生成特定视角）
 */
export async function generateSceneViewApi(
  prompt: string,
  model: string,
  viewIndex: number,
  referenceImageUrl?: string,
  globalPrompt?: string,
  aspectRatio?: string,
  preview?: boolean,
  async?: false,
  overwriteAssetId?: string,
  resolution?: string,
): Promise<GenerateSceneImageResponse>;
export async function generateSceneViewApi(
  prompt: string,
  model: string,
  viewIndex: number,
  referenceImageUrl?: string,
  globalPrompt?: string,
  aspectRatio?: string,
  preview?: boolean,
  async?: true,
  overwriteAssetId?: string,
  resolution?: string,
): Promise<ApiResponse<{ jobId: string; status: string }>>;
export async function generateSceneViewApi(
  prompt: string,
  model: string,
  viewIndex: number,
  referenceImageUrl?: string,
  globalPrompt?: string,
  aspectRatio?: string,
  preview?: boolean,
  async?: boolean,
  overwriteAssetId?: string,
  resolution?: string,
): Promise<GenerateSceneImageResponse | ApiResponse<{ jobId: string; status: string }>> {
  const url = buildUrl(API_ENDPOINTS.SCENE_IMAGE_GENERATE);

  const view = SCENE_VIEWS[viewIndex];
  if (!view) {
    throw new Error(`无效的视角索引: ${viewIndex}`);
  }

  // 业务语义 body（零厂商参数），与预览 triggerPreview 共用同一构造
  const requestBody = buildGenerateSceneViewRequestBody(
    prompt,
    model,
    viewIndex,
    referenceImageUrl,
    globalPrompt,
    aspectRatio,
    preview,
    async,
    overwriteAssetId,
    resolution,
  );

  console.log(`[generateSceneViewApi] 生成${view.name}视角，使用参考图: ${referenceImageUrl ? '是' : '否'}`);

  const response = await apiRequest<any>(url, {
    method: 'POST',
    body: requestBody,
    // 图像同步生成耗时可超过默认 180s，与角色形象生成一致放宽到 5 分钟
    timeout: 5 * 60 * 1000,
  });

  // 处理后端 ResponseInterceptor 包装格式 { code, message, data }
  let data = response;
  if (response && typeof response === 'object' && 'code' in response && response.data !== undefined) {
    data = response.data;
  }

  // image-processing 控制器同步返回图片数据，包装为统一响应格式
  if (data && typeof data === 'object' && 'images' in data) {
    return { success: true, data } as any;
  }

  return data as any;
}

// ============ 场景预制数据（instant）============
// 数据源：backend/src/assets/presets/drama/instant/scene-presets.json

// 属性向导单步选项
export interface SceneStepOption {
  title: string;
  options: string[];
}

// 场景预制项：名称 + 提示词
export interface ScenePresetItem {
  name: string;
  prompt: string;
}

// 冲突规则：[触发步骤索引, 触发值, 被影响步骤索引, 被排除值]
export type SceneConflictRule = [number, string, number, string];

// 场景属性向导配置
export interface ScenePresetConfig {
  stepOptions: SceneStepOption[];
  optionsByType: Record<string, Record<string, string[]>>;
  conflictRules: SceneConflictRule[];
}

/**
 * GET /api/creator/scene-preset/config
 * 获取场景属性向导配置（步骤选项 / 按类型选项 / 冲突规则）
 */
export async function getScenePresetConfig(): Promise<{
  success: boolean;
  data: ScenePresetConfig;
  message?: string;
}> {
  return apiRequest<{
    success: boolean;
    data: ScenePresetConfig;
    message?: string;
  }>(buildUrl('/api/creator/scene-preset/config'), { method: 'GET' });
}

/**
 * GET /api/creator/scene-preset/random
 * 随机获取一条场景预制（名称 + 提示词），可按场景类型过滤
 */
export async function getRandomScenePreset(
  type?: string,
): Promise<{ success: boolean; data: ScenePresetItem; message?: string }> {
  const query = type ? `?type=${encodeURIComponent(type)}` : '';
  return apiRequest<{
    success: boolean;
    data: ScenePresetItem;
    message?: string;
  }>(buildUrl(`/api/creator/scene-preset/random${query}`), { method: 'GET' });
}

/**
 * POST /api/creator/scene-preset/generate-prompt
 * 根据场景名称，使用文本模型生成 ≤ 30 字的画面提示词
 */
export async function generateScenePromptApi(
  model: string,
  sceneName: string,
): Promise<{ success: boolean; data: { prompt: string }; message?: string }> {
  return apiRequest<{
    success: boolean;
    data: { prompt: string };
    message?: string;
  }>(buildUrl('/api/creator/scene-preset/generate-prompt'), {
    method: 'POST',
    body: { model, sceneName },
  });
}

/**
 * POST /api/creator/scene-preset/generate-portrait-prompt
 * 根据形象标题，使用文本模型生成角色形象提示词
 */
export async function generatePortraitPromptApi(
  model: string,
  portraitTitle: string,
): Promise<{ success: boolean; data: { prompt: string }; message?: string }> {
  return apiRequest<{
    success: boolean;
    data: { prompt: string };
    message?: string;
  }>(buildUrl('/api/creator/scene-preset/generate-portrait-prompt'), {
    method: 'POST',
    body: { model, portraitTitle },
  });
}

/**
 * POST /api/creator/scene-preset/generate-segment-prompt
 * AI 创意：根据角色 + 场景 + 创意描述，使用文本模型生成片段提示词
 */
export async function generateSegmentPromptApi(
  model: string,
  prompt: string,
  sceneName?: string,
  characterNames?: string[],
): Promise<{ success: boolean; data: { prompt: string }; message?: string }> {
  return apiRequest<{
    success: boolean;
    data: { prompt: string };
    message?: string;
  }>(buildUrl('/api/creator/scene-preset/generate-segment-prompt'), {
    method: 'POST',
    body: { model, prompt, sceneName, characterNames },
  });
}

// ============ 工作区同步 API ============
