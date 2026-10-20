import { Injectable, Logger } from '@nestjs/common';
import { ModelRouterService } from '@/shared/ai/application/model-router.service';
import { UnifiedModelResponse } from '@/shared/ai/domain/types/unified-response.type';
import {
  PollingConfig,
  DEFAULT_POLLING_CONFIG,
  normalizeTaskStatus,
} from './polling-strategy.type';
import { TaskStatus } from '@/shared/ai/domain/types/task-status.enum';
import {
  PollingTimeoutException,
  AsyncTaskFailedException,
} from '@/shared/ai/domain/exceptions/model.exception';

/**
 * 轮询管理器
 *
 * 统一处理异步任务的轮询逻辑
 * 支持后端轮询直到任务完成
 */
@Injectable()
export class PollingManagerService {
  private readonly logger = new Logger(PollingManagerService.name);

  constructor(private readonly modelRouter: ModelRouterService) {}

  /**
   * 等待异步任务完成
   *
   * @param taskId 任务ID
   * @param modelId 模型ID
   * @param config 轮询配置
   */
  async waitForCompletion(
    taskId: string,
    modelId: string,
    config?: PollingConfig,
  ): Promise<UnifiedModelResponse> {
    const mergedConfig = { ...DEFAULT_POLLING_CONFIG, ...config };
    const startTime = Date.now();
    let attempts = 0;

    this.logger.log(
      `[PollingManager] 开始轮询: taskId=${taskId}, modelId=${modelId}, interval=${mergedConfig.interval}ms, maxAttempts=${mergedConfig.maxAttempts}`,
    );

    while (attempts < mergedConfig.maxAttempts) {
      // 检查总超时
      if (Date.now() - startTime > mergedConfig.timeout) {
        throw new PollingTimeoutException(taskId, modelId, attempts);
      }

      attempts++;

      try {
        const response = await this.modelRouter.queryAsyncTask(taskId, modelId);

        if (!response.success) {
          // 厂商明确标记不可重试的失败（典型：ComfyUI 任务已取消/已中断/已丢失）
          // 必须立即终止——继续轮询会让已取消的任务空转占住并发许可直到超时
          // （实测：取消后每 10s 轮询一次「任务已取消或丢失」，空转 30 分钟卡死整个队列）
          if (response.error?.retryable === false) {
            this.logger.warn(
              `[PollingManager] 不可重试失败，终止轮询: taskId=${taskId}, reason=${response.error?.message}`,
            );
            throw new AsyncTaskFailedException(
              taskId,
              modelId,
              response.error?.message || '任务失败（不可重试）',
            );
          }
          this.logger.warn(
            `[PollingManager] 查询失败: ${response.error?.message}`,
          );
          // 查询失败但不终止，继续轮询
        } else {
          const status = response.data.status || TaskStatus.PENDING;
          const normalizedStatus =
            typeof status === 'string' ? normalizeTaskStatus(status) : status;

          // 计算进度
          const progress = this.calculateProgress(
            normalizedStatus,
            attempts,
            mergedConfig.maxAttempts,
          );
          if (config?.onProgress) {
            config.onProgress(progress);
          }

          this.logger.debug(
            `[PollingManager] taskId=${taskId}, status=${normalizedStatus}, progress=${progress}%, attempts=${attempts}`,
          );

          // 任务完成
          if (normalizedStatus === TaskStatus.COMPLETED) {
            this.logger.log(
              `[PollingManager] 任务完成: taskId=${taskId}, 共轮询${attempts}次`,
            );
            return {
              ...response,
              data: {
                ...response.data,
                status: TaskStatus.COMPLETED,
                progress: 100,
              },
            };
          }

          // 任务失败
          if (
            normalizedStatus === TaskStatus.FAILED ||
            normalizedStatus === TaskStatus.CANCELED
          ) {
            const errorMessage =
              response.data.extra?.error?.message ||
              response.error?.message ||
              '任务失败';
            this.logger.error(
              `[PollingManager] 任务失败: taskId=${taskId}, reason=${errorMessage}`,
            );
            throw new AsyncTaskFailedException(taskId, modelId, errorMessage);
          }

          // 任务超时
          if (normalizedStatus === TaskStatus.TIMEOUT) {
            throw new PollingTimeoutException(taskId, modelId, attempts);
          }
        }
      } catch (error) {
        // 如果是已知的轮询异常，直接抛出
        if (
          error instanceof PollingTimeoutException ||
          error instanceof AsyncTaskFailedException
        ) {
          throw error;
        }

        this.logger.warn(
          `[PollingManager] 轮询异常: ${error.message}, 继续重试...`,
        );
      }

      // 等待后再次轮询
      const currentInterval =
        mergedConfig.interval *
        Math.pow(mergedConfig.backoffMultiplier, Math.min(attempts - 1, 10));
      await this.sleep(currentInterval);
    }

    // 超过最大轮询次数
    throw new PollingTimeoutException(taskId, modelId, attempts);
  }

  /**
   * 计算进度百分比
   */
  private calculateProgress(
    status: TaskStatus,
    attempts: number,
    maxAttempts: number,
  ): number {
    switch (status) {
      case TaskStatus.PENDING:
        return Math.min(5, Math.floor((attempts / maxAttempts) * 100));
      case TaskStatus.RUNNING:
        // 从10%开始，随着轮询次数增加
        return Math.min(90, 10 + Math.floor((attempts / maxAttempts) * 80));
      case TaskStatus.COMPLETED:
        return 100;
      case TaskStatus.FAILED:
      case TaskStatus.CANCELED:
        return 0;
      default:
        return Math.min(50, Math.floor((attempts / maxAttempts) * 100));
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
