import { Injectable } from '@nestjs/common';
import { getMemberEnvValue } from '@/shared/member-env/member-env.context';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import { ModelRouterService } from './model-router.service';
import { IModelAdapter } from '@/shared/ai/domain/types/model-adapter.type';

/**
 * 模型元数据服务
 * 集中提供模型相关的元数据查询，消除 controller/service 中的厂商硬编码
 */
@Injectable()
export class ModelMetadataService {
  constructor(
    private readonly modelConfigService: ModelConfigService,
    private readonly modelRouter: ModelRouterService,
  ) {}

  /**
   * 获取适配器实例
   */
  getAdapter(modelId: string): IModelAdapter | undefined {
    return this.modelRouter.getAdapter(modelId);
  }

  /**
   * 获取 API 文档地址
   */
  getApiDocUrl(modelId: string): string {
    const adapter = this.getAdapter(modelId);
    if (adapter?.getApiDocUrl) {
      return adapter.getApiDocUrl();
    }
    return this.modelConfigService.getVariantApiDocUrl(modelId) || '';
  }

  /**
   * 获取 API Key 环境变量名
   */
  getApiKeyEnv(modelId: string): string {
    const adapter = this.getAdapter(modelId);
    return adapter?.config?.apiKeyEnv || '';
  }

  /**
   * 获取 Base URL
   */
  getBaseUrl(modelId: string): string {
    const adapter = this.getAdapter(modelId);
    if (adapter?.getApiBaseUrl) {
      return adapter.getApiBaseUrl(modelId);
    }
    return this.modelConfigService.getVariantBaseUrl(modelId) || '';
  }

  /**
   * 获取脱敏后的 API Key
   */
  getMaskedApiKey(modelId: string): string {
    const adapter = this.getAdapter(modelId);
    if (adapter?.getMaskedApiKey) {
      return adapter.getMaskedApiKey();
    }
    const env = adapter?.config?.apiKeyEnv;
    if (!env) return '****';
    // SaaS 模式感知:有会员上下文时按该会员自备 Key 脱敏,无上下文回退 env
    const key = getMemberEnvValue(env);
    if (!key || key.length <= 8) return '****';
    return key.substring(0, 4) + '****' + key.substring(key.length - 4);
  }

  /**
   * 获取提示词模板查找路径
   */
  getPromptPaths(modelId: string, promptType: string): string[] {
    const adapter = this.getAdapter(modelId);
    if (adapter?.getPromptPaths) {
      return adapter.getPromptPaths(promptType);
    }
    return [];
  }

  /**
   * 获取默认模型ID（指定类型的第一个 enabled variant）
   */
  getDefaultModelId(
    type: 'text' | 'image' | 'video' | 'music' | 'voice',
  ): string | undefined {
    const variants = this.modelConfigService.getEnabledVariants();
    const match = variants.find((v: any) => v.type === type);
    return match?.id;
  }

  /**
   * 获取模型变体的能力标志（supports），用于按能力判断而非硬编码模型 ID
   */
  getVariantSupports(modelId: string): Record<string, any> | undefined {
    return this.modelConfigService.getVariantSupports(modelId);
  }

  /**
   * 获取多参考图提示词的引用风格：
   * - indexed：提示词用「图1」「图2」序号指代参考图（方舟 seedream、通义 qwen-image 官方规范）
   * - natural：自然语言描述参考图（Gemini/GPT/Grok 系，不依赖序号 token）
   * 配置来源为各供应商 model.json 顶层 referenceNoteStyle，未配置默认 natural。
   */
  getReferenceNoteStyle(modelId: string): 'indexed' | 'natural' {
    return this.modelConfigService.getVariantReferenceNoteStyle(modelId);
  }

  /**
   * 获取模型支持的最大参考图数量（supports.reference_image_max_count）。
   * 未配置时默认 1（保守：仅第一张参考图生效，多传的会被业务层裁剪，
   * 需要多参考的模型在 model.json 显式配置该值启用）。
   */
  getReferenceImageMaxCount(modelId: string): number {
    const supports = this.modelConfigService.getVariantSupports(modelId);
    const max = supports?.reference_image_max_count;
    return typeof max === 'number' && max >= 1 ? Math.floor(max) : 1;
  }
}
