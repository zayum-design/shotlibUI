/**
 * 模型列表 API
 */
import { buildUrl, apiRequest, API_ENDPOINTS } from '@/shared/config/api';
import type { ApiResponse } from './types';

export interface DurationConfig {
  min: number;
  max: number;
  default: number;
  allowAuto: boolean;
}

export interface ModelInfo {
  id: string;
  name: string;
  type: 'text' | 'image' | 'video' | 'voice';
  description?: string;
  enabled?: boolean;
  duration?: DurationConfig;
  supports?: {
    text_to_video?: boolean;
    first_frame?: boolean;
    last_frame?: boolean;
    reference_image?: boolean;
    reference_video?: boolean;
    reference_audio?: boolean;
    generate_audio?: boolean;
    resolution?: boolean;
    ratio?: boolean;
    duration?: boolean;
    watermark?: boolean;
    seed?: boolean;
    negative_prompt?: boolean;
    prompt_extend?: boolean;
    requires_compliance?: boolean;
    [key: string]: any;
  };
  priceType?: string;
  price?: number;
  creditPrice?: number;
  creditPrice1080p?: number;
  /** 按输出分辨率区分的积分单价（积分/秒），优先于 creditPrice1080p/creditPrice */
  resolutionPrices?: Record<string, { price?: number; credit_price?: number }>;
  provider?: string;
  rpm?: number;
  concurrentLimit?: number;
  ipm?: number;
  /** 推荐模型标记（后端 model.json variant.recommended 下发） */
  recommended?: boolean;
  /** 深度思考模型标记（后端 model.json variant.reasoning 下发）：剧本生成走流式并展示思考过程 */
  reasoning?: boolean;
  /**
   * 单次调用的「正文」输出预算（后端 model.json variant.maxOutputTokens 扣掉推理缓冲后下发）：
   * 片段生成按此决定每批拍数，避免正文预算被思考吃穿或批次超出上限
   */
  outputTokenBudget?: number;
  /** 单次请求最小时长预算（后端 model.json variant.requestTimeoutMs 下发）：慢速模型据此放宽前端请求超时 */
  requestTimeoutMs?: number;
}

export interface GetModelsResponse {
  models: ModelInfo[];
  /**
   * 场景图片画面比例（由后端 env CREATOR_SCENE_IMAGE_ASPECT_RATIO 控制）
   * 未配置 / default 时为 null，前端回退到项目比例
   */
  sceneImageAspectRatio?: string | null;
}

/**
 * GET /api/creator/models
 * 获取可用模型列表
 */
export async function getModelsApi(): Promise<ApiResponse<GetModelsResponse>> {
  const url = buildUrl(API_ENDPOINTS.MODELS_LIST);

  return apiRequest<ApiResponse<GetModelsResponse>>(url);
}

// ============ 场景图像生成 API ============
