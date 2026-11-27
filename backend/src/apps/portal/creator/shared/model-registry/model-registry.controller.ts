import { Controller, Get, Inject } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import {
  GetModelsResponse,
  ModelItem,
} from '@/shared/model-registry/dto/model.dto';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import { ModelRouterService } from '@/shared/ai/application/model-router.service';
import { resolveSceneAspectRatio } from '@/shared/processing/image/scene-aspect-ratio.util';

@Controller('api/creator/models')
@ApiTags('models')
export class ModelRegistryController {
  constructor(
    private readonly modelConfigService: ModelConfigService,
    private readonly modelRouter: ModelRouterService,
    private readonly configService: ConfigService,
  ) {}

  @Get()
  @ApiOperation({
    summary: '获取模型列表',
    description: '获取所有可用的AI模型列表，包括剧本、图片、视频模型',
  })
  @ApiResponse({
    status: 200,
    description: '成功获取模型列表',
    type: GetModelsResponse,
  })
  async getModels(): Promise<GetModelsResponse> {
    console.log('[API] GET /api/creator/models');

    // 场景图比例（由 env 控制，未配置/default 时为 null，前端回退到项目比例）
    const sceneImageAspectRatio = resolveSceneAspectRatio(
      this.configService.get<string>('CREATOR_SCENE_IMAGE_ASPECT_RATIO'),
    );

    // 读取实时 model.json 配置，获取当前已启用的变体 ID 集合
    const allConfigs = this.modelConfigService.getAllModelConfigs();
    const enabledVariantIds = new Set<string>();
    for (const config of allConfigs) {
      for (const variant of config.variants || []) {
        if (variant.enabled) {
          enabledVariantIds.add(variant.id);
        }
      }
    }

    // 正文输出预算映射（一次扫描全部 model.json，避免每个变体重复读盘）
    const outputTokenBudgetMap = this.modelConfigService.getOutputTokenBudgetMap();

    // 优先从新的 AI SDK ModelRouter 获取模型
    const sdkModels = this.modelRouter.getAvailableModels();
    if (sdkModels.length > 0) {
      const models: ModelItem[] = sdkModels
        .map((m) => {
          const adapter = this.modelRouter.getAdapter(m.modelId);
          const config = adapter?.config;
          const variant = config?.variants?.find((v) => v.id === m.modelId);
          const provider = this.modelConfigService.findProviderByVariantId(
            m.modelId,
          );
          return {
            id: m.modelId,
            name: variant?.name || m.modelName,
            type: m.modelType as 'text' | 'image' | 'video' | 'music' | 'voice',
            // 优先取 variant 的能力描述（model.json 中配置），回退到模型名
            description:
              variant?.description || config?.modelName || m.modelName,
            enabled: m.enabled,
            duration: variant?.duration,
            supports: variant?.supports,
            priceType: variant?.priceType,
            price: variant?.price,
            creditPrice: variant?.credit_price,
            creditPrice1080p: variant?.credit_price_1080p,
            resolutionPrices: variant?.resolution_prices,
            provider,
            concurrentLimit: (variant as any)?.concurrent_limit,
            rpm: (variant as any)?.rpm,
            ipm: (variant as any)?.ipm,
            recommended: (variant as any)?.recommended === true || undefined,
            reasoning: (variant as any)?.reasoning === true || undefined,
            // 单次调用正文预算（maxOutputTokens − 推理缓冲）：前端片段生成据此决定每批拍数
            outputTokenBudget: outputTokenBudgetMap.get(m.modelId),
            requestTimeoutMs: (variant as any)?.requestTimeoutMs,
            isVariant: !!variant,
          };
        })
        // 只保留变体（对应 model.json 中 variants 的定义），过滤掉主适配器 ID
        .filter(
          (m) =>
            m.isVariant && ['text', 'image', 'video', 'music'].includes(m.type),
        )
        // 根据实时 model.json 过滤掉已禁用的变体（防止 ModelRouter 缓存未刷新）
        .filter((m) => enabledVariantIds.has(m.id))
        .map((m) => {
          const { isVariant, ...rest } = m as any;
          return rest;
        });

      const imageModels = models.filter((m) => m.type === 'image');
      console.log(
        `[ModelsController] 从 AI SDK 返回 ${models.length} 个模型，其中图片模型 ${imageModels.length} 个:`,
        imageModels.map((m) => `${m.id}(${m.name})`).join(', '),
      );
      return {
        success: true,
        data: { models, sceneImageAspectRatio },
      };
    }

    // 回退到 ModelConfigService
    const enabledVariants = this.modelConfigService.getEnabledVariants();

    // 转换为ModelItem格式
    const models: ModelItem[] = enabledVariants.map((variant) => ({
      id: variant.id,
      name: variant.name,
      type: variant.type,
      description: variant.description,
      enabled: variant.enabled,
      duration: variant.duration,
      supports: variant.supports,
      priceType: variant.priceType,
      price: variant.price,
      creditPrice: variant.creditPrice,
      creditPrice1080p: variant.creditPrice1080p,
      resolutionPrices: variant.resolutionPrices,
      concurrentLimit: variant.concurrentLimit,
      rpm: variant.rpm,
      ipm: variant.ipm,
      recommended: (variant as any).recommended === true || undefined,
      reasoning: (variant as any).reasoning === true || undefined,
      outputTokenBudget: outputTokenBudgetMap.get(variant.id),
      requestTimeoutMs: (variant as any).requestTimeoutMs,
      provider: this.modelConfigService.findProviderByVariantId(variant.id),
    }));

    // 如果没有任何启用的模型，返回空数组
    if (models.length === 0) {
      console.warn('[ModelsController] 没有可用的模型，返回空数组');
      return {
        success: true,
        data: { models: [], sceneImageAspectRatio },
      };
    }

    console.log(`[ModelsController] 返回 ${models.length} 个模型`);

    return {
      success: true,
      data: { models, sceneImageAspectRatio },
    };
  }
}
