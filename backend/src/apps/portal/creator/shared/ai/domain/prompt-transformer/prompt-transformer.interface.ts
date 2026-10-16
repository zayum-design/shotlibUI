/**
 * 提示词转换上下文
 */
export interface PromptTransformContext {
  /** 任务类型（video / image / text） */
  taskType?: string;
  /** 具体模型 ID */
  modelId?: string;
  /** 操作类型（frames_to_video / references_to_video / generate 等） */
  operation?: string;
  /** 模型能力支持配置（用于消除硬编码模型 ID 匹配） */
  supports?: Record<string, any>;
}

/**
 * 提示词转换器接口
 * 各厂商实现此接口，将本地统一格式的提示词转换为 API 所需的格式
 */
export interface IPromptTransformer {
  /**
   * 转换提示词
   * @param prompt 原始提示词
   * @param context 转换上下文
   * @returns 转换后的提示词
   */
  transform(prompt: string, context?: PromptTransformContext): string;
}
