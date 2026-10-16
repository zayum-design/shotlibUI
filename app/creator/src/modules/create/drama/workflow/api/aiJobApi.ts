/**
 * AI 异步任务通用 API
 * 轮询任务状态
 */
import { buildUrl, apiRequest } from '@/shared/config/api';
import type { ApiResponse } from './types';

// 后端统一队列接口
const AI_QUEUE_BASE = '/api/creator/ai';

export interface JobQueueInfo {
  state: 'running' | 'queued' | 'unknown';
  position?: number; // 排队中：第几位（从 1 开始）
  waitingCount: number;
  runningCount: number;
  max: number;
  avgDurationMs: number;
  etaSeconds?: number; // 预估等待秒数
}

export interface JobStatusResponse {
  jobId: string | number;
  state: string;
  result?: {
    success: boolean;
    data: any;
    duration?: number;
  };
  failedReason?: string;
  attemptsMade: number;
  progress: number;
  timestamp: number;
  processedOn?: number;
  finishedOn?: number;
  queue?: JobQueueInfo;
}

/**
 * 查询异步任务状态
 */
export async function getJobStatusApi(
  jobId: string | number,
): Promise<ApiResponse<JobStatusResponse>> {
  // Creator 侧接口：返回 job 状态 + 并发队列位置/预估耗时（VariantConcurrencyGuard 信息）
  return apiRequest<ApiResponse<JobStatusResponse>>(buildUrl(`/api/creator/queue/job/${jobId}`));
}

/**
 * 通用轮询函数
 * @param jobId 任务ID
 * @param options 轮询选项
 * @returns 任务结果
 */
export interface PollOptions {
  interval?: number;      // 轮询间隔（毫秒），默认 3000
  maxWaitTime?: number;   // 最大等待时间（毫秒），默认 10分钟
  onPoll?: (attempt: number, state: string, queue?: JobQueueInfo) => void;  // 每次轮询回调
}

export async function pollJobStatus<T = any>(
  jobId: string | number,
  options: PollOptions = {},
): Promise<{ success: boolean; data?: T; error?: string }> {
  const { interval = 3000, maxWaitTime = 10 * 60 * 1000, onPoll } = options;
  const startTime = Date.now();
  let attempt = 0;

  while (Date.now() - startTime < maxWaitTime) {
    await new Promise((resolve) => setTimeout(resolve, interval));
    attempt++;

    try {
      const response = await getJobStatusApi(jobId);
      if (!response.success || !response.data) {
        console.warn(`[pollJobStatus] 查询任务状态失败: jobId=${jobId}`);
        continue;
      }

      const job = response.data;
      onPoll?.(attempt, job.state, job.queue);

      if (job.state === 'completed') {
        const result = job.result;
        if (result?.success) {
          return { success: true, data: result.data };
        }
        return { success: false, error: '任务完成但返回结果异常' };
      }

      if (job.state === 'failed') {
        return { success: false, error: job.failedReason || '任务执行失败' };
      }

      // 继续轮询：waiting / active / delayed 等状态
    } catch (error: any) {
      console.warn(`[pollJobStatus] 轮询异常: jobId=${jobId}, error=${error.message}`);
    }
  }

  return { success: false, error: '任务轮询超时' };
}
