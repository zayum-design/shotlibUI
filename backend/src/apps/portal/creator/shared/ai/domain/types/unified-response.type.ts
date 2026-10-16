import { TaskStatus, HealthStatus, CircuitState } from './task-status.enum';

/**
 * 统一响应数据
 */
export interface UnifiedResponseData {
  /** 文本内容 */
  content?: string;

  /** 生成的媒体URL列表（图片/视频/音乐） */
  urls?: string[];

  /** 异步任务ID */
  taskId?: string;

  /** 任务状态 */
  status?: TaskStatus;

  /** 进度百分比 (0-100) */
  progress?: number;

  /** 额外数据 */
  extra?: Record<string, any>;
}

/**
 * 统一响应元数据
 */
export interface UnifiedResponseMetadata {
  /** 实际使用的模型ID */
  modelId: string;

  /** 处理耗时（毫秒） */
  processingTime: number;

  /** 时间戳 */
  timestamp: string;

  /** Token使用量 */
  tokens?: {
    prompt?: number;
    completion?: number;
    total?: number;
  };

  /** 原始响应（调试用） */
  rawResponse?: any;

  /** 是否经过fallback */
  isFallback?: boolean;

  /** fallback前的原始模型 */
  originalModelId?: string;

  /** 重试次数 */
  retryCount?: number;
}

/**
 * 统一错误信息
 */
export interface UnifiedErrorInfo {
  /** 错误码 */
  code: string;

  /** 错误消息 */
  message: string;

  /** 错误详情 */
  details?: any;

  /** 是否可重试 */
  retryable?: boolean;

  /** 重试任务ID（轮询超时等场景下返回） */
  retryTaskId?: string;
}

/**
 * 统一模型响应
 * 所有模型调用的统一返回格式
 */
export interface UnifiedModelResponse {
  /** 是否成功 */
  success: boolean;

  /** 响应数据 */
  data: UnifiedResponseData;

  /** 元数据 */
  metadata: UnifiedResponseMetadata;

  /** 错误信息（失败时） */
  error?: UnifiedErrorInfo;
}

/**
 * 健康状态详情
 */
export interface ModelHealthDetail {
  modelId: string;
  status: HealthStatus;
  lastCheckedAt: string;
  latency?: number;
  errorRate?: number;
  consecutiveFailures?: number;
  circuitState?: CircuitState;
  message?: string;
}

/**
 * 批量响应
 */
export interface UnifiedBatchResponse {
  results: UnifiedModelResponse[];
  metadata: {
    totalCount: number;
    successCount: number;
    failCount: number;
    totalProcessingTime: number;
  };
}

/**
 * 任务查询响应（异步任务）
 */
export interface TaskQueryResponse extends UnifiedModelResponse {
  data: UnifiedResponseData & {
    taskId: string;
    status: TaskStatus;
    result?: any;
    error?: UnifiedErrorInfo;
  };
}
