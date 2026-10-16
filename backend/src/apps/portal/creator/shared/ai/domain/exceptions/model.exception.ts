/**
 * 统一模型异常体系
 * 所有模型相关异常的基础类
 */

export class ModelException extends Error {
  public readonly code: string;
  public readonly statusCode: number;
  public readonly retryable: boolean;
  public readonly details?: any;

  constructor(
    message: string,
    code: string = 'MODEL_ERROR',
    statusCode: number = 500,
    retryable: boolean = false,
    details?: any,
  ) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.statusCode = statusCode;
    this.retryable = retryable;
    this.details = details;

    // 保持堆栈跟踪
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, this.constructor);
    }
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      statusCode: this.statusCode,
      retryable: this.retryable,
      details: this.details,
    };
  }
}

/**
 * 模型未找到
 */
export class ModelNotFoundException extends ModelException {
  constructor(modelId: string) {
    super(`模型未找到: ${modelId}`, 'MODEL_NOT_FOUND', 404, false, { modelId });
  }
}

/**
 * 模型不可用（熔断触发或健康检查失败）
 * 注意：message 对外暴露，不应包含敏感信息如模型 ID
 */
export class ModelUnavailableException extends ModelException {
  constructor(modelId: string, reason?: string) {
    super(
      reason || '模型服务暂时不可用，请稍后重试',
      'MODEL_UNAVAILABLE',
      503,
      true,
      { modelId, reason },
    );
  }
}

/**
 * 模型超时
 */
export class ModelTimeoutException extends ModelException {
  constructor(modelId: string, timeoutMs: number) {
    super(
      `模型响应超时: ${modelId} (超过 ${timeoutMs}ms)`,
      'MODEL_TIMEOUT',
      504,
      true,
      { modelId, timeoutMs },
    );
  }
}

/**
 * 模型配额超限
 */
export class ModelQuotaExceededException extends ModelException {
  constructor(modelId: string) {
    super(`模型配额已用完: ${modelId}`, 'MODEL_QUOTA_EXCEEDED', 429, true, {
      modelId,
    });
  }
}

/**
 * 内容被过滤
 */
export class ModelContentFilteredException extends ModelException {
  constructor(modelId: string, reason?: string) {
    super(
      `内容被模型过滤: ${modelId}${reason ? ` - ${reason}` : ''}`,
      'CONTENT_FILTERED',
      400,
      false,
      { modelId, reason },
    );
  }
}

/**
 * 参数错误
 */
export class ModelParameterException extends ModelException {
  constructor(message: string, details?: any) {
    super(`参数错误: ${message}`, 'INVALID_PARAMETERS', 400, false, details);
  }
}

/**
 * 异步任务失败
 */
export class AsyncTaskFailedException extends ModelException {
  constructor(taskId: string, modelId: string, errorMessage?: string) {
    super(
      `异步任务失败: ${taskId}${errorMessage ? ` - ${errorMessage}` : ''}`,
      'ASYNC_TASK_FAILED',
      500,
      true,
      { taskId, modelId, errorMessage },
    );
  }
}

/**
 * 所有fallback模型都失败
 */
export class AllFallbacksFailedException extends ModelException {
  constructor(
    originalModelId: string,
    attemptedModels: string[],
    lastError?: string,
  ) {
    super(
      `所有fallback模型均失败，原始模型: ${originalModelId}. 已尝试: ${attemptedModels.join(', ')}${lastError ? `. 最后错误: ${lastError}` : ''}`,
      'ALL_FALLBACKS_FAILED',
      503,
      false,
      { originalModelId, attemptedModels, lastError },
    );
  }
}

/**
 * 轮询超时
 */
export class PollingTimeoutException extends ModelException {
  constructor(taskId: string, modelId: string, maxAttempts: number) {
    super(
      `轮询超时: 任务 ${taskId} 在 ${maxAttempts} 次轮询后仍未完成`,
      'POLLING_TIMEOUT',
      504,
      false,
      { taskId, modelId, maxAttempts },
    );
  }
}
