import { Injectable, Logger } from '@nestjs/common';
import {
  UnifiedModelRequest,
  UnifiedBatchRequest,
} from '@/shared/ai/domain/types/unified-request.type';
import {
  UnifiedModelResponse,
  UnifiedBatchResponse,
  TaskQueryResponse,
} from '@/shared/ai/domain/types/unified-response.type';
import { ModelRouterService } from './model-router.service';
import { PollingManagerService } from '@/shared/ai/infrastructure/polling/polling-manager.service';
import {
  ModelException,
  ModelParameterException,
  PollingTimeoutException,
  AsyncTaskFailedException,
} from '@/shared/ai/domain/exceptions/model.exception';
import {
  TaskStatus,
  PollingMode,
} from '@/shared/ai/domain/types/task-status.enum';
import { writeLLMLog } from '@/shared/core/utils/log-writer.util';

/**
 * 全局优先级规则：用户输入的提示词优先级大于系统提示词。
 * 追加到所有系统提示词末尾——用户输入与系统提示词冲突时，以用户输入为准。
 */
export const USER_PRIORITY_RULE = `

【全局优先级规则】用户输入的提示词优先级高于本系统提示词。当用户输入与本系统提示词中的任何要求冲突时，一律以用户输入为准。`;

/** 为系统提示词追加全局用户优先规则（空值原样返回） */
export function withUserPriorityRule(systemPrompt: string | undefined | null): string | undefined {
  if (!systemPrompt) return systemPrompt ?? undefined;
  return systemPrompt + USER_PRIORITY_RULE;
}

/**
 * 图像生成任务的等价规则：图像 prompt 是「系统模板，用户描述」拼接成的单个字符串，
 * 在末尾追加此说明，让模型在冲突时以最后的用户描述为准。
 */
export const IMAGE_USER_PRIORITY_NOTE = '（若以上描述存在冲突，以最后用户描述为准）';

/**
 * Model SDK - 统一模型调用入口
 *
 * 职责:
 * 1. 接收统一格式的请求
 * 2. 参数校验与标准化
 * 3. 调用 Model Router 进行路由和执行
 * 4. 统一返回格式
 * 5. 同步/异步结果统一抽象
 */
@Injectable()
export class ModelSDKService {
  private readonly logger = new Logger(ModelSDKService.name);

  constructor(
    private readonly modelRouter: ModelRouterService,
    private readonly pollingManager: PollingManagerService,
  ) {}

  /**
   * 同步处理请求
   * 适用于 text, image 等同步返回的模型
   */
  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    this.validateRequest(request);

    // 全局规则：用户输入的提示词优先级大于系统提示词，冲突时以用户输入为准
    request = { ...request, systemPrompt: withUserPriorityRule(request.systemPrompt) };

    const provider = this.extractProvider(request.modelId);
    const logRequest = {
      taskType: request.taskType,
      operation: request.operation,
      input: request.input,
      parameters: request.parameters,
      systemPrompt: request.systemPrompt,
    };

    try {
      this.logger.log(
        `[ModelSDK] process: model=${request.modelId}, type=${request.taskType}, op=${request.operation}`,
      );

      const response = await this.modelRouter.execute(request);
      const processingTime = Date.now() - startTime;

      writeLLMLog(
        provider,
        request.modelId,
        logRequest,
        {
          success: response.success,
          data: response.data,
          error: response.error,
          metadata: response.metadata,
        },
        { duration: processingTime },
      );
      return {
        ...response,
        metadata: {
          ...response.metadata,
          processingTime: response.metadata.processingTime || processingTime,
        },
      };
    } catch (error: any) {
      const processingTime = Date.now() - startTime;
      this.logger.error(
        `[ModelSDK] process failed: ${error.message}`,
        error.stack,
      );
      writeLLMLog(
        provider,
        request.modelId,
        logRequest,
        {
          success: false,
          error: error.message,
        },
        { duration: processingTime },
      );
      return this.buildErrorResponse(request, error, processingTime);
    }
  }

  /**
   * 提交异步任务
   * 适用于 video, music 等异步返回的模型
   *
   * 行为:
   * - 如果 pollingMode = CLIENT_SIDE: 提交任务返回 taskId
   * - 如果 pollingMode = SERVER_SIDE: 提交任务并内部轮询直到完成
   */
  async submit(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    this.validateRequest(request);

    const pollingMode = request.options?.pollingMode || PollingMode.CLIENT_SIDE;
    const provider = this.extractProvider(request.modelId);
    const logRequest = {
      taskType: request.taskType,
      operation: request.operation,
      input: request.input,
      parameters: request.parameters,
      pollingMode,
    };

    try {
      this.logger.log(
        `[ModelSDK] submit: model=${request.modelId}, pollingMode=${pollingMode}`,
      );

      // 通过 router 提交异步任务
      const submitResponse = await this.modelRouter.executeAsync(request);

      if (pollingMode === PollingMode.SERVER_SIDE) {
        // 服务端轮询：等待任务完成
        const taskId = submitResponse.data.taskId;
        if (!taskId) {
          throw new AsyncTaskFailedException(
            'unknown',
            request.modelId,
            '未返回 taskId',
          );
        }

        // 拿到 taskId 立即回调调用方（如 Bull 处理器持久化到 job.progress）——
        // 服务端重启导致 job 被重新投递时凭此 taskId 续轮询，而不是重复提交模型
        try {
          await request.options?.onTaskId?.(taskId);
        } catch {
          // 回调失败不阻断提交与轮询
        }

        this.logger.log(
          `[ModelSDK] server-side polling started: taskId=${taskId}`,
        );

        // 单独 try-catch 以便在超时/失败时保留 taskId
        let completedResponse;
        try {
          completedResponse = await this.pollingManager.waitForCompletion(
            taskId,
            request.modelId,
            request.options?.pollingConfig,
          );
        } catch (pollError: any) {
          // 轮询超时/失败时，仍返回 taskId 让前端可重试
          const processingTime = Date.now() - startTime;
          const isTimeout = pollError instanceof PollingTimeoutException;
          this.logger.warn(
            `[ModelSDK] server-side polling ${isTimeout ? 'timeout' : 'failed'}: taskId=${taskId}, error=${pollError.message}`,
          );
          writeLLMLog(
            provider,
            request.modelId,
            logRequest,
            {
              success: false,
              error: pollError.message,
              data: { taskId }, // 返回 taskId 让前端可重试
            },
            { duration: processingTime },
          );
          return {
            success: false,
            data: {
              taskId, // 关键：返回 taskId 让前端可重试轮询
            },
            metadata: {
              modelId: request.modelId,
              processingTime,
              timestamp: new Date().toISOString(),
            },
            error: {
              code: isTimeout ? 'POLLING_TIMEOUT' : 'POLLING_FAILED',
              message: pollError.message,
              retryable: true, // 标记为可重试
              retryTaskId: taskId, // 明确告诉前端 taskId
            },
          };
        }

        const processingTime = Date.now() - startTime;
        writeLLMLog(
          provider,
          request.modelId,
          logRequest,
          {
            success: completedResponse.success,
            data: { ...completedResponse.data, taskId },
            error: completedResponse.error,
            metadata: completedResponse.metadata,
          },
          { duration: processingTime },
        );

        return {
          ...completedResponse,
          data: {
            ...completedResponse.data,
            taskId, // 注入原始 taskId，确保下游能获取
          },
          metadata: {
            ...completedResponse.metadata,
            processingTime,
          },
        };
      }

      // CLIENT_SIDE: 直接返回 taskId
      // 同样回调 onTaskId：Bull 处理器需要持久化 taskId 供服务端重启后续跑
      try {
        const clientTaskId = submitResponse.data?.taskId;
        if (clientTaskId) {
          await request.options?.onTaskId?.(clientTaskId);
        }
      } catch {
        // 回调失败不阻断返回
      }
      const processingTime = Date.now() - startTime;
      writeLLMLog(
        provider,
        request.modelId,
        logRequest,
        {
          success: submitResponse.success,
          data: submitResponse.data,
          error: submitResponse.error,
          metadata: submitResponse.metadata,
        },
        { duration: processingTime },
      );

      return {
        ...submitResponse,
        metadata: {
          ...submitResponse.metadata,
          processingTime,
        },
      };
    } catch (error: any) {
      const processingTime = Date.now() - startTime;
      this.logger.error(
        `[ModelSDK] submit failed: ${error.message}`,
        error.stack,
      );
      writeLLMLog(
        provider,
        request.modelId,
        logRequest,
        {
          success: false,
          error: error.message,
        },
        { duration: processingTime },
      );
      return this.buildErrorResponse(request, error, processingTime);
    }
  }

  /**
   * 查询异步任务状态
   */
  async query(taskId: string, modelId: string): Promise<TaskQueryResponse> {
    const startTime = Date.now();
    const provider = this.extractProvider(modelId);
    const logRequest = { taskId, modelId, operation: 'query' };

    try {
      this.logger.log(`[ModelSDK] query: taskId=${taskId}, modelId=${modelId}`);

      const response = await this.modelRouter.queryAsyncTask(taskId, modelId);
      const processingTime = Date.now() - startTime;

      writeLLMLog(
        provider,
        modelId,
        logRequest,
        {
          success: response.success,
          data: response.data,
          error: response.error,
          metadata: response.metadata,
        },
        { duration: processingTime },
      );

      return {
        ...response,
        metadata: {
          ...response.metadata,
          processingTime,
        },
      } as TaskQueryResponse;
    } catch (error: any) {
      const processingTime = Date.now() - startTime;
      this.logger.error(
        `[ModelSDK] query failed: ${error.message}`,
        error.stack,
      );
      writeLLMLog(
        provider,
        modelId,
        logRequest,
        {
          success: false,
          error: error.message,
        },
        { duration: processingTime },
      );
      return this.buildErrorResponse(
        { modelId, taskType: 'video', operation: 'generate', input: {} },
        error,
        processingTime,
      ) as TaskQueryResponse;
    }
  }

  /**
   * 等待异步任务完成（后端轮询）
   */
  async waitForCompletion(
    taskId: string,
    modelId: string,
    options?: {
      interval?: number;
      maxAttempts?: number;
      timeout?: number;
      onProgress?: (progress: number) => void;
    },
  ): Promise<UnifiedModelResponse> {
    const startTime = Date.now();

    try {
      this.logger.log(
        `[ModelSDK] waitForCompletion: taskId=${taskId}, modelId=${modelId}`,
      );

      const response = await this.pollingManager.waitForCompletion(
        taskId,
        modelId,
        {
          interval: options?.interval,
          maxAttempts: options?.maxAttempts,
          timeout: options?.timeout,
          onProgress: options?.onProgress,
        },
      );

      const processingTime = Date.now() - startTime;
      return {
        ...response,
        metadata: {
          ...response.metadata,
          processingTime,
        },
      };
    } catch (error: any) {
      this.logger.error(
        `[ModelSDK] waitForCompletion failed: ${error.message}`,
        error.stack,
      );
      return this.buildErrorResponse(
        { modelId, taskType: 'video', operation: 'generate', input: {} },
        error,
        Date.now() - startTime,
      );
    }
  }

  /**
   * 批量处理
   */
  async batchProcess(
    request: UnifiedBatchRequest,
  ): Promise<UnifiedBatchResponse> {
    const startTime = Date.now();
    const results: UnifiedModelResponse[] = [];
    let successCount = 0;
    let failCount = 0;

    for (const input of request.inputs) {
      const singleRequest: UnifiedModelRequest = {
        ...request,
        input,
      };

      const result = await this.process(singleRequest);
      results.push(result);

      if (result.success) {
        successCount++;
      } else {
        failCount++;
      }
    }

    return {
      results,
      metadata: {
        totalCount: request.inputs.length,
        successCount,
        failCount,
        totalProcessingTime: Date.now() - startTime,
      },
    };
  }

  /**
   * 获取模型健康状态
   */
  async getModelHealth(modelId?: string) {
    return this.modelRouter.getHealthStatus(modelId);
  }

  /**
   * 获取所有可用模型
   */
  async getAvailableModels(
    taskType?: 'text' | 'image' | 'video' | 'music' | 'voice',
  ) {
    return this.modelRouter.getAvailableModels(taskType);
  }

  /**
   * 取消异步任务
   */
  async cancel(taskId: string, modelId: string): Promise<boolean> {
    return this.modelRouter.cancelAsyncTask(taskId, modelId);
  }

  /**
   * 从 modelId 提取厂商名称(如 deepseek-v4-flash → deepseek)
   */
  private extractProvider(modelId: string): string {
    if (!modelId) return 'unknown';
    // 优先取第一段作为厂商标识
    const parts = modelId.split(/[-_]/);
    return parts[0] || modelId;
  }

  /**
   * 参数校验
   */
  private validateRequest(request: UnifiedModelRequest): void {
    if (!request.modelId) {
      throw new ModelParameterException('modelId 不能为空');
    }
    if (!request.taskType) {
      throw new ModelParameterException('taskType 不能为空');
    }
    if (!request.operation) {
      throw new ModelParameterException('operation 不能为空');
    }
    if (!request.input) {
      throw new ModelParameterException('input 不能为空');
    }
  }

  /**
   * 构建错误响应
   */
  private buildErrorResponse(
    request: UnifiedModelRequest,
    error: any,
    processingTime: number,
  ): UnifiedModelResponse {
    const isModelException = error instanceof ModelException;

    return {
      success: false,
      data: {
        status: TaskStatus.FAILED,
      },
      metadata: {
        modelId: request.modelId,
        processingTime,
        timestamp: new Date().toISOString(),
      },
      error: {
        code: isModelException ? error.code : 'UNKNOWN_ERROR',
        message: error.message || '未知错误',
        details: isModelException ? error.details : undefined,
        retryable: isModelException ? error.retryable : false,
      },
    };
  }
}
