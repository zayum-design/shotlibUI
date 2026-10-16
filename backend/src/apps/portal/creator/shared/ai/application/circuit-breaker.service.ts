import { Injectable, Logger } from '@nestjs/common';
import { CircuitState } from '@/shared/ai/domain/types/task-status.enum';

interface CircuitBreakerConfig {
  failureThreshold: number; // 触发熔断的连续失败次数
  errorRateThreshold: number; // 触发熔断的错误率阈值 (0-1)
  resetTimeoutMs: number; // 熔断后进入 HALF_OPEN 的等待时间
  halfOpenSuccessThreshold: number; // HALF_OPEN 状态恢复所需的连续成功次数
  windowSize: number; // 统计窗口大小（请求数）
}

interface CircuitStats {
  state: CircuitState;
  failures: number;
  successes: number;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  lastFailureTime?: number;
  lastSuccessTime?: number;
  totalRequests: number;
  totalFailures: number;
  openedAt?: number;
}

const DEFAULT_CONFIG: CircuitBreakerConfig = {
  failureThreshold: 5,
  errorRateThreshold: 0.5,
  resetTimeoutMs: 30000,
  halfOpenSuccessThreshold: 3,
  windowSize: 20,
};

/**
 * 熔断器服务
 *
 * 为每个模型维护独立的熔断器状态:
 * CLOSED   → 正常通行
 * OPEN     → 熔断，拒绝请求
 * HALF_OPEN → 试探性放行
 */
@Injectable()
export class CircuitBreakerService {
  private readonly logger = new Logger(CircuitBreakerService.name);
  private readonly circuits = new Map<string, CircuitStats>();
  private readonly configs = new Map<string, CircuitBreakerConfig>();

  /**
   * 注册熔断器
   */
  register(modelId: string, config?: Partial<CircuitBreakerConfig>): void {
    const mergedConfig = { ...DEFAULT_CONFIG, ...config };
    this.configs.set(modelId, mergedConfig);
    this.circuits.set(modelId, this.createInitialStats());
    this.logger.log(`[CircuitBreaker] 注册熔断器: ${modelId}`);
  }

  /**
   * 检查是否允许请求通过
   */
  canExecute(modelId: string): boolean {
    const stats = this.getStats(modelId);
    const config = this.getConfig(modelId);

    if (stats.state === CircuitState.CLOSED) {
      return true;
    }

    if (stats.state === CircuitState.OPEN) {
      // 检查是否过了冷却时间
      if (
        stats.openedAt &&
        Date.now() - stats.openedAt >= config.resetTimeoutMs
      ) {
        this.logger.log(
          `[CircuitBreaker] ${modelId} 冷却时间已过，进入 HALF_OPEN`,
        );
        stats.state = CircuitState.HALF_OPEN;
        stats.consecutiveSuccesses = 0;
        return true;
      }
      return false;
    }

    // HALF_OPEN: 允许试探
    return true;
  }

  /**
   * 记录成功
   */
  recordSuccess(modelId: string): void {
    const stats = this.getStats(modelId);
    const config = this.getConfig(modelId);

    stats.successes++;
    stats.consecutiveSuccesses++;
    stats.consecutiveFailures = 0;
    stats.lastSuccessTime = Date.now();
    stats.totalRequests++;

    // 如果处于 HALF_OPEN 且连续成功达到阈值，关闭熔断器
    if (stats.state === CircuitState.HALF_OPEN) {
      if (stats.consecutiveSuccesses >= config.halfOpenSuccessThreshold) {
        this.logger.log(
          `[CircuitBreaker] ${modelId} HALF_OPEN → CLOSED (连续成功${stats.consecutiveSuccesses}次)`,
        );
        this.reset(modelId);
      }
    }

    // 清理过期统计
    this.trimStats(modelId);
  }

  /**
   * 记录失败
   */
  recordFailure(modelId: string): void {
    const stats = this.getStats(modelId);
    const config = this.getConfig(modelId);

    stats.failures++;
    stats.consecutiveFailures++;
    stats.consecutiveSuccesses = 0;
    stats.lastFailureTime = Date.now();
    stats.totalRequests++;
    stats.totalFailures++;

    // 检查是否需要熔断
    if (stats.state === CircuitState.CLOSED) {
      // 错误率仅在样本量达到窗口大小后才参与判定：
      // 累计错误率用 totalFailures/totalRequests 计算，若不过滤小样本，
      // 首次请求失败即 1/1=100% 错误率，单次瞬时故障就会把熔断器打进 OPEN，
      // 后续 30 秒内该模型所有请求（含 Bull 重试）都被拒为「模型服务暂时过载」
      const shouldOpen =
        stats.consecutiveFailures >= config.failureThreshold ||
        (stats.totalRequests >= config.windowSize &&
          this.getErrorRate(modelId) >= config.errorRateThreshold);

      if (shouldOpen) {
        this.logger.warn(
          `[CircuitBreaker] ${modelId} CLOSED → OPEN (连续失败${stats.consecutiveFailures}次, 错误率${(this.getErrorRate(modelId) * 100).toFixed(1)}%)`,
        );
        stats.state = CircuitState.OPEN;
        stats.openedAt = Date.now();
      }
    }

    // HALF_OPEN 状态下再次失败，重新 OPEN
    if (stats.state === CircuitState.HALF_OPEN) {
      this.logger.warn(
        `[CircuitBreaker] ${modelId} HALF_OPEN → OPEN (试探失败)`,
      );
      stats.state = CircuitState.OPEN;
      stats.openedAt = Date.now();
    }

    this.trimStats(modelId);
  }

  /**
   * 获取熔断器状态
   */
  getState(modelId: string): CircuitState {
    return this.getStats(modelId).state;
  }

  /**
   * 获取错误率
   */
  getErrorRate(modelId: string): number {
    const stats = this.getStats(modelId);
    if (stats.totalRequests === 0) return 0;
    return stats.totalFailures / stats.totalRequests;
  }

  /**
   * 重置熔断器
   */
  reset(modelId: string): void {
    this.circuits.set(modelId, this.createInitialStats());
    this.logger.log(`[CircuitBreaker] ${modelId} 已重置`);
  }

  /**
   * 获取所有熔断器状态
   */
  getAllStates(): Array<{
    modelId: string;
    state: CircuitState;
    errorRate: number;
  }> {
    const result: Array<{
      modelId: string;
      state: CircuitState;
      errorRate: number;
    }> = [];
    for (const modelId of this.circuits.keys()) {
      result.push({
        modelId,
        state: this.getState(modelId),
        errorRate: this.getErrorRate(modelId),
      });
    }
    return result;
  }

  private getStats(modelId: string): CircuitStats {
    if (!this.circuits.has(modelId)) {
      this.circuits.set(modelId, this.createInitialStats());
    }
    return this.circuits.get(modelId)!;
  }

  private getConfig(modelId: string): CircuitBreakerConfig {
    if (!this.configs.has(modelId)) {
      this.configs.set(modelId, { ...DEFAULT_CONFIG });
    }
    return this.configs.get(modelId)!;
  }

  private createInitialStats(): CircuitStats {
    return {
      state: CircuitState.CLOSED,
      failures: 0,
      successes: 0,
      consecutiveFailures: 0,
      consecutiveSuccesses: 0,
      totalRequests: 0,
      totalFailures: 0,
    };
  }

  /**
   * 清理过期的统计数据
   * 简单实现：当总数超过窗口大小时重置
   */
  private trimStats(modelId: string): void {
    const stats = this.getStats(modelId);
    const config = this.getConfig(modelId);

    if (stats.totalRequests > config.windowSize * 2) {
      stats.totalRequests = Math.floor(stats.totalRequests / 2);
      stats.totalFailures = Math.floor(stats.totalFailures / 2);
    }
  }
}
