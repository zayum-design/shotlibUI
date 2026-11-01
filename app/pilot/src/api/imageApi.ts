/**
 * 场景/道具图像生成 API（步骤 7/8）
 *
 * 端点 POST /api/creator/image-processing/generate 由场景与道具共用，
 * 仅 data.promptType / assetType 语义不同（scene/scene_image vs prop/prop_image）。
 * ⚠️ 请求体为后端 DTO 的嵌套结构（ImageProcessingRequest）：
 *    {modelId, type:'generation', data:{modelId,prompt,promptType,...}, preview, projectId, projectType, assetType, episodeNumber, async}
 *    （已核对后端 image-processing.dto.ts:175 与 creator sceneApi.ts buildGenerateSceneImageRequestBody）
 * globalPrompt 由前端以中文逗号拼进 prompt（与 creator 一致），不是独立字段。
 */

import { apiRequest, buildUrl } from './client';
import type { ApiResponse } from '../contracts/types';

/** 图像生成请求体（pilot 业务语义入参，函数内转换为后端嵌套 DTO） */
export interface GenerateImageBody {
  /** 完整提示词（场景=buildSceneFullPrompt 产物；道具=buildPropFullPrompt 产物） */
  prompt: string;
  model?: string;
  /** 场景默认 4，道具固定 PROP_NUM_IMAGES=1 */
  numImages?: number;
  /** 全局提示词（与 prompt 以中文逗号 '，' 拼接进最终 prompt，与 creator 一致） */
  globalPrompt?: string;
  aspectRatio?: string;
  /** 'scene'（场景）| 'prop'（道具），落在 data.promptType */
  promptType: 'scene' | 'prop';
  /** 'scene_image'（场景）| 'prop_image'（道具），落在顶层 assetType */
  assetType: 'scene_image' | 'prop_image';
  /** 场景/道具均为项目级资产，固定 0 */
  episodeNumber?: number;
  /** 固定 'drama' */
  projectType?: string;
  projectId?: string;
  /** 参考图（单张重生成/多视角链式生成），落在 data.referenceImages */
  referenceImages?: string[];
  /** 多视角生成模式 */
  sceneMultiView?: boolean;
  async?: boolean;
  preview?: boolean;
}

/**
 * 同步响应 data（与后端 ImageProcessingResponse 一致；
 * 来源对照 creator sceneApi.ts 的 GenerateSceneImageResponse）
 * async 时 data 为 {jobId,status}，job result 同本结构
 */
export interface GenerateImageData {
  images: string[];
  assetIds?: string[];
  modelId: string;
  type: string;
  processingTime: number;
  prompt?: string;
  metadata?: Record<string, any>;
}

/**
 * POST /api/creator/image-processing/generate
 * 生成场景/道具图片（✅preview；同步直返产物，async 入队返 jobId）
 * 图像同步生成耗时可超过默认 180s，放宽到 5 分钟（与 creator 场景视角生成一致）
 */
export async function generateImageApi(
  body: GenerateImageBody,
): Promise<ApiResponse<GenerateImageData | { jobId: string; status: string }>> {
  const model = body.model ?? 'SDXL'
  // globalPrompt 以中文逗号拼进 prompt（逐行对照 creator sceneApi.ts:89）
  const finalPrompt = body.globalPrompt ? `${body.globalPrompt}，${body.prompt}` : body.prompt
  // 后端 ImageProcessingRequest 嵌套结构（image-processing.dto.ts:175）
  const dto = {
    modelId: model,
    type: 'generation',
    async: body.async,
    preview: body.preview,
    projectType: body.projectType ?? 'drama',
    projectId: body.projectId,
    assetType: body.assetType,
    episodeNumber: body.episodeNumber ?? 0,
    data: {
      modelId: model,
      prompt: finalPrompt,
      promptType: body.promptType,
      aspectRatio: body.aspectRatio,
      numImages: body.numImages,
      sceneMultiView: !!body.sceneMultiView,
      referenceImages: body.referenceImages,
    },
  }
  console.log('[pilot-api] POST /api/creator/image-processing/generate promptType:', body.promptType, 'assetType:', body.assetType, 'model:', model, 'numImages:', body.numImages);
  return apiRequest<GenerateImageData | { jobId: string; status: string }>(
    buildUrl('/api/creator/image-processing/generate'),
    { method: 'POST', body: dto, timeoutMs: 5 * 60 * 1000 },
  );
}
