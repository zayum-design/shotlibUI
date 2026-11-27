/**
 * 道具图像生成 API
 *
 * 复用场景图生成端点（image-processing/generate），
 * 仅 assetType/promptType 语义不同：prop_image / prop。
 */
import { buildUrl, apiRequest, API_ENDPOINTS } from '@/shared/config/api';
import type { ApiResponse } from './types';
import { useWorkflowStore } from '../stores/workflowStore';
import { useProjectStore } from '@/shared/stores/projectStore';
import type { GenerateSceneImageResponse } from './sceneApi';

function getProjectId(): string | undefined {
  return (
    useWorkflowStore.getState().currentProjectId ??
    useProjectStore.getState().currentProjectId ??
    undefined
  );
}

// 道具与角色/场景同为项目级资产（episode_number=0），跨集统一
const PROJECT_LEVEL_EPISODE_NUMBER = 0;

export type GeneratePropImageResponse = GenerateSceneImageResponse;

/** 道具单次生成的候选图数量（单卡生成与批量生成共用） */
export const PROP_NUM_IMAGES = 1;

/**
 * 构建道具图生成请求体（业务语义 body，零厂商参数）。
 */
export function buildGeneratePropImageRequestBody(
  prompt: string,
  model: string,
  numImages: number,
  globalPrompt?: string,
  aspectRatio?: string,
  preview?: boolean,
  async?: boolean,
  overwriteAssetId?: string,
  /** 交付分辨率档位（业务语义 2k/4k）：厂商按能力声明出图，不支持的自动降级 */
  resolution?: string,
): any {
  const finalPrompt = globalPrompt ? `${globalPrompt}，${prompt}` : prompt;
  return {
    modelId: model,
    type: 'generation',
    data: {
      modelId: model,
      prompt: finalPrompt,
      promptType: 'prop',
      aspectRatio,
      numImages,
      // 交付分辨率档位（4k）
      resolution,
    },
    preview,
    // 异步模式:入队即返 jobId,前端轮询取图(根治同步 180s 超时把长任务判死)
    async,
    projectType: 'drama',
    projectId: getProjectId(),
    assetType: 'prop_image',
    episodeNumber: PROJECT_LEVEL_EPISODE_NUMBER,
    // 重新生成时携带旧资产 ID：新图覆盖写回同一存储地址（不产生新 URL）
    overwriteAssetId,
  };
}

/**
 * POST /api/image-processing/generate
 * 生成道具图片（返回统一 ApiResponse 包装，data 为图片结果或异步 jobId）
 */
export async function generatePropImageApi(
  prompt: string,
  model: string,
  numImages: number,
  globalPrompt?: string,
  aspectRatio?: string,
  timeout?: number,
  preview?: boolean,
  async?: boolean,
  overwriteAssetId?: string,
  /** 交付分辨率档位（业务语义 2k/4k）：厂商按能力声明出图，不支持的自动降级 */
  resolution?: string,
): Promise<ApiResponse<GeneratePropImageResponse>> {
  const url = buildUrl(API_ENDPOINTS.SCENE_IMAGE_GENERATE);

  const requestBody = buildGeneratePropImageRequestBody(
    prompt,
    model,
    numImages,
    globalPrompt,
    aspectRatio,
    preview,
    async,
    overwriteAssetId,
    resolution,
  );

  console.log('[generatePropImageApi] 发送请求体:', JSON.stringify(requestBody, null, 2));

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
 * 构建道具完整提示词：imagePrompt + 画风子分类系统提示词 + 纯道具后缀 + 画风提示词。
 *
 * @param styleSystemPrompt 画风素材子分类系统提示词（道具段：符合年代的产物）。
 *   插在**纯道具约束句之前**——约束句里"不改变道具本身的结构、功能形态与材质本质"
 *   是针对"画风表现手法"说的，而子分类段要求的是"年代与工艺的准确性"（事实约束），
 *   若放在约束句之后会被那句降级说明否定。
 */
export function buildPropFullPrompt(
  prop: { imagePrompt?: string },
  artStylePromptHint?: string,
  styleSystemPrompt?: string,
): string {
  // 画风置尾（2026-11-14）：同 buildSceneFullPrompt——避免画风被"仅供参考"降级
  const constraint = `纯道具特写,无人物,无人手,简洁纯色背景,产品级打光。画风仅作为整体色调/光影/质感参考，不改变道具本身的结构、功能形态与材质本质，严禁出现融化的时钟、漂浮的物体、不可能几何等艺术家标志性符号`;
  const base = prop.imagePrompt || '';
  const sys = (styleSystemPrompt || '').trim();
  const withSys = sys ? `${base ? `${base},` : ''}${sys},${constraint}` : `${base ? `${base},` : ''}${constraint}`;
  return artStylePromptHint
    ? `${withSys},${artStylePromptHint}`
    : withSys;
}

// 类型补充：ApiResponse 重导出（与 sceneApi 对齐，便于调用方统一引用）
export type { ApiResponse };
