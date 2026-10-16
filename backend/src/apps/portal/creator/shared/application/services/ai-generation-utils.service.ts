import { Injectable } from '@nestjs/common';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import { ModelMetadataService } from '@/shared/ai/application/model-metadata.service';
import { CostPolicy } from '@/shared/billing/cost-policy';

/**
 * AI 生成工具服务
 * 为广告、MV、短剧等 AI 生成 Controller 提供公共工具方法
 */
@Injectable()
export class AiGenerationUtilsService {
  constructor(
    private readonly modelConfigService: ModelConfigService,
    private readonly modelMetadataService: ModelMetadataService,
    private readonly costPolicy: CostPolicy,
  ) {}

  /**
   * 脱敏 API Key
   */
  maskApiKey(value: string): string {
    if (!value || value.length <= 8) return '***';
    return value.substring(0, 4) + '****' + value.substring(value.length - 4);
  }

  /**
   * 获取默认图片模型 ID
   */
  getDefaultImageModelId(): string {
    return this.modelMetadataService.getDefaultModelId('image') || '';
  }

  /**
   * 获取默认视频模型 ID
   */
  getDefaultVideoModelId(): string {
    return this.modelMetadataService.getDefaultModelId('video') || '';
  }

  /**
   * 根据模型 ID 解析提供商 ID
   */
  resolveModelProvider(modelId: string): string {
    return (
      this.modelConfigService.findProviderByVariantId(modelId) || 'volcengine'
    );
  }

  /**
   * 计算图片尺寸
   */
  calcImageSize(aspectRatio: string): { width: number; height: number } {
    const MAX_SIDE = 2048;
    const parts = aspectRatio.split(':').map(Number);
    if (parts.length !== 2 || parts.some(isNaN) || parts.some((v) => v <= 0)) {
      return { width: MAX_SIDE, height: MAX_SIDE };
    }
    const [w, h] = parts;
    if (w >= h) {
      const width = MAX_SIDE;
      const height = Math.round(MAX_SIDE * (h / w));
      return { width, height };
    } else {
      const height = MAX_SIDE;
      const width = Math.round(MAX_SIDE * (w / h));
      return { width, height };
    }
  }

  /**
   * 积分扣减辅助方法
   */
  async deductCredits(
    memberId: number | undefined,
    modelId: string,
    taskId: string,
    taskType: string,
    logPrefix = 'AiGeneration',
  ): Promise<void> {
    if (!memberId) return;
    const provider = this.resolveModelProvider(modelId);
    try {
      await this.costPolicy.deduct({
        userId: memberId,
        provider,
        variantId: modelId,
        taskId,
        taskType,
      });
    } catch (error: any) {
      console.error(
        `[${logPrefix}] ${taskType} 积分扣减失败: ${error.message}`,
      );
    }
  }
}
