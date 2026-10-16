import { Injectable, Logger } from '@nestjs/common';
import { ModelHealthDetail } from '@/shared/ai/domain/types/unified-response.type';
import { RoutingStrategy } from '@/shared/ai/domain/types/task-status.enum';

/**
 * 负载均衡服务
 *
 * 支持多种负载均衡策略:
 * - ROUND_ROBIN: 轮询
 * - LEAST_LATENCY: 最低延迟优先
 * - HEALTH_PRIORITY: 健康度优先
 * - RANDOM: 随机
 */
@Injectable()
export class LoadBalancerService {
  private readonly logger = new Logger(LoadBalancerService.name);
  private roundRobinIndex = new Map<string, number>();

  /**
   * 选择模型
   */
  select(
    candidates: ModelHealthDetail[],
    strategy: RoutingStrategy = RoutingStrategy.ROUND_ROBIN,
    key?: string, // 用于一致性哈希或轮询键
  ): ModelHealthDetail | undefined {
    if (candidates.length === 0) return undefined;
    if (candidates.length === 1) return candidates[0];

    // 过滤掉不健康的
    const healthyCandidates = candidates.filter(
      (c) => c.status === 'healthy' || c.status === 'degraded',
    );

    if (healthyCandidates.length === 0) {
      // 如果没有健康的，返回第一个（允许降级服务）
      return candidates[0];
    }

    switch (strategy) {
      case RoutingStrategy.ROUND_ROBIN:
        return this.roundRobin(healthyCandidates, key);
      case RoutingStrategy.LEAST_LATENCY:
        return this.leastLatency(healthyCandidates);
      case RoutingStrategy.HEALTH_PRIORITY:
        return this.healthPriority(healthyCandidates);
      default:
        return this.roundRobin(healthyCandidates, key);
    }
  }

  /**
   * 轮询策略
   */
  private roundRobin(
    candidates: ModelHealthDetail[],
    key?: string,
  ): ModelHealthDetail {
    const rrKey = key || 'global';
    const currentIndex = this.roundRobinIndex.get(rrKey) || 0;
    const selected = candidates[currentIndex % candidates.length];
    this.roundRobinIndex.set(rrKey, (currentIndex + 1) % candidates.length);
    return selected;
  }

  /**
   * 最低延迟优先
   */
  private leastLatency(candidates: ModelHealthDetail[]): ModelHealthDetail {
    return candidates.reduce((best, current) => {
      const bestLatency = best.latency ?? Infinity;
      const currentLatency = current.latency ?? Infinity;
      return currentLatency < bestLatency ? current : best;
    });
  }

  /**
   * 健康度优先（按健康状态排序，优先选择 healthy）
   */
  private healthPriority(candidates: ModelHealthDetail[]): ModelHealthDetail {
    // 先按状态排序：healthy > degraded > unhealthy
    const priorityMap = { healthy: 3, degraded: 2, unhealthy: 1, unknown: 0 };
    const sorted = [...candidates].sort((a, b) => {
      const pa = priorityMap[a.status] || 0;
      const pb = priorityMap[b.status] || 0;
      if (pa !== pb) return pb - pa;
      // 同优先级选延迟低的
      return (a.latency ?? Infinity) - (b.latency ?? Infinity);
    });
    return sorted[0];
  }

  /**
   * 重置轮询计数器
   */
  resetRoundRobin(key?: string): void {
    if (key) {
      this.roundRobinIndex.delete(key);
    } else {
      this.roundRobinIndex.clear();
    }
  }
}
