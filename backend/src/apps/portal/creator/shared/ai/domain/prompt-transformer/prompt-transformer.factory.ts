import { IPromptTransformer } from './prompt-transformer.interface';
import { AliyunPromptTransformer } from '@/shared/providers/aliyun/aliyun-prompt.transformer';
import { VolcenginePromptTransformer } from '@/shared/providers/volcengine/volcengine-prompt.transformer';

/**
 * 提示词转换器工厂
 * 根据模型 ID 前缀返回对应的厂商提示词转换器
 */
export class PromptTransformerFactory {
  private static readonly transformers: Record<string, IPromptTransformer> = {
    aliyun: new AliyunPromptTransformer(),
    volcengine: new VolcenginePromptTransformer(),
  };

  /**
   * 获取指定模型的提示词转换器
   * @param modelId 模型 ID（如 aliyun-video、volcengine-video）
   * @returns 对应的转换器，若无则返回 undefined
   */
  static getTransformer(modelId: string): IPromptTransformer | undefined {
    const prefix = modelId.split('-')[0];
    return this.transformers[prefix];
  }
}
