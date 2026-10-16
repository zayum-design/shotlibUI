/**
 * 统一任务状态枚举
 * 覆盖所有模型类型的异步任务状态
 */
export enum TaskStatus {
  PENDING = 'pending',
  RUNNING = 'running',
  COMPLETED = 'completed',
  FAILED = 'failed',
  CANCELED = 'canceled',
  TIMEOUT = 'timeout',
}

/**
 * 模型健康状态
 */
export enum HealthStatus {
  HEALTHY = 'healthy',
  DEGRADED = 'degraded',
  UNHEALTHY = 'unhealthy',
  UNKNOWN = 'unknown',
}

/**
 * 熔断器状态
 */
export enum CircuitState {
  CLOSED = 'closed',
  OPEN = 'open',
  HALF_OPEN = 'half_open',
}

/**
 * 支持的模型能力
 */
export enum ModelCapability {
  TEXT_GENERATION = 'text_generation',
  TEXT_CHAT = 'text_chat',
  TEXT_SUMMARIZATION = 'text_summarization',
  TEXT_TRANSLATION = 'text_translation',
  TEXT_ANALYSIS = 'text_analysis',
  IMAGE_GENERATION = 'image_generation',
  IMAGE_EDIT = 'image_edit',
  IMAGE_VARIATION = 'image_variation',
  IMAGE_UPSCALE = 'image_upscale',
  VIDEO_GENERATION = 'video_generation',
  VIDEO_EDIT = 'video_edit',
  VIDEO_STYLE_TRANSFER = 'video_style_transfer',
  MUSIC_GENERATION = 'music_generation',
  MUSIC_LYRICS = 'music_lyrics',
  VOICE_DESIGN = 'voice_design',
  ASYNC_TASK = 'async_task',
  STREAMING = 'streaming',
  BATCH_PROCESSING = 'batch_processing',
}

/**
 * 路由策略
 */
export enum RoutingStrategy {
  EXACT = 'exact',
  FALLBACK = 'fallback',
  ROUND_ROBIN = 'round_robin',
  LEAST_LATENCY = 'least_latency',
  HEALTH_PRIORITY = 'health_priority',
}

/**
 * 轮询模式
 */
export enum PollingMode {
  SERVER_SIDE = 'server_side', // SDK内部轮询直到完成
  CLIENT_SIDE = 'client_side', // 提交返回taskId，前端轮询
}
