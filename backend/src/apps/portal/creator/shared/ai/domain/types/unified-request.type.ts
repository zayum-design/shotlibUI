import {
  ModelCapability,
  PollingMode,
  RoutingStrategy,
} from './task-status.enum';

/**
 * 统一输入格式
 * 屏蔽不同模型类型的差异
 */
export interface UnifiedInput {
  // 文本输入
  text?: string;
  messages?: Array<{
    role: 'system' | 'user' | 'assistant';
    content: string;
  }>;

  // 媒体输入（图片/视频/音频URL或Base64）
  imageUrl?: string;
  imageUrls?: string[];
  videoUrl?: string;
  videoUrls?: string[];
  audioUrl?: string;
  audioUrls?: string[];

  // 视频生成专用
  firstFrameUrl?: string;
  lastFrameUrl?: string;
  referenceImageUrls?: string[];
  referenceVideoUrls?: string[];
  referenceAudioUrls?: string[];
  /**
   * 衍生尾帧后置拼接(H3 Context-IR 新契约):运行时截取的上一视频尾帧,
   * 不进 IR 输入(保证 IR 缓存签名稳定),由厂商适配器在生成前追加为参考数组
   * 最后一张并按分镜注入首帧引导语。仅 comfyui H3 链路发送,其他厂商忽略。
   */
  derivativeFirstFrames?: Array<{ shotIndex: number; imageUrl: string }>;

  // 原始输入（透传）
  raw?: any;
}

/**
 * 统一模型请求
 * 所有模型调用的入口参数
 */
export interface UnifiedModelRequest {
  /** 目标模型ID */
  modelId: string;

  /** 任务类型 */
  taskType: 'text' | 'image' | 'video' | 'music' | 'voice';

  /** 操作类型 */
  operation:
    | 'generate'
    | 'chat'
    | 'edit'
    | 'variation'
    | 'upscale'
    | 'inpaint'
    | 'translate'
    | 'summarize'
    | 'analyze'
    | 'frames_to_video'
    | 'references_to_video'
    | 'text_to_video'
    | 'image_to_video';

  /** 统一输入 */
  input: UnifiedInput;

  /** 额外参数（厂商特定参数） */
  parameters?: Record<string, any>;

  /** 系统提示词（文本模型用） */
  systemPrompt?: string;

  /** 提示词模板类型 */
  promptType?: string;

  /** 调用选项 */
  options?: {
    /** 超时时间（毫秒） */
    timeout?: number;

    /** 外部取消信号（流式调用：客户端断开时联动中止上游请求） */
    abortSignal?: AbortSignal;

    /** 重试次数 */
    retries?: number;

    /** Fallback 模型ID列表 */
    fallbackModelIds?: string[];

    /** 路由策略 */
    routingStrategy?: RoutingStrategy;

    /** 轮询模式（异步任务） */
    pollingMode?: PollingMode;

    /** 轮询配置 */
    pollingConfig?: {
      interval?: number; // 轮询间隔(ms)
      maxAttempts?: number; // 最大轮询次数
      timeout?: number; // 总超时(ms)
    };

    /**
     * 提交成功拿到远端 taskId 后立即回调（同步轮询开始前）。
     * 用途：Bull 处理器把 taskId 持久化到 job.progress——服务端重启导致
     * job 被重新投递时，凭此 taskId 续轮询而不是重复提交模型（防重复计费）
     */
    onTaskId?: (taskId: string) => void | Promise<void>;

    /** 是否返回原始响应 */
    includeRawResponse?: boolean;

    /** 是否流式输出 */
    stream?: boolean;
  };
}

/**
 * 批量请求
 */
export interface UnifiedBatchRequest extends Omit<
  UnifiedModelRequest,
  'input'
> {
  inputs: UnifiedInput[];
}

/**
 * 模型路由上下文
 */
export interface RoutingContext {
  request: UnifiedModelRequest;
  preferredCapabilities?: ModelCapability[];
  excludeModelIds?: string[];
  priority?: number;
}
