import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import type { Queue } from 'bull';

const redisEnabled = process.env.REDIS_ENABLED !== 'false';

/**
 * Creator 统一 AI 队列诊断监听 —— fixes-20261021-01
 *
 * 只打日志、不改变任何行为。背景：bull 处理中每 15s 自动续锁，但续锁失败时
 * catch 后不再重排（bull/lib/queue.js lockExtender），锁过期即被 stalled 检查
 * 判停滞；此前「job stalled more than allowable limit」反复出现却无任何日志
 * 可追。监听 stalled / lock-extension-failed 两个事件，日后可直接定位是
 * 续锁失败还是多进程竞争。
 */
@Injectable()
export class CreatorAiQueueMonitor implements OnModuleInit {
  private readonly logger = new Logger(CreatorAiQueueMonitor.name);

  constructor(
    @InjectQueue('creator-ai-generation')
    private readonly queue: Queue,
  ) {}

  onModuleInit() {
    this.queue.on('stalled', (job) => {
      this.logger.warn(
        `[队列诊断] job stalled: id=${job?.id} name=${job?.name} ` +
          `stalledCounter=${(job as any)?.stalledCounter ?? '?'}`,
      );
    });
    // bull 内部 emitSafe('lock-extension-failed', job, err)，类型声明未收录，需 as any
    this.queue.on('lock-extension-failed' as any, (job: any, err: any) => {
      this.logger.warn(
        `[队列诊断] 续锁失败: id=${job?.id} err=${err?.message ?? err}`,
      );
    });
    this.logger.log('[队列诊断] creator-ai-generation 队列 stalled/续锁失败监听已挂载');
  }
}

export const creatorAiQueueProviders = redisEnabled ? [CreatorAiQueueMonitor] : [];
