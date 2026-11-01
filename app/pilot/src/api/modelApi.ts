/**
 * 模型注册表 API
 *
 * GET /api/creator/models —— 模型选择与能力门控唯一事实源。
 * 返回结构对照 creator modelApi.ts 的 GetModelsResponse（已核实后端
 * model-registry.controller.ts 返回 data:{models, sceneImageAspectRatio}），
 * 按 type 分组由调用方自行过滤（type: 'text'|'image'|'video'|'voice'）。
 */

import { apiRequest, buildUrl } from './client';
import type { ApiResponse, ModelInfo } from '../contracts/types';

/** 模型列表响应 data（来源：creator modelApi.ts 的 GetModelsResponse） */
export interface GetModelsData {
  models: ModelInfo[];
  /** 场景图片画面比例（后端 env CREATOR_SCENE_IMAGE_ASPECT_RATIO 控制；未配置为 null，前端回退项目比例） */
  sceneImageAspectRatio?: string | null;
}

/**
 * GET /api/creator/models
 * 获取可用模型列表
 */
export async function getModelsApi(): Promise<ApiResponse<GetModelsData>> {
  console.log('[pilot-api] GET /api/creator/models');
  return apiRequest<GetModelsData>(buildUrl('/api/creator/models'), { method: 'GET' });
}

/** 按类型分组模型（text/image/video/voice），便于步骤内取默认模型 */
export function groupModelsByType(data: GetModelsData): {
  text: ModelInfo[];
  image: ModelInfo[];
  video: ModelInfo[];
  voice: ModelInfo[];
} {
  const models = data.models || [];
  return {
    text: models.filter((m) => m.type === 'text'),
    image: models.filter((m) => m.type === 'image'),
    video: models.filter((m) => m.type === 'video'),
    voice: models.filter((m) => m.type === 'voice'),
  };
}
