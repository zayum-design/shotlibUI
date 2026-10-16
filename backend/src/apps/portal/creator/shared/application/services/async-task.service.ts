import { Injectable, HttpException, HttpStatus } from '@nestjs/common';
import type { Queue } from 'bull';
import { randomUUID } from 'crypto';
import { CostPolicy } from '@/shared/billing/cost-policy';
import { AiGenerationUtilsService } from './ai-generation-utils.service';

/**
 * 异步任务调度服务
 * 封装 preview/async/sync 三段式执行模式中的 async/sync 部分
 */
@Injectable()
export class AsyncTaskService {
  constructor(
    private readonly costPolicy: CostPolicy,
    private readonly utilsService: AiGenerationUtilsService,
  ) {}

  /**
   * 执行 async 或 sync 任务
   * @param options 执行选项
   * @returns 任务结果或 jobId
   */
  async execute<T>(options: {
    /** 是否异步模式 */
    async: boolean | undefined;
    /** Bull 队列实例（可选，未提供时回退同步） */
    aiQueue?: Queue;
    /** 当前用户ID */
    memberId?: number;
    /** 模型ID */
    modelId: string;
    /** 任务类型（用于积分扣减） */
    taskType: string;
    /** 队列 job 类型 */
    jobType: string;
    /** 队列 payload（不含 memberId/credits） */
    jobPayload: Record<string, any>;
    /** 同步执行器 */
    syncExecutor: () => Promise<T>;
    /** 从同步结果中提取 taskId（用于积分扣减） */
    extractTaskId: (result: T) => string;
    /** 同步模式失败时的默认 taskId */
    fallbackTaskId: string;
    /** 项目类型（用于AI资产目录隔离） */
    projectType?: string;
    /** 项目ID（用于AI资产目录隔离） */
    projectId?: string;
  }): Promise<any> {
    const {
      async: isAsync,
      aiQueue,
      memberId,
      modelId,
      taskType,
      jobType,
      jobPayload,
      syncExecutor,
      extractTaskId,
      fallbackTaskId,
      projectType,
      projectId,
    } = options;

    if (isAsync === true) {
      // Redis 未启用时回退到同步调用
      if (!aiQueue) {
        const result = await syncExecutor();
        await this.deductCredits(
          memberId,
          modelId,
          extractTaskId(result) || fallbackTaskId,
          taskType,
        );
        return result;
      }

      const provider = this.utilsService.resolveModelProvider(modelId);

      const job = await aiQueue.add(
        jobType,
        {
          memberId,
          credits: {
            provider,
            variantId: modelId,
            taskType,
          },
          projectType,
          projectId,
          ...jobPayload,
        },
        { jobId: randomUUID() },
      );

      // 异步模式：job 创建后立即扣减积分
      if (memberId) {
        try {
          await this.costPolicy.deduct({
            userId: memberId,
            provider,
            variantId: modelId,
            taskId: String(job.id),
            taskType,
          });
        } catch (creditError: any) {
          await job.remove();
          throw new HttpException(
            creditError.message || '积分不足',
            HttpStatus.BAD_REQUEST,
          );
        }
      }

      return {
        success: true,
        data: { jobId: job.id, status: 'queued' },
      };
    }

    // 同步模式
    const result = await syncExecutor();
    await this.deductCredits(
      memberId,
      modelId,
      extractTaskId(result) || fallbackTaskId,
      taskType,
    );
    return result;
  }

  private async deductCredits(
    memberId: number | undefined,
    modelId: string,
    taskId: string,
    taskType: string,
  ): Promise<void> {
    return this.utilsService.deductCredits(
      memberId,
      modelId,
      taskId,
      taskType,
      'AsyncTaskService',
    );
  }
}
