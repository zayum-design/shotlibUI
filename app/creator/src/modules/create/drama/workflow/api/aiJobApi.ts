/**
 * AI 异步任务通用 API
 * 轮询任务状态
 */
import { buildUrl, apiRequest } from '@/shared/config/api';
import { resolveRequestTimeout } from '@/shared/utils/modelTimeout';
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
 * 按项目反查本人在该项目的 Bull 任务列表（jobs-by-project）。
 * 用途：刷新/关浏览器后前端丢失 jobId 时，凭 项目ID + 任务名 + 提交时间窗 找回任务重新接续。
 */
export interface ProjectJobSummary {
  jobId: string | number;
  name: string;
  state: string;
  timestamp: number;
  finishedOn?: number;
  failedReason?: string;
  result?: {
    success: boolean;
    data: any;
    duration?: number;
  };
}

export async function getJobsByProjectApi(
  projectId: string,
  episodeNumber?: number,
): Promise<ApiResponse<ProjectJobSummary[]>> {
  const qs =
    episodeNumber !== undefined ? `?episodeNumber=${encodeURIComponent(String(episodeNumber))}` : '';
  return apiRequest<ApiResponse<ProjectJobSummary[]>>(
    buildUrl(`/api/creator/queue/jobs-by-project/${encodeURIComponent(projectId)}${qs}`),
  );
}

/**
 * 取消仍在排队（未提交模型）的 Bull 任务
 * - waiting/delayed：直接移除 job
 * - active 但在并发守卫等待队列：标记取消，处理器唤醒后中止（不提交模型、不计费）
 * - 已运行：后端返回 400，调用方按失败忽略即可
 */
export async function cancelQueueJobApi(
  jobId: string | number,
): Promise<ApiResponse<{ message: string }>> {
  const resp = await fetch(buildUrl(`/api/creator/queue/job/${jobId}/cancel`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(json?.message || `取消排队任务失败 HTTP ${resp.status}`);
  }
  return json;
}

/**
 * 一键清空本人的视频生成队列(停止批量的兜底)。
 * 清扫:守卫等待队列全清 + 在途 IR 全部中止(省每段 20~95s) + Bull waiting/delayed
 * 视频任务移除 + 活跃任务预置取消标记(其 Bull 重试在检查点被 discard,不再复活)。
 * 场景:多次停止/重启批量后残留的「僵尸排队任务」(jobId 元数据丢失时逐个取消失效)。
 */
export async function clearVideoQueueApi(): Promise<
  ApiResponse<{ cancelledWaiting: number; markedActive: number; removedBull: number }>
> {
  const resp = await fetch(buildUrl('/api/creator/queue/clear-video'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(json?.message || `清空视频队列失败 HTTP ${resp.status}`);
  }
  return json;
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
  /**
   * 本次任务使用的模型 ID（文本模型必传）。
   * 慢速模型（如本机 oMLX 推理，实测整集剧本 28 分钟）在后端声明了
   * requestTimeoutMs 预算——轮询上限按该预算放宽，否则前端会先放弃、
   * 误报「任务轮询超时」，而后端其实已把结果生成好了。
   */
  model?: string;
  onPoll?: (attempt: number, state: string, queue?: JobQueueInfo) => void;  // 每次轮询回调
  /** 任务抽屉条目 ID：传入后把 Bull jobId 写入条目 metadata，
   *  供「请求超时」后的重试按钮反查任务状态/解析 ComfyUI promptId */
  taskEntryId?: string;
}

/**
 * 队列 job 404 时的**任务行兜底**（查终态与产物）
 *
 * 铁律：worker 完成/失败都要把终态与产物回写任务行，前端轮询 404 时查行兜底。
 * 队列 job 被 removeOnComplete / Redis 抖动清掉后 /queue/job/:id 一直 404，
 * 此时直接判失败 = 把**已经付费生成的产物丢掉**，还引导用户重新生成（重复扣费）。
 *
 * 口径与 taskQueueStore.ts 的 fetchLlmTaskRowFallback 一致：
 * 只认行内的终态（completed/failed）；查不到行 / 行内仍在途 → 交回调用方按失败处理。
 * ⚠️ 动态 import：taskQueueStore 会在运行时反过来 import 本模块（避免循环依赖）。
 */
async function fetchTaskRowTerminal(taskEntryId?: string): Promise<{
  status?: string;
  responseData?: Record<string, unknown>;
  errorMessage?: string;
} | null> {
  if (!taskEntryId) return null;
  try {
    const { useTaskQueueStore } = await import('@/shared/stores/taskQueueStore');
    const entry = useTaskQueueStore
      .getState()
      .tasks.find((t) => t.id === taskEntryId);
    const backendId = entry?.metadata?.backendId as number | undefined;
    if (!backendId) return null;
    const { getLlmTaskApi } = await import('@/shared/api/taskHistoryApi');
    const res = await getLlmTaskApi(backendId);
    if (!res?.success || !res.data) return null;
    const row = res.data;
    return {
      status: row.status,
      responseData: row.response_data ?? undefined,
      errorMessage: row.error_message || undefined,
    };
  } catch {
    return null;
  }
}

export async function pollJobStatus<T = any>(
  jobId: string | number,
  options: PollOptions = {},
): Promise<{ success: boolean; data?: T; error?: string }> {
  const { interval = 3000, maxWaitTime = 10 * 60 * 1000, model, onPoll, taskEntryId } = options;
  // 模型级超时预算：慢速模型按后端声明的预算放宽轮询上限（公共层不含厂商知识）
  const effectiveMaxWaitTime = resolveRequestTimeout(model, maxWaitTime);
  const startTime = Date.now();
  let attempt = 0;

  // 轮询开始前先把 jobId 绑定到任务条目**并回写后端任务行**：
  // 页面刷新后任务条目来自后端 llm_tasks 历史，只有后端行里带了 jobId，
  // 恢复逻辑才能凭它反查队列任务并续轮询（否则刷新后任务被判"已终止"）。
  if (taskEntryId) {
    try {
      const { useTaskQueueStore } = await import('@/shared/stores/taskQueueStore');
      useTaskQueueStore.getState().attachJobId(taskEntryId, String(jobId));
    } catch {
      // 写回失败不阻塞轮询
    }
  }

  while (Date.now() - startTime < effectiveMaxWaitTime) {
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

      // 远端任务 ID（ComfyUI prompt_id / Suno taskId）：后端 processor 提交后写进 job.data。
      // 拿到就绑到任务条目上（历史任务显示「任务」chip）+ 回写后端行，刷新后仍在。
      if (taskEntryId) {
        try {
          const jobData = (job as any)?.data as Record<string, unknown> | undefined;
          const remoteId = (jobData?.remoteTaskId || jobData?.sunoTaskId) as
            | string
            | undefined;
          if (remoteId) {
            const { useTaskQueueStore } = await import('@/shared/stores/taskQueueStore');
            useTaskQueueStore
              .getState()
              .attachRemoteTaskId(
                taskEntryId,
                remoteId,
                jobData?.remoteTaskKind as string | undefined,
              );
          }
        } catch {
          // 写回失败不阻塞轮询
        }
      }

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
      // 队列 job 不存在（被清理/Redis 抖动）→ 不再无限等待：
      // 先查后端任务行兜底拿终态与产物（铁律：产物必须落库，轮询 404 时查行）
      if (error?.status === 404) {
        console.warn(
          `[pollJobStatus] 队列任务不存在(jobId=${jobId})，查后端任务行兜底`,
        );
        const row = await fetchTaskRowTerminal(taskEntryId);
        if (
          row?.status === 'completed' &&
          row.responseData &&
          Object.keys(row.responseData).length > 0
        ) {
          console.log(
            `[pollJobStatus] 任务行兜底命中终态 completed(jobId=${jobId})，取回产物`,
          );
          return { success: true, data: row.responseData as T };
        }
        if (row?.status === 'failed') {
          return { success: false, error: row.errorMessage || '任务执行失败' };
        }
        return { success: false, error: '队列任务记录已失效' };
      }
      console.warn(`[pollJobStatus] 轮询异常: jobId=${jobId}, error=${error.message}`);
    }
  }

  return { success: false, error: '任务轮询超时' };
}
