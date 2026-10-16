import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';
import {
  UnifiedModelResponse,
  ModelHealthDetail,
} from '@/shared/ai/domain/types/unified-response.type';
import {
  IModelAdapter,
  AdapterRegistration,
} from '@/shared/ai/domain/types/model-adapter.type';
import { CircuitBreakerService } from './circuit-breaker.service';
import { HealthMonitorService } from './health-monitor.service';
import { LoadBalancerService } from './load-balancer.service';
import {
  ModelException,
  ModelNotFoundException,
  ModelUnavailableException,
  AllFallbacksFailedException,
  ModelTimeoutException,
} from '@/shared/ai/domain/exceptions/model.exception';
import {
  RoutingStrategy,
  ModelCapability,
  TaskStatus,
} from '@/shared/ai/domain/types/task-status.enum';

/**
 * Model Router - 模型路由网关
 *
 * 职责:
 * 1. 适配器注册与管理
 * 2. 请求路由（精确匹配 / fallback / 负载均衡）
 * 3. 熔断器检查
 * 4. 健康状态过滤
 * 5. 重试机制
 */
@Injectable()
export class ModelRouterService implements OnModuleInit {
  private readonly logger = new Logger(ModelRouterService.name);
  private readonly adapters = new Map<string, AdapterRegistration>();

  constructor(
    private readonly circuitBreaker: CircuitBreakerService,
    private readonly healthMonitor: HealthMonitorService,
    private readonly loadBalancer: LoadBalancerService,
  ) {}

  onModuleInit() {
    this.logger.log('[ModelRouter] 模型路由服务已初始化');
  }

  /**
   * 注册适配器
   */
  registerAdapter(registration: AdapterRegistration): void {
    const { adapter } = registration;
    const modelId = adapter.config.modelId;

    this.adapters.set(modelId, registration);
    this.circuitBreaker.register(modelId);
    this.healthMonitor.registerAdapter(modelId, adapter);

    // 注册变体
    if (adapter.config.variants) {
      for (const variant of adapter.config.variants) {
        if (variant.enabled) {
          this.adapters.set(variant.id, registration);
          this.circuitBreaker.register(variant.id);
          this.healthMonitor.registerAdapter(variant.id, adapter);
        }
      }
    }

    this.logger.log(
      `[ModelRouter] 注册适配器: ${modelId} (${adapter.config.modelType}), capabilities=[${adapter.config.capabilities.join(',')}]`,
    );
  }

  /**
   * 执行同步请求
   */
  async execute(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const modelId = request.modelId;
    const strategy = request.options?.routingStrategy || RoutingStrategy.EXACT;

    // 1. 尝试主模型
    const attemptedModels: string[] = [];
    let lastError: any;

    try {
      const response = await this.executeWithModel(modelId, request);
      return response;
    } catch (error) {
      lastError = error;
      attemptedModels.push(modelId);
      this.logger.warn(
        `[ModelRouter] 主模型 ${modelId} 失败: ${error.message}`,
      );

      // 如果不是可重试错误，直接抛出
      if (error instanceof ModelException && !error.retryable) {
        throw error;
      }
    }

    // 2. Fallback 逻辑
    const fallbackIds =
      request.options?.fallbackModelIds ||
      this.findFallbackModels(modelId, request.taskType);

    for (const fallbackId of fallbackIds) {
      if (fallbackId === modelId || attemptedModels.includes(fallbackId))
        continue;

      try {
        this.logger.log(`[ModelRouter] 尝试 fallback: ${fallbackId}`);
        const fallbackRequest = { ...request, modelId: fallbackId };
        const response = await this.executeWithModel(
          fallbackId,
          fallbackRequest,
        );

        // 标记为 fallback 结果
        return {
          ...response,
          metadata: {
            ...response.metadata,
            isFallback: true,
            originalModelId: modelId,
          },
        };
      } catch (error) {
        lastError = error;
        attemptedModels.push(fallbackId);
        this.logger.warn(
          `[ModelRouter] fallback ${fallbackId} 失败: ${error.message}`,
        );
      }
    }

    // 3. 所有模型都失败
    throw new AllFallbacksFailedException(
      modelId,
      attemptedModels,
      lastError?.message,
    );
  }

  /**
   * 执行异步任务提交
   */
  async executeAsync(
    request: UnifiedModelRequest,
  ): Promise<UnifiedModelResponse> {
    const adapter = this.resolveAdapter(request.modelId);
    if (!adapter) {
      throw new ModelNotFoundException(request.modelId);
    }

    if (!adapter.submit) {
      throw new ModelUnavailableException(
        request.modelId,
        '模型暂不支持此操作',
      );
    }

    // 检查熔断器
    if (!this.circuitBreaker.canExecute(request.modelId)) {
      throw new ModelUnavailableException(
        request.modelId,
        '模型服务暂时过载，请稍后重试',
      );
    }

    const startTime = Date.now();
    try {
      const response = await adapter.submit(request);
      this.circuitBreaker.recordSuccess(request.modelId);
      this.healthMonitor.recordSuccess(request.modelId);
      return response;
    } catch (error) {
      // 仅临时性故障（retryable=true，如 5xx/429/超时）计入熔断与健康降级；
      // 内容审核/参数错误等业务错误（retryable=false，如首尾帧图含真实人物）直接抛出真实根因，
      // 否则熔断器打开后所有重试都会返回"模型服务暂时过载"，掩盖真实失败原因
      if (!(error instanceof ModelException) || error.retryable) {
        this.circuitBreaker.recordFailure(request.modelId);
        this.healthMonitor.recordFailure(request.modelId, error.message);
      }
      throw error;
    }
  }

  /**
   * 查询异步任务
   */
  async queryAsyncTask(
    taskId: string,
    modelId: string,
  ): Promise<UnifiedModelResponse> {
    const adapter = this.resolveAdapter(modelId);
    if (!adapter) {
      throw new ModelNotFoundException(modelId);
    }

    if (!adapter.query) {
      throw new ModelUnavailableException(modelId, '该模型不支持此操作');
    }

    return adapter.query(taskId, modelId);
  }

  /**
   * 取消异步任务
   */
  async cancelAsyncTask(taskId: string, modelId: string): Promise<boolean> {
    const adapter = this.resolveAdapter(modelId);
    if (!adapter) {
      throw new ModelNotFoundException(modelId);
    }

    if (!adapter.cancel) {
      return false;
    }

    return adapter.cancel(taskId);
  }

  /**
   * 获取健康状态
   */
  async getHealthStatus(
    modelId?: string,
  ): Promise<ModelHealthDetail | ModelHealthDetail[]> {
    if (modelId) {
      return this.healthMonitor.checkHealth(modelId);
    }
    return this.healthMonitor.getAllHealth();
  }

  /**
   * 获取可用模型
   */
  getAvailableModels(
    taskType?: 'text' | 'image' | 'video' | 'music' | 'voice',
  ): Array<{
    modelId: string;
    modelName: string;
    modelType: string;
    capabilities: ModelCapability[];
    enabled: boolean;
  }> {
    const result: Array<{
      modelId: string;
      modelName: string;
      modelType: string;
      capabilities: ModelCapability[];
      enabled: boolean;
    }> = [];

    for (const [modelId, reg] of this.adapters.entries()) {
      const config = reg.adapter.config;
      if (taskType && config.modelType !== taskType) continue;

      // 避免重复（如果变体和主ID都注册了）
      if (result.some((r) => r.modelId === modelId)) continue;

      result.push({
        modelId,
        modelName: config.modelName,
        modelType: config.modelType,
        capabilities: config.capabilities,
        enabled: config.enabled && this.healthMonitor.isHealthy(modelId),
      });
    }

    return result;
  }

  /**
   * 获取适配器（内部使用）
   */
  getAdapter(modelId: string): IModelAdapter | undefined {
    return this.resolveAdapter(modelId);
  }

  /**
   * 使用指定模型执行请求
   */
  private async executeWithModel(
    modelId: string,
    request: UnifiedModelRequest,
  ): Promise<UnifiedModelResponse> {
    const adapter = this.resolveAdapter(modelId);
    if (!adapter) {
      throw new ModelNotFoundException(modelId);
    }

    // 检查适配器是否启用
    if (!adapter.config.enabled) {
      throw new ModelUnavailableException(
        modelId,
        '模型正在维护中，请稍后重试',
      );
    }

    // 检查熔断器
    if (!this.circuitBreaker.canExecute(modelId)) {
      throw new ModelUnavailableException(
        modelId,
        '模型服务暂时过载，请稍后重试',
      );
    }

    // 检查健康状态
    if (!this.healthMonitor.isHealthy(modelId)) {
      this.logger.warn(`[ModelRouter] 模型 ${modelId} 健康检查未通过`);
      // 不阻止，但记录警告，让请求尝试（可能健康检查有延迟）
    }

    const startTime = Date.now();
    try {
      const response = await adapter.process(request);
      this.circuitBreaker.recordSuccess(modelId);
      this.healthMonitor.recordSuccess(modelId);
      this.healthMonitor.recordLatency(modelId, Date.now() - startTime);
      return response;
    } catch (error) {
      if (!(error instanceof ModelException) || error.retryable) {
        this.circuitBreaker.recordFailure(modelId);
        this.healthMonitor.recordFailure(modelId, error.message);
      }
      throw error;
    }
  }

  /**
   * 解析适配器（支持变体）
   */
  private resolveAdapter(modelId: string): IModelAdapter | undefined {
    const reg = this.adapters.get(modelId);
    if (reg) return reg.adapter;
    return undefined;
  }

  /**
   * 查找 fallback 模型
   * 同类型、同能力的其他健康模型
   */
  private findFallbackModels(
    originalModelId: string,
    taskType: string,
  ): string[] {
    const originalAdapter = this.resolveAdapter(originalModelId);
    if (!originalAdapter) return [];

    const fallbacks: string[] = [];
    const originalCaps = new Set(originalAdapter.config.capabilities);

    for (const [modelId, reg] of this.adapters.entries()) {
      if (modelId === originalModelId) continue;
      if (reg.adapter.config.modelType !== taskType) continue;
      if (!reg.adapter.config.enabled) continue;
      if (!this.healthMonitor.isHealthy(modelId)) continue;

      // 检查能力重叠
      const hasOverlap = reg.adapter.config.capabilities.some((cap) =>
        originalCaps.has(cap),
      );
      if (hasOverlap) {
        fallbacks.push(modelId);
      }
    }

    return fallbacks;
  }
}
