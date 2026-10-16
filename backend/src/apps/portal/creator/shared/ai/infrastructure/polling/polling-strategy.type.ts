import { TaskStatus } from '@/shared/ai/domain/types/task-status.enum';

/**
 * 轮询策略配置
 */
export interface PollingConfig {
  /** 轮询间隔（毫秒） */
  interval?: number;

  /** 最大轮询次数 */
  maxAttempts?: number;

  /** 总超时时间（毫秒） */
  timeout?: number;

  /** 退避倍数（每次轮询间隔乘以这个数） */
  backoffMultiplier?: number;

  /** 进度回调 */
  onProgress?: (progress: number) => void;
}

/**
 * 轮询状态
 */
export interface PollingState {
  taskId: string;
  modelId: string;
  status: TaskStatus;
  attempts: number;
  startTime: number;
  lastPollTime: number;
  result?: any;
  error?: any;
}

/**
 * 默认轮询配置
 */
export const DEFAULT_POLLING_CONFIG: Required<
  Omit<PollingConfig, 'onProgress'>
> = {
  interval: 5000,
  maxAttempts: 120,
  timeout: 600000, // 10分钟
  backoffMultiplier: 1.0,
};

/**
 * 状态转换映射
 * 不同厂商的状态 → 统一 TaskStatus
 */
export const STATUS_NORMALIZATION_MAP: Record<string, TaskStatus> = {
  // 通用状态
  pending: TaskStatus.PENDING,
  running: TaskStatus.RUNNING,
  processing: TaskStatus.RUNNING,
  generating: TaskStatus.RUNNING,
  succeeded: TaskStatus.COMPLETED,
  completed: TaskStatus.COMPLETED,
  success: TaskStatus.COMPLETED,
  done: TaskStatus.COMPLETED,
  failed: TaskStatus.FAILED,
  error: TaskStatus.FAILED,
  canceled: TaskStatus.CANCELED,
  cancelled: TaskStatus.CANCELED,
  timeout: TaskStatus.TIMEOUT,

  // 阿里云特定
  PENDING: TaskStatus.PENDING,
  RUNNING: TaskStatus.RUNNING,
  SUCCEEDED: TaskStatus.COMPLETED,
  FAILED: TaskStatus.FAILED,
  CANCELED: TaskStatus.CANCELED,
  UNKNOWN: TaskStatus.PENDING,

  // Suno 特定
  complete: TaskStatus.COMPLETED,
  pending_callback: TaskStatus.RUNNING,
};

/**
 * 将厂商状态归一化为统一状态
 */
export function normalizeTaskStatus(rawStatus: string): TaskStatus {
  return STATUS_NORMALIZATION_MAP[rawStatus] || TaskStatus.PENDING;
}
