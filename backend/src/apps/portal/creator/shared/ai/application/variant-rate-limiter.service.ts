import { Injectable, Optional, Inject, Logger } from '@nestjs/common';
import { ModelConfigService } from '../../providers/model-config.service';

/**
 * 按 variant 控制图片生成速率（IPM：每分钟图片数）
 * 内存优先、Redis 可选的滑动窗口实现
 */
@Injectable()
export class VariantRateLimiter {
  private readonly logger = new Logger(VariantRateLimiter.name);
  /** 内存模式：variantId -> 最近60秒内的请求时间戳列表 */
  private readonly windows = new Map<string, number[]>();

  constructor(private readonly modelConfigService: ModelConfigService) {}

  /**
   * 尝试获取 IPM 配额
   * @returns allowed: 是否允许; retryAfterMs: 被拒绝时建议等待的毫秒数
   */
  tryAcquire(variantId: string): { allowed: boolean; retryAfterMs?: number } {
    const limits = this.modelConfigService.getVariantRateLimits(variantId);
    const ipm = limits.ipm ?? 100;
    const now = Date.now();
    const windowMs = 60000; // 1 分钟窗口

    // TODO: Redis 模式 — 使用 Sorted Set 实现分布式滑动窗口
    // if (this.redis) { ... }

    // 内存模式
    let timestamps = this.windows.get(variantId) ?? [];
    // 清理过期时间戳
    timestamps = timestamps.filter((t) => now - t < windowMs);
    this.windows.set(variantId, timestamps);

    if (timestamps.length < ipm) {
      timestamps.push(now);
      return { allowed: true };
    }

    // 计算最早的时间戳何时过期
    const oldestInWindow = timestamps[0];
    const retryAfterMs = windowMs - (now - oldestInWindow) + 1;
    this.logger.warn(
      `[tryAcquire] variant=${variantId} IPM limit reached: ${timestamps.length}/${ipm}, retryAfter=${retryAfterMs}ms`,
    );
    return { allowed: false, retryAfterMs };
  }

  /** 获取当前窗口内已使用的配额数（供监控用） */
  getCurrentCount(variantId: string): number {
    const now = Date.now();
    const timestamps = (this.windows.get(variantId) ?? []).filter(
      (t) => now - t < 60000,
    );
    return timestamps.length;
  }
}
