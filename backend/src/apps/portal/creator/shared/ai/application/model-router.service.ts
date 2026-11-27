import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';
import {
  currentMemberId,
  getMemberEnvValue,
  isSaasMode,
} from '@/shared/member-env/member-env.context';
import { isMemberEnvKey } from '@/shared/member-env/member-env.keys';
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
import { ModelConfigService } from '@/shared/providers/model-config.service';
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
    private readonly modelConfigService: ModelConfigService,
  ) {}

  onModuleInit() {
    this.logger.log('[ModelRouter] 模型路由服务已初始化');
  }

  // -----------------------------------------------------------------------
  // SaaS 会员个人配置支持(2026-11-26)
  //
  // 严格自备:会员上下文下,apiKeyEnv 在白名单且取值为空 → 该模型对该会员不可用,
  // 直接抛明确错误引导填写(不静默兜底、不计熔断)。非 SaaS / 无会员上下文时
  // 本节所有分支短路,行为与改造前逐字节一致。
  // -----------------------------------------------------------------------

  /** 当前请求是否处于「会员作用域」(SaaS 模式 + 有会员上下文) */
  private isMemberScoped(): boolean {
    return isSaasMode() && currentMemberId() !== null;
  }

  /**
   * SaaS 凭证闸门:会员上下文下该模型的 Key 未配置 → 返回引导文案;其余恒 null
   * (非 SaaS 模式、无会员上下文、键不在白名单(如 comfyui 的系统地址键对
   * 定时器场景)时都不拦截)
   */
  private missingMemberCredential(config: { apiKeyEnv?: string }): string | null {
    if (!this.isMemberScoped()) return null;
    const env = config.apiKeyEnv;
    if (!env || !isMemberEnvKey(env)) return null;
    if (getMemberEnvValue(env)) return null;
    return `${env} 未配置,请在右上角「设定」中填写你自己的 Key`;
  }

  /**
   * 熔断键:SaaS 下按会员隔离(一个会员的坏 Key 不能把模型熔断给所有人)
   */
  private circuitKey(modelId: string): string {
    if (!this.isMemberScoped()) return modelId;
    return `${modelId}@u${currentMemberId()}`;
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

    // 主模型声明「不参与静默兜底」(model.json variant.fallback=false,如自建/本地推理模型)
    // 时,失败直接抛出真实错误,不静默改派到其他模型——用户显式选择这类模型,出错应明确可见,
    // 而不是被无感知替换成另一个模型(生产现象:自建模型远端未起,被兜底到 deepseek,用户困惑)。
    const primaryVariant = this.modelConfigService.findVariant(modelId);
    if (primaryVariant && primaryVariant.fallback === false) {
      this.logger.warn(
        `[ModelRouter] 主模型 ${modelId} 声明 fallback:false,失败不兜底,直接抛出: ${lastError?.message}`,
      );
      throw lastError;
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

    // SaaS 凭证闸门:严格自备,缺 Key 直接明确报错(不兜底/不计熔断)
    const missingCredential = this.missingMemberCredential(adapter.config);
    if (missingCredential) {
      throw new ModelException(
        missingCredential,
        'MEMBER_TOKEN_MISSING',
        400,
        false,
        { modelId: request.modelId },
      );
    }

    if (!adapter.submit) {
      throw new ModelUnavailableException(
        request.modelId,
        '模型暂不支持此操作',
      );
    }

    // 检查熔断器(SaaS 下按会员隔离)
    const circuitId = this.circuitKey(request.modelId);
    if (!this.circuitBreaker.canExecute(circuitId)) {
      throw new ModelUnavailableException(
        request.modelId,
        '模型服务暂时过载，请稍后重试',
      );
    }

    const startTime = Date.now();
    try {
      const response = await adapter.submit(request);
      this.circuitBreaker.recordSuccess(circuitId);
      if (!this.isMemberScoped()) {
        this.healthMonitor.recordSuccess(request.modelId);
      }
      return response;
    } catch (error) {
      // 仅临时性故障（retryable=true，如 5xx/429/超时）计入熔断与健康降级；
      // 内容审核/参数错误等业务错误（retryable=false，如首尾帧图含真实人物）直接抛出真实根因，
      // 否则熔断器打开后所有重试都会返回"模型服务暂时过载"，掩盖真实失败原因
      if (!(error instanceof ModelException) || error.retryable) {
        this.circuitBreaker.recordFailure(circuitId);
        // SaaS 会员作用域下不做全局健康降级:会员侧 Key 错误不代表模型不可用
        if (!this.isMemberScoped()) {
          this.healthMonitor.recordFailure(request.modelId, error.message);
        }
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

      // SaaS 会员作用域:enabled 按「该会员凭证是否齐备」判定,不掺全局健康状态
      // (其他会员的失败会让全局 UNHEALTHY,但不应影响本会员的可用列表);
      // 非会员作用域保持原口径(config.enabled && isHealthy)
      const enabled = this.isMemberScoped()
        ? config.enabled && this.missingMemberCredential(config) === null
        : config.enabled && this.healthMonitor.isHealthy(modelId);

      result.push({
        modelId,
        modelName: config.modelName,
        modelType: config.modelType,
        capabilities: config.capabilities,
        enabled,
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

    // SaaS 凭证闸门:严格自备,缺 Key 直接明确报错(不兜底/不计熔断)
    const missingCredential = this.missingMemberCredential(adapter.config);
    if (missingCredential) {
      throw new ModelException(
        missingCredential,
        'MEMBER_TOKEN_MISSING',
        400,
        false,
        { modelId },
      );
    }

    // 检查适配器是否启用
    if (!adapter.config.enabled) {
      throw new ModelUnavailableException(
        modelId,
        '模型正在维护中，请稍后重试',
      );
    }

    // 检查熔断器(SaaS 下按会员隔离:一个会员的坏 Key 不把模型熔断给所有人)
    const circuitId = this.circuitKey(modelId);
    if (!this.circuitBreaker.canExecute(circuitId)) {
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
      this.circuitBreaker.recordSuccess(circuitId);
      if (!this.isMemberScoped()) {
        this.healthMonitor.recordSuccess(modelId);
        this.healthMonitor.recordLatency(modelId, Date.now() - startTime);
      }
      return response;
    } catch (error) {
      if (!(error instanceof ModelException) || error.retryable) {
        this.circuitBreaker.recordFailure(circuitId);
        // SaaS 会员作用域下不做全局健康降级:会员侧 Key 错误不代表模型不可用
        if (!this.isMemberScoped()) {
          this.healthMonitor.recordFailure(modelId, error.message);
        }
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
   *
   * 启用范围约束(2026-10-23 治理):候选必须同时存在于 model.json 的
   * enabled 变体集合中——与前端模型列表同源(model-registry.controller
   * 的 enabledVariantIds 逻辑),防止"前端没启用的模型"(如 volcengine
   * 豆包变体 enabled:false)被静默兜底调用(实际案例:ComfyUI 宕机时
   * qwen-image-t2i 请求被静默改派到 doubao-seedream,用户无感知)。
   * model.json 每次实时读取,改动即时生效,无需重启。
   */
  private findFallbackModels(
    originalModelId: string,
    taskType: string,
  ): string[] {
    const originalAdapter = this.resolveAdapter(originalModelId);
    if (!originalAdapter) return [];

    const fallbacks: string[] = [];
    const originalCaps = new Set(originalAdapter.config.capabilities);

    // 前端启用集合:所有 provider model.json 中 enabled 变体 id 的并集
    const enabledVariantIds = new Set<string>();
    for (const config of this.modelConfigService.getAllModelConfigs()) {
      for (const variant of config.variants || []) {
        if (variant.enabled) {
          enabledVariantIds.add(variant.id);
        }
      }
    }
    if (enabledVariantIds.size === 0) {
      this.logger.warn(
        `[ModelRouter] fallback 启用集合为空:model.json 中无任何 enabled 变体,` +
          `原模型 ${originalModelId} 失败后将无兜底可用(返回可见失败)`,
      );
    }

    for (const [modelId, reg] of this.adapters.entries()) {
      if (modelId === originalModelId) continue;
      if (reg.adapter.config.modelType !== taskType) continue;
      if (!reg.adapter.config.enabled) continue;
      // SaaS:缺凭证的候选不参与静默兜底(兜底过去也会被闸门拦下,提前排除更省一次尝试)
      if (this.missingMemberCredential(reg.adapter.config)) continue;
      if (!this.healthMonitor.isHealthy(modelId)) continue;

      // 启用范围约束:不在 model.json enabled 集合中的模型不参与兜底
      // (含适配器主 ID——前端列表只展示变体,主 ID 不在集合内即被排除)
      if (!enabledVariantIds.has(modelId)) {
        this.logger.log(
          `[ModelRouter] fallback 候选 ${modelId} 未在 model.json 启用集合中,跳过(防静默跨厂商兜底)`,
        );
        continue;
      }

      // 变体级兜底开关:model.json variant.fallback=false 的变体不参与静默改派
      // (通用机制,由厂商声明——如本地推理模型速度特性与云端差异极大,
      //  静默改派会让用户遭遇无感知的长时间挂起)
      const variantConfig = this.modelConfigService.findVariant(modelId);
      if (variantConfig && variantConfig.fallback === false) {
        this.logger.log(
          `[ModelRouter] fallback 候选 ${modelId} 已声明 fallback:false,跳过(不参与静默兜底)`,
        );
        continue;
      }

      // 检查能力重叠
      const hasOverlap = reg.adapter.config.capabilities.some((cap) =>
        originalCaps.has(cap),
      );
      if (hasOverlap) {
        fallbacks.push(modelId);
      }
    }

    if (fallbacks.length > 0) {
      this.logger.log(
        `[ModelRouter] ${originalModelId} 的兜底候选: ${fallbacks.join(', ')}`,
      );
    } else {
      this.logger.warn(
        `[ModelRouter] ${originalModelId} 无可用兜底模型(启用集合+健康+能力过滤后为空),失败将向上抛出`,
      );
    }

    return fallbacks;
  }
}
