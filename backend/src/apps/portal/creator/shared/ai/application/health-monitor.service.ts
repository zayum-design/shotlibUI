import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { HealthStatus } from '@/shared/ai/domain/types/task-status.enum';
import { ModelHealthDetail } from '@/shared/ai/domain/types/unified-response.type';
import { IModelAdapter } from '@/shared/ai/domain/types/model-adapter.type';

interface HealthCheckResult {
  status: HealthStatus;
  latency: number;
  message?: string;
}

/**
 * 健康监控服务
 *
 * 定时检查各模型适配器的健康状态
 * 维护健康状态缓存，供路由层使用
 */
@Injectable()
export class HealthMonitorService implements OnModuleInit {
  private readonly logger = new Logger(HealthMonitorService.name);
  private readonly healthCache = new Map<string, ModelHealthDetail>();
  private adapters = new Map<string, IModelAdapter>();
  private checkIntervalMs = 30000; // 默认30秒检查一次

  onModuleInit() {
    this.logger.log('[HealthMonitor] 健康监控服务已初始化');
  }

  /**
   * 注册适配器
   */
  registerAdapter(modelId: string, adapter: IModelAdapter): void {
    this.adapters.set(modelId, adapter);
    // 初始化健康状态
    this.healthCache.set(modelId, {
      modelId,
      status: HealthStatus.UNKNOWN,
      lastCheckedAt: new Date().toISOString(),
    });
    this.logger.log(`[HealthMonitor] 注册适配器: ${modelId}`);
  }

  /**
   * 获取模型健康状态
   */
  getHealth(modelId: string): ModelHealthDetail | undefined {
    return this.healthCache.get(modelId);
  }

  /**
   * 判断模型是否健康
   */
  isHealthy(modelId: string): boolean {
    const health = this.healthCache.get(modelId);
    return (
      health?.status === HealthStatus.HEALTHY ||
      health?.status === HealthStatus.DEGRADED ||
      health?.status === HealthStatus.UNKNOWN
    );
  }

  /**
   * 获取所有健康状态
   */
  getAllHealth(): ModelHealthDetail[] {
    return Array.from(this.healthCache.values());
  }

  /**
   * 获取指定类型的健康模型
   */
  getHealthyModels(
    taskType?: 'text' | 'image' | 'video' | 'music' | 'voice',
  ): ModelHealthDetail[] {
    return this.getAllHealth().filter((h) => {
      if (
        h.status !== HealthStatus.HEALTHY &&
        h.status !== HealthStatus.DEGRADED
      ) {
        return false;
      }
      if (taskType) {
        const adapter = this.adapters.get(h.modelId);
        return adapter?.config.modelType === taskType;
      }
      return true;
    });
  }

  /**
   * 手动触发健康检查
   */
  async checkHealth(modelId: string): Promise<ModelHealthDetail> {
    const adapter = this.adapters.get(modelId);
    if (!adapter) {
      const detail: ModelHealthDetail = {
        modelId,
        status: HealthStatus.UNHEALTHY,
        lastCheckedAt: new Date().toISOString(),
        message: '适配器未注册',
      };
      this.healthCache.set(modelId, detail);
      return detail;
    }

    const startTime = Date.now();
    try {
      const status = await adapter.healthCheck();
      const latency = Date.now() - startTime;

      const detail: ModelHealthDetail = {
        modelId,
        status,
        lastCheckedAt: new Date().toISOString(),
        latency,
      };

      this.healthCache.set(modelId, detail);
      return detail;
    } catch (error) {
      const latency = Date.now() - startTime;
      const detail: ModelHealthDetail = {
        modelId,
        status: HealthStatus.UNHEALTHY,
        lastCheckedAt: new Date().toISOString(),
        latency,
        message: error.message,
      };

      this.healthCache.set(modelId, detail);
      return detail;
    }
  }

  /**
   * 启动定时健康检查（每30秒）
   */
  startScheduledChecks(): void {
    setInterval(async () => {
      if (this.adapters.size === 0) return;

      this.logger.debug(
        `[HealthMonitor] 开始定时健康检查，共 ${this.adapters.size} 个模型`,
      );

      const checks = Array.from(this.adapters.keys()).map(async (modelId) => {
        try {
          await this.checkHealth(modelId);
        } catch (error) {
          this.logger.error(
            `[HealthMonitor] 检查 ${modelId} 健康状态失败:`,
            error,
          );
        }
      });

      await Promise.allSettled(checks);
    }, 30000);
  }

  /**
   * 记录请求延迟（供负载均衡使用）
   */
  recordLatency(modelId: string, latencyMs: number): void {
    const health = this.healthCache.get(modelId);
    if (health) {
      health.latency = latencyMs;
    }
  }

  /**
   * 记录失败（供健康检查使用）
   */
  recordFailure(modelId: string, errorMessage?: string): void {
    const health = this.healthCache.get(modelId);
    if (health) {
      health.consecutiveFailures = (health.consecutiveFailures || 0) + 1;
      if (health.consecutiveFailures >= 3) {
        health.status = HealthStatus.UNHEALTHY;
      }
      health.message = errorMessage;
    }
  }

  /**
   * 记录成功
   */
  recordSuccess(modelId: string): void {
    const health = this.healthCache.get(modelId);
    if (health) {
      health.consecutiveFailures = 0;
      if (health.status === HealthStatus.UNHEALTHY) {
        health.status = HealthStatus.DEGRADED;
      }
    }
  }
}
