/**
 * Bull 任务队列 API（async 提交后的 jobId 轮询/取消）
 *
 * 端点与响应字段对照 backend queue-status.controller.ts
 * （GET job/:id 返回 data 含 state/result/failedReason/progress/queue）。
 */

import { apiRequest, buildUrl } from './client';
import type { ApiResponse, JobQueueInfo } from '../contracts/types';

/** 任务状态（Bull job.getState()） */
export type JobState = 'waiting' | 'active' | 'delayed' | 'completed' | 'failed' | 'paused';

/** GET /queue/job/:jobId 响应 data（逐字段对照 queue-status.controller.ts:90 返回结构） */
export interface JobStatusData {
  jobId: string;
  state: JobState;
  /** 任务完成返回值（完成态含产物，如图像/剧本生成结果） */
  result?: any;
  /** 任务提交时的原始 data（含 model/episodeId/progress.taskId 等） */
  data?: any;
  failedReason?: string;
  /** Bull progress（可为 number 或对象 {taskId?...}，轮询时从中挖远端 taskId） */
  progress?: any;
  attemptsMade?: number;
  timestamp?: number;
  processedOn?: number;
  finishedOn?: number;
  /** 并发队列信息（任务未终态且能识别 variant 时返回） */
  queue?: JobQueueInfo;
}

/**
 * GET /api/creator/queue/job/:jobId
 * 查询 Bull 任务状态（3s 间隔 workerSleep 轮询，由调用方控制）
 */
export async function getJobStatusApi(jobId: string): Promise<ApiResponse<JobStatusData>> {
  console.log('[pilot-api] GET /api/creator/queue/job/{jobId} jobId:', jobId);
  return apiRequest<JobStatusData>(
    buildUrl('/api/creator/queue/job/{jobId}', { jobId }),
    { method: 'GET' },
  );
}

/**
 * POST /api/creator/queue/job/:jobId/cancel
 * 取消排队中任务（仅 waiting/delayed 可取消，执行中尽力而为）
 */
export async function cancelQueueJobApi(jobId: string): Promise<ApiResponse<{ cancelled: boolean }>> {
  console.log('[pilot-api] POST /api/creator/queue/job/{jobId}/cancel jobId:', jobId);
  return apiRequest<{ cancelled: boolean }>(
    buildUrl('/api/creator/queue/job/{jobId}/cancel', { jobId }),
    { method: 'POST', body: {} },
  );
}
