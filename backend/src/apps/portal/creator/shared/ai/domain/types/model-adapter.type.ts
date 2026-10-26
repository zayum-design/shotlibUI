import { UnifiedModelRequest } from './unified-request.type';
import { UnifiedModelResponse } from './unified-response.type';
import { ModelHealthDetail } from './unified-response.type';
import { HealthStatus, ModelCapability, PollingMode } from './task-status.enum';

/**
 * 流式生成的结束信息（生成器 return 值，不进入事件流——
 * controller 的 else 分支会把未知事件 type 的 delta 拼进 content，禁止新事件 type）。
 */
export interface StreamProcessResult {
  /**
   * 上游流结束原因（OpenAI 兼容 SSE 的 finish_reason）：
   * 'stop'=自然完成；'length'=输出达到 max_tokens 被截断（reasoning 模型思考耗尽预算时
   * 正文为空或半截——续传层据此触发续写）；undefined=上游未下发或旧适配器覆写未返回。
   */
  finishReason?: string;
}

/**
 * 适配器配置
 */
export interface AdapterConfig {
  /** 模型ID */
  modelId: string;

  /** 模型名称 */
  modelName: string;

  /** 模型类型 */
  modelType: 'text' | 'image' | 'video' | 'music' | 'voice';

  /** 支持的变体ID列表 */
  variantIds?: string[];

  /** 能力列表 */
  capabilities: ModelCapability[];

  /** 是否支持异步任务 */
  isAsync: boolean;

  /** 轮询模式 */
  pollingMode?: PollingMode;

  /** 是否启用 */
  enabled: boolean;

  /** API Key 环境变量名 */
  apiKeyEnv?: string;

  /** Base URL */
  baseUrl?: string;

  /** API 文档 URL */
  apiDocUrl?: string;

  /** 变体配置 */
  variants?: Array<{
    id: string;
    name: string;
    type: 'text' | 'image' | 'video' | 'music' | 'voice';
    baseUrl: string;
    enabled: boolean;
    supports?: Record<string, any>;
    duration?: {
      min: number;
      max: number;
      default: number;
      allowAuto: boolean;
    };
    priceType?: string;
    price?: number;
    credit_price?: number;
    credit_price_1080p?: number;
    /** 按输出分辨率区分的单价（元/秒、积分/秒），存在时优先于 credit_price */
    resolution_prices?: Record<
      string,
      { price?: number; credit_price?: number }
    >;
    apiDocUrl?: string;
    /** 模型能力描述（model.json variant.description，下发前端展示） */
    description?: string;
  }>;
}

/**
 * 模型适配器接口
 * 所有模型适配器必须实现此接口
 */
export interface IModelAdapter {
  /** 适配器配置 */
  readonly config: AdapterConfig;

  /** 初始化 */
  initialize(): Promise<void>;

  /**
   * 健康检查
   */
  healthCheck(): Promise<HealthStatus>;

  /**
   * 同步处理请求
   * 适用于 text, image 等同步返回的模型
   */
  process(request: UnifiedModelRequest): Promise<UnifiedModelResponse>;

  /**
   * 提交异步任务
   * 适用于 video, music 等异步返回的模型
   */
  submit?(request: UnifiedModelRequest): Promise<UnifiedModelResponse>;

  /**
   * 流式文本生成（OpenAI 兼容 SSE）：逐 chunk 产出思考（reasoning_content）
   * 与正文（content）增量。由文本类适配器提供（BaseAdapter 通用实现）。
   * 生成器 return 值携带结束原因（finish_reason），供续传层感知 max_tokens 截断。
   */
  streamProcess?(
    request: UnifiedModelRequest,
  ): AsyncGenerator<
    { type: 'reasoning' | 'content'; delta: string },
    StreamProcessResult,
    undefined
  >;

  /**
   * 带断点续传的流式文本生成（BaseAdapter 通用实现）：上游断流时携带已产出
   * 内容尾部自动重试（默认 2 次），客户端断开（abortSignal）不重试。
   * 事件语义与 streamProcess 一致，续传后 content 已做重叠去重。
   */
  streamProcessWithResume?(
    request: UnifiedModelRequest,
    opts?: { maxRetries?: number },
  ): AsyncGenerator<
    { type: 'reasoning' | 'content'; delta: string },
    StreamProcessResult,
    undefined
  >;

  /**
   * 查询异步任务状态
   */
  query?(taskId: string, modelId?: string): Promise<UnifiedModelResponse>;

  /**
   * 取消异步任务
   */
  cancel?(taskId: string): Promise<boolean>;

  /**
   * 参数转换：统一请求 → 厂商请求
   */
  transformRequest(request: UnifiedModelRequest): any;

  /**
   * 参数转换：厂商响应 → 统一响应
   */
  transformResponse(
    rawResponse: any,
    metadata?: { modelId: string; processingTime: number },
  ): UnifiedModelResponse;

  /**
   * 构建预览请求体
   */
  buildPreviewBody?(mode: string, params: Record<string, any>): any;

  /**
   * 获取 API Base URL
   */
  getApiBaseUrl?(variantId?: string): string;

  /**
   * 获取 API 文档 URL
   */
  getApiDocUrl?(): string;

  /**
   * 构建预览 Headers
   */
  buildPreviewHeaders?(): Record<string, string>;

  /**
   * 获取脱敏后的 API Key
   */
  getMaskedApiKey?(): string;

  /**
   * 获取提示词模板查找路径（可选，子类可覆盖）
   * 返回按优先级排序的路径列表
   */
  getPromptPaths?(promptType: string): string[];
}

/**
 * 适配器注册信息
 */
export interface AdapterRegistration {
  adapter: IModelAdapter;
  priority?: number;
  weight?: number;
}
