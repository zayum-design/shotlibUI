import { Injectable, Logger } from '@nestjs/common';
import { ModelConfigService } from '../../providers/model-config.service';

interface QueueEntry {
  jobId?: string;
  memberId?: number;
  enqueuedAt: number;
  /**
   * 名额领取方式：
   * - 普通唤醒（release 传递名额）：计数 +1，processor 拿到的 release 会 -1 并唤醒下一个
   * - cancelled=true（cancelWaiting 专用）：计数不变，resolve 一个 no-op release——
   *   被取消的 job 从未真正运行，名额由 cancelWaiting 直接转交给队列下一个等待者，
   *   避免「取消的 job 占一个计数 + release 又唤醒下一个」造成并发超额（实测 count=3/1）
   */
  resolve: (cancelled?: boolean) => void;
}

export interface JobQueueInfo {
  state: 'running' | 'queued' | 'unknown';
  position?: number; // 排队中：第几位（从 1 开始）
  waitingCount: number;
  runningCount: number;
  max: number;
  avgDurationMs: number;
}

/**
 * 按 variant 控制同时运行的任务数
 * 基于内存信号量，适用于单实例部署
 * 多实例部署需升级为 Redis 分布式信号量
 */
@Injectable()
export class VariantConcurrencyGuard {
  private readonly logger = new Logger(VariantConcurrencyGuard.name);
  /** variantId -> 当前运行中的任务计数 */
  private readonly runningCounts = new Map<string, number>();
  /** variantId -> 等待队列（结构化，含 jobId/memberId 供位置查询） */
  private readonly waitQueues = new Map<string, QueueEntry[]>();
  /** 全局正在运行的 jobId 集合（跨 variant） */
  private readonly activeJobs = new Set<string>();
  /** 已被用户取消、等待处理器唤醒后确认的 jobId 集合 */
  private readonly cancelledJobs = new Set<string>();
  /** variantId -> 最近完成时长环形缓冲（ms），用于预估等待 */
  private readonly durations = new Map<string, number[]>();
  /**
   * jobId -> 已持有的并发租约（视频延迟自轮询任务跨唤醒幂等持锁）。
   * 视频任务提交拍 acquireKeyed 后,后续轮询拍(Bull 重试重新进入处理器)不再重复
   * 抢名额;任务终态/被外部移除时由 releaseByJobId 释放,防租约泄漏占死并发名额。
   */
  private readonly keyedLeases = new Map<
    string,
    { variantId: string; release: () => void }
  >();

  /** 模型类型默认并发数 */
  private static readonly DEFAULT_LIMITS: Record<string, number> = {
    video: 5,
    music: 3,
  };

  /** 历史时长环形缓冲容量 */
  private static readonly DURATION_BUFFER = 20;

  /** 无历史数据时的默认单任务时长（ms），用于预估兜底 */
  private static readonly DEFAULT_AVG_DURATION_MS = 60000;

  constructor(private readonly modelConfigService: ModelConfigService) {}

  /**
   * 获取 variant 的并发许可（阻塞直到有空位）
   * @param variantId 模型变体 ID
   * @param modelType 模型类型（用于获取默认并发数）
   * @param context 可选 { jobId, memberId }，用于队列位置查询
   * @returns 释放函数（在 finally 中调用）
   */
  async acquire(
    variantId: string,
    modelType?: string,
    context?: { jobId?: string; memberId?: number },
  ): Promise<() => void> {
    const maxConcurrent = this.getMax(variantId, modelType);
    const current = this.runningCounts.get(variantId) ?? 0;
    const jobId = context?.jobId;

    if (current < maxConcurrent) {
      this.runningCounts.set(variantId, current + 1);
      if (jobId) this.activeJobs.add(jobId);
      const runStartedAt = Date.now();
      this.logger.log(
        `[acquire] variant=${variantId} job=${jobId ?? '-'} count=${current + 1}/${maxConcurrent}`,
      );
      return () => this.release(variantId, jobId, runStartedAt);
    }

    // 需要排队
    return new Promise<() => void>((resolve) => {
      const queue = this.waitQueues.get(variantId) ?? [];
      const entry: QueueEntry = {
        jobId,
        memberId: context?.memberId,
        enqueuedAt: Date.now(),
        resolve: (cancelled = false) => {
          if (cancelled) {
            // 被取消的唤醒：不占运行计数，processor 端拿到 no-op release
            // （finally 里调用 release() 不会重复减计数/重复唤醒）
            resolve(() => {});
            return;
          }
          const c = this.runningCounts.get(variantId) ?? 0;
          this.runningCounts.set(variantId, c + 1);
          if (entry.jobId) this.activeJobs.add(entry.jobId);
          const runStartedAt = Date.now();
          this.logger.log(
            `[acquire] variant=${variantId} job=${entry.jobId ?? '-'} count=${c + 1}/${maxConcurrent} (wakeup from queue)`,
          );
          resolve(() => this.release(variantId, entry.jobId, runStartedAt));
        },
      };
      queue.push(entry);
      this.waitQueues.set(variantId, queue);
      this.logger.log(
        `[acquire] variant=${variantId} job=${jobId ?? '-'} at capacity ${current}/${maxConcurrent}, queuing pos=${queue.length}`,
      );
    });
  }

  private release(
    variantId: string,
    jobId?: string,
    runStartedAt?: number,
  ): void {
    const newCount = Math.max(0, (this.runningCounts.get(variantId) ?? 0) - 1);
    this.runningCounts.set(variantId, newCount);
    if (jobId) this.activeJobs.delete(jobId);

    if (runStartedAt) {
      this.recordDuration(variantId, Date.now() - runStartedAt);
    }

    this.logger.log(
      `[release] variant=${variantId} job=${jobId ?? '-'} count=${newCount}`,
    );

    // 唤醒队列中的下一个等待者
    const queue = this.waitQueues.get(variantId);
    if (queue && queue.length > 0) {
      const next = queue.shift()!;
      if (queue.length === 0) {
        this.waitQueues.delete(variantId);
      }
      next.resolve();
    }
  }

  /** 获取当前运行计数（供监控/日志用） */
  getRunningCount(variantId: string): number {
    return this.runningCounts.get(variantId) ?? 0;
  }

  /**
   * 按 jobId 幂等获取并发许可（视频延迟自轮询任务专用）：
   * 同一 jobId 首次调用真正 acquire 并按 jobId 记录租约；后续唤醒拍（Bull 重试
   * 重新进入处理器）返回已持租约的 no-op release，不重复占名额、不重复排队。
   * 任务到达终态或被外部移除（cancel/clear-video 的 job.remove）时，
   * 必须调用 releaseByJobId 释放真实租约，否则并发名额泄漏。
   */
  async acquireKeyed(
    jobId: string,
    variantId: string,
    modelType?: string,
    memberId?: number,
  ): Promise<() => void> {
    const existing = this.keyedLeases.get(jobId);
    if (existing) {
      this.logger.log(
        `[acquireKeyed] job=${jobId} 已持有租约(variant=${existing.variantId}),幂等返回`,
      );
      return () => {};
    }
    const release = await this.acquire(variantId, modelType, {
      jobId,
      memberId,
    });
    this.keyedLeases.set(jobId, { variantId, release });
    return release;
  }

  /**
   * 按 jobId 释放并发租约（任务终态/被移除时调用；无租约时静默返回）。
   * 内部调用真实 release：减计数 + 记录时长 + 唤醒等待队列下一个。
   */
  releaseByJobId(jobId: string): void {
    const lease = this.keyedLeases.get(jobId);
    if (!lease) return;
    this.keyedLeases.delete(jobId);
    lease.release();
    this.logger.log(
      `[releaseByJobId] job=${jobId} 租约已释放(variant=${lease.variantId})`,
    );
  }

  /**
   * 取消仍在等待队列中的 job（从未提交模型、未计费的任务）。
   * 将 entry 移出等待队列并唤醒其 acquire Promise；处理器唤醒后
   * 必须通过 consumeCancellation 检查并中止执行。
   * @returns true=已在队列中移除；false=不在等待队列（可能正在运行或不存在）
   */
  cancelWaiting(jobId: string): boolean {
    for (const [variantId, queue] of this.waitQueues) {
      const idx = queue.findIndex((e) => e.jobId === jobId);
      if (idx < 0) continue;
      const [entry] = queue.splice(idx, 1);
      if (queue.length === 0) this.waitQueues.delete(variantId);
      this.cancelledJobs.add(jobId);
      this.logger.log(
        `[cancelWaiting] variant=${variantId} job=${jobId} 已从等待队列移除并标记取消`,
      );
      // 名额直接转交队列下一个等待者（若存在）。旧实现先唤醒被取消的 entry
      // （计数+1）再由其 release 唤醒下一个（再+1），一次取消放行两个等待者，
      // 稳定态并发持续超过 max（实测 minimax-h3-r2v max=1 时并发冲到 3）
      const next = queue.shift();
      if (next) {
        if (queue.length === 0) this.waitQueues.delete(variantId);
        next.resolve();
      }
      // 唤醒被取消的 acquire：no-op release，processor 走到取消检查点后自行中止
      entry.resolve(true);
      return true;
    }
    return false;
  }

  /**
   * 处理器在 acquire 返回后立即调用：检查并一次性消费取消标记。
   * 返回 true 表示该 job 已被用户取消，处理器应立即 release 并中止。
   */
  consumeCancellation(jobId?: string): boolean {
    if (!jobId || !this.cancelledJobs.has(jobId)) return false;
    this.cancelledJobs.delete(jobId);
    return true;
  }

  /**
   * 预置取消标记(不经等待队列):供「运行中任务的尽力取消」——当前执行无法即时中止,
   * 但 Bull 若因后续失败重试,acquire 检查点会消费该标记并 discard,不再复活。
   */
  markCancelled(jobId: string): void {
    this.cancelledJobs.add(jobId);
    this.logger.log(`[markCancelled] job=${jobId} 已预置取消标记`);
  }

  /**
   * 一键清空(停止批量的兜底):唤醒并标记取消全部等待者(no-op release,
   * 处理器在取消检查点自行中止);同时给「正在运行」的 jobId 预置取消标记——
   * 活跃任务无法即时中止,但其 IR 已被 clear-video 端点联动中止(epoch),
   * 抛错后 Bull 重试会在 acquire 检查点消费到该标记并被 discard,不再复活。
   * 场景:多次停止/重启批量后 jobId 元数据丢失或 Bull 任务跨重启重新投递,
   * 产生「僵尸排队任务」——占并发名额、醒来后又提交 ComfyUI 造成重复任务。
   * @returns { cancelledWaiting: 清空的等待者数, markedActive: 预置取消标记的活跃数 }
   */
  cancelAllPending(): { cancelledWaiting: number; markedActive: number } {
    let cancelledWaiting = 0;
    for (const [variantId, queue] of this.waitQueues) {
      for (const entry of queue) {
        if (entry.jobId) this.cancelledJobs.add(entry.jobId);
        entry.resolve(true); // no-op release:处理器醒来走取消检查点
        cancelledWaiting++;
      }
      this.waitQueues.delete(variantId);
    }
    let markedActive = 0;
    for (const jobId of this.activeJobs) {
      if (!this.cancelledJobs.has(jobId)) {
        this.cancelledJobs.add(jobId);
        markedActive++;
      }
    }
    this.logger.log(
      `[cancelAllPending] 清空等待队列 ${cancelledWaiting} 个,预置活跃取消标记 ${markedActive} 个`,
    );
    return { cancelledWaiting, markedActive };
  }

  /**
   * 查询某 job 在并发队列中的状态（供前端展示排队位置/预估耗时）
   * 注意：仅单实例准确；多实例下跨实例排队的 job 可能返回 unknown
   */
  getJobQueueInfo(variantId: string, jobId: string): JobQueueInfo {
    const max = this.getMax(variantId);
    const runningCount = this.runningCounts.get(variantId) ?? 0;
    const queue = this.waitQueues.get(variantId) ?? [];
    const waitingCount = queue.length;
    const avgDurationMs = this.getAvgDuration(variantId);

    if (jobId && this.activeJobs.has(jobId)) {
      return {
        state: 'running',
        waitingCount,
        runningCount,
        max,
        avgDurationMs,
      };
    }
    const idx = jobId ? queue.findIndex((e) => e.jobId === jobId) : -1;
    if (idx >= 0) {
      return {
        state: 'queued',
        position: idx + 1,
        waitingCount,
        runningCount,
        max,
        avgDurationMs,
      };
    }
    return { state: 'unknown', waitingCount, runningCount, max, avgDurationMs };
  }

  private getMax(variantId: string, modelType?: string): number {
    const limits = this.modelConfigService.getVariantRateLimits(variantId);
    const max =
      limits.concurrentLimit ??
      VariantConcurrencyGuard.DEFAULT_LIMITS[modelType ?? 'video'] ??
      5;
    this.logger.log(
      `[getMax] variant=${variantId} type=${modelType ?? '-'} concurrentLimit=${limits.concurrentLimit} max=${max}`,
    );
    return max;
  }

  private recordDuration(variantId: string, ms: number): void {
    const arr = this.durations.get(variantId) ?? [];
    arr.push(ms);
    if (arr.length > VariantConcurrencyGuard.DURATION_BUFFER) arr.shift();
    this.durations.set(variantId, arr);
  }

  private getAvgDuration(variantId: string): number {
    const arr = this.durations.get(variantId);
    if (!arr || arr.length === 0) {
      return VariantConcurrencyGuard.DEFAULT_AVG_DURATION_MS;
    }
    return Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);
  }
}
