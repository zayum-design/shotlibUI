import { ApiProperty } from '@nestjs/swagger';

export class DurationConfig {
  @ApiProperty({ example: 2, description: '最小时长（秒）' })
  min: number;

  @ApiProperty({ example: 12, description: '最大时长（秒）' })
  max: number;

  @ApiProperty({ example: 5, description: '默认时长（秒）' })
  default: number;

  @ApiProperty({ example: false, description: '是否允许设置为-1（自动）' })
  allowAuto: boolean;
}

export class ModelSupports {
  @ApiProperty({
    example: true,
    description: '是否支持参考图片',
    required: false,
  })
  reference_image?: boolean;

  @ApiProperty({
    example: true,
    description: '是否支持参考视频',
    required: false,
  })
  reference_video?: boolean;

  @ApiProperty({
    example: true,
    description: '是否支持参考音频',
    required: false,
  })
  reference_audio?: boolean;
}

export class ModelItem {
  @ApiProperty({ example: 'gpt-4', description: '模型ID' })
  id: string;

  @ApiProperty({ example: 'GPT-4', description: '模型名称' })
  name: string;

  @ApiProperty({
    example: 'text',
    description: '模型类型: text | image | video | music',
  })
  type: 'text' | 'image' | 'video' | 'music' | 'voice';

  @ApiProperty({ example: 'OpenAI 最强推理模型', description: '模型描述' })
  description: string;

  @ApiProperty({ example: true, description: '是否启用' })
  enabled: boolean;

  @ApiProperty({
    description: '视频时长配置（仅视频模型）',
    required: false,
    type: DurationConfig,
  })
  duration?: DurationConfig;

  @ApiProperty({
    description: '模型能力支持配置',
    required: false,
    type: ModelSupports,
  })
  supports?: Record<string, any>;

  @ApiProperty({
    example: 'per_1k_tokens',
    description: '计费类型: per_1k_tokens | per_image | per_second | per_track',
    required: false,
  })
  priceType?: string;

  @ApiProperty({
    example: 20,
    description: '单价（单位：分）',
    required: false,
  })
  price?: number;

  @ApiProperty({ example: 200, description: '积分单价', required: false })
  creditPrice?: number;

  @ApiProperty({ example: 400, description: '1080p 积分单价', required: false })
  creditPrice1080p?: number;

  @ApiProperty({
    example: { '720p': { price: 0.99, credit_price: 11 } },
    description:
      '按输出分辨率区分的单价（元/秒、积分/秒），存在时优先于 creditPrice',
    required: false,
  })
  resolutionPrices?: Record<string, { price?: number; credit_price?: number }>;

  @ApiProperty({
    example: 'volcengine',
    description: '供应商标识',
    required: false,
  })
  provider?: string;

  @ApiProperty({
    example: 5,
    description: '同一模型最大并发任务数（视频/音乐模型）',
    required: false,
  })
  concurrentLimit?: number;

  @ApiProperty({
    example: 100,
    description: '每分钟请求数限制',
    required: false,
  })
  rpm?: number;

  @ApiProperty({
    example: 100,
    description: '每分钟图片数限制（仅图片模型）',
    required: false,
  })
  ipm?: number;

  @ApiProperty({
    example: true,
    description:
      '是否为推荐模型（model.json variant.recommended），前端默认选中优先级：之前选中的 → 推荐的 → 列表第一个',
    required: false,
  })
  recommended?: boolean;

  @ApiProperty({
    example: true,
    description:
      '是否支持深度思考（推理模型，model.json variant.reasoning）：剧本生成等场景走流式并展示思考过程',
    required: false,
  })
  reasoning?: boolean;

  @ApiProperty({
    example: 72000,
    description:
      '单次调用的「正文」输出预算（token）= variant.maxOutputTokens − 推理变体的 config.reasoningTokenBuffer；片段生成据此决定每批节拍数，未配置时为 undefined',
    required: false,
  })
  outputTokenBudget?: number;

  @ApiProperty({
    example: 3600000,
    description:
      '该模型单次请求的最小时长预算（毫秒，model.json variant.requestTimeoutMs）：慢速模型（如本机 oMLX 推理）不被默认超时提前掐断；前端据此放大该模型的请求超时',
    required: false,
  })
  requestTimeoutMs?: number;
}

export class GetModelsResponse {
  @ApiProperty({ example: true, description: '请求是否成功' })
  success: boolean;

  @ApiProperty({
    example: {
      models: [
        {
          id: 'gpt-4',
          name: 'GPT-4',
          type: 'text',
          description: 'OpenAI 最强推理模型',
          enabled: true,
        },
      ],
    },
    description: '模型列表',
    type: Object,
  })
  data: {
    models: ModelItem[];
    /**
     * 场景图片画面比例（由后端 env CREATOR_SCENE_IMAGE_ASPECT_RATIO 控制）
     * 未配置 / default 时为 null，前端回退到项目比例
     */
    sceneImageAspectRatio?: string | null;
  };
}
