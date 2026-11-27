import { Logger } from '@nestjs/common';
import * as path from 'path';
import {
  UnifiedModelRequest,
  UnifiedInput,
} from '@/shared/ai/domain/types/unified-request.type';
import {
  UnifiedModelResponse,
  UnifiedResponseMetadata,
} from '@/shared/ai/domain/types/unified-response.type';
import {
  AdapterConfig,
  IModelAdapter,
  StreamProcessResult,
} from '@/shared/ai/domain/types/model-adapter.type';
import {
  HealthStatus,
  TaskStatus,
} from '@/shared/ai/domain/types/task-status.enum';
import {
  ModelException,
  ModelParameterException,
} from '@/shared/ai/domain/exceptions/model.exception';
import { IModelErrorParser } from '@/shared/ai/domain/errors/model-error-parser.interface';
import {
  writeToLogFile,
  writeLLMLog,
} from '@/shared/core/utils/log-writer.util';
import {
  getMemberEnvValue,
  isSaasMode,
} from '@/shared/member-env/member-env.context';

/**
 * 上游 SSE 空闲掐流阈值（毫秒）：超过该时长流上无任何数据，
 * 判定上游停滞（网络中断/服务商挂起），快速失败让用户重试，避免长时间假死。
 * 深度思考模型思考过程是连续增量，正常间隔远小于该值，120s 足够保守。
 */
export const UPSTREAM_SSE_IDLE_TIMEOUT_MS = 120_000;

/**
 * `<think>` 标签分流器（流式）：MiniMax M3 等模型不返回 reasoning_content 字段，
 * 而是把思考内嵌在 content 里用 <think>…</think> 包裹（直连 M3 实测）。
 * 统一在流式层把 <think> 段分流为 reasoning 事件，让前端深度思考行展示
 * 与正文累计都与 reasoning_content 类模型（kimi/deepseek）行为一致。
 * 标签可能跨 chunk 拆开，用尾部缓冲匹配半个标签；
 * 开头若出现 </think>（省略开标签的 Qwen 风格）则前文全部视为思考。
 */
export function createThinkTagSplitter(): {
  push: (delta: string) => Array<{ type: 'reasoning' | 'content'; delta: string }>;
  flush: () => Array<{ type: 'reasoning' | 'content'; delta: string }>;
} {
  const OPEN = '<think>';
  const CLOSE = '</think>';
  const HOLD = CLOSE.length - 1; // 尾部最多保留半个标签长度等待补齐
  let mode: 'detect' | 'think' | 'content' = 'detect';
  let held = '';

  const process = (
    delta: string,
  ): Array<{ type: 'reasoning' | 'content'; delta: string }> => {
    const out: Array<{ type: 'reasoning' | 'content'; delta: string }> = [];
    let text = held + delta;
    held = '';
    while (text) {
      if (mode === 'content') {
        out.push({ type: 'content', delta: text });
        return out;
      }
      if (mode === 'think') {
        const idx = text.indexOf(CLOSE);
        if (idx >= 0) {
          if (idx > 0) {
            out.push({ type: 'reasoning', delta: text.slice(0, idx) });
          }
          text = text.slice(idx + CLOSE.length);
          mode = 'content';
          continue;
        }
        // 未闭合：尾部可能是半个 </think>，保留等待下一片
        if (text.length > HOLD) {
          out.push({
            type: 'reasoning',
            delta: text.slice(0, text.length - HOLD),
          });
          held = text.slice(-HOLD);
        } else {
          held = text;
        }
        return out;
      }
      // detect：开头检测 <think>（容忍前导空白）
      const rest = text.replace(/^\s+/, '');
      if (!rest) return out; // 纯空白吞掉等待下一片
      if (rest.length < OPEN.length && OPEN.startsWith(rest)) {
        held = rest; // 可能是半个开标签，继续等
        return out;
      }
      if (rest.startsWith(OPEN)) {
        mode = 'think';
        text = rest.slice(OPEN.length);
        continue;
      }
      // 非开标签开头：看首片里是否有闭合标签（省略开标签风格，前文全算思考）
      const closeIdx = text.indexOf(CLOSE);
      if (closeIdx >= 0) {
        if (closeIdx > 0) {
          out.push({ type: 'reasoning', delta: text.slice(0, closeIdx) });
        }
        text = text.slice(closeIdx + CLOSE.length);
        mode = 'content';
        continue;
      }
      // 无任何思考标记：正文模式
      mode = 'content';
      out.push({ type: 'content', delta: text });
      return out;
    }
    return out;
  };

  return {
    push: process,
    flush: () => {
      const out: Array<{ type: 'reasoning' | 'content'; delta: string }> = [];
      if (held) {
        // detect 态残留只可能是半个开标签（非标签文本），按正文；think 态按思考
        out.push({ type: mode === 'think' ? 'reasoning' : 'content', delta: held });
        held = '';
      }
      return out;
    },
  };
}

/**
 * 断点续传：重试次数上限（额外尝试数；总尝试 = 1 + 该值，默认 1+2=3）。
 * 单次流最长 40min，2 次续传把最坏总等待压到约 2 小时；绝大多数断流一次续传即接上。
 */
export const STREAM_RESUME_MAX_RETRIES = 2;
/** 断点续传：回注给模型的已产出内容末尾长度（字符）。散文/JSON 语法局部性下 2000 足够衔接。 */
export const STREAM_RESUME_TAIL_CHARS = 2000;
/**
 * 断点续传：续传后新 content 的重叠检测窗口（字符）。
 * 上界自洽：模型只能重复回注给它的 TAIL_CHARS 内容（更早的内容它看不见），
 * 窗口 = 回注尾部长度恰好封顶；窗口内的极端自发多写残留由下游 JSON 修复管线兜底。
 */
export const STREAM_RESUME_OVERLAP_WINDOW = 2000;
/** 断点续传：两次尝试之间的间隔（毫秒），给上游瞬断/限流留恢复时间。 */
export const STREAM_RESUME_RETRY_DELAY_MS = 1000;

/**
 * 重叠去重：续传输出开头若与已产出正文末尾逐字重复（模型无视续传指令重新接龙），
 * 裁掉最长重叠前缀。正常续写（无重复）返回原文，零误伤。
 * 复杂度 O(window²) ≈ 400 万次字符比较 ≈ 几 ms，一次性开销可忽略。
 */
export function stripResumeOverlap(
  oldContent: string,
  newContent: string,
): string {
  if (!oldContent || !newContent) return newContent;
  const max = Math.min(
    oldContent.length,
    newContent.length,
    STREAM_RESUME_OVERLAP_WINDOW,
  );
  for (let len = max; len > 0; len--) {
    if (oldContent.endsWith(newContent.slice(0, len))) {
      return newContent.slice(len);
    }
  }
  return newContent;
}

/**
 * 适配器基类
 *
 * 提供通用的:
 * 1. 配置管理
 * 2. 请求/响应转换框架
 * 3. 错误处理
 * 4. 日志记录
 */
export abstract class BaseAdapter implements IModelAdapter {
  protected readonly logger: Logger;
  protected initialized = false;

  abstract readonly config: AdapterConfig;

  constructor() {
    this.logger = new Logger(this.constructor.name);
  }

  /**
   * 初始化适配器
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    try {
      await this.doInitialize();
      this.initialized = true;
      this.logger.log(`[${this.config.modelId}] 初始化完成`);
    } catch (error) {
      this.logger.error(`[${this.config.modelId}] 初始化失败:`, error);
      throw error;
    }
  }

  /**
   * 子类实现的初始化逻辑
   */
  protected abstract doInitialize(): Promise<void>;

  /**
   * 健康检查
   */
  abstract healthCheck(): Promise<HealthStatus>;

  /**
   * 同步处理
   */
  abstract process(request: UnifiedModelRequest): Promise<UnifiedModelResponse>;

  /**
   * 提交异步任务（可选）
   */
  submit?(request: UnifiedModelRequest): Promise<UnifiedModelResponse>;

  /**
   * 查询异步任务（可选）
   */
  query?(taskId: string, modelId?: string): Promise<UnifiedModelResponse>;

  /**
   * 取消异步任务（可选）
   */
  cancel?(taskId: string): Promise<boolean>;

  /**
   * 创建错误解析器（子类必须实现）
   */
  protected abstract createErrorParser(): IModelErrorParser;

  /**
   * 统一 HTTP 错误处理入口
   * 所有适配器在检测到 !response.ok 时应调用此方法
   */
  protected async handleHttpError(response: Response): Promise<never> {
    const parser = this.createErrorParser();
    const bodyText = await response.text().catch(() => undefined);
    const parsed = parser.parseHttpError(response, bodyText);
    throw parser.toException(parsed);
  }

  /**
   * 统一业务错误处理入口
   * 所有适配器在检测到 HTTP 200 但 body 包含错误时应调用此方法
   */
  protected handleBusinessError(rawData: any): void {
    const parser = this.createErrorParser();
    const parsed = parser.parseBusinessError(rawData);
    if (parsed) {
      throw parser.toException(parsed);
    }
  }

  /**
   * 转换请求参数
   */
  abstract transformRequest(request: UnifiedModelRequest): any;

  /**
   * 转换响应参数
   */
  abstract transformResponse(
    rawResponse: any,
    metadata?: { modelId: string; processingTime: number },
  ): UnifiedModelResponse;

  /**
   * 构建成功响应
   */
  protected buildSuccessResponse(
    data: UnifiedModelResponse['data'],
    metadata: Partial<UnifiedResponseMetadata>,
  ): UnifiedModelResponse {
    return {
      success: true,
      data,
      metadata: {
        modelId: metadata.modelId || this.config.modelId,
        processingTime: metadata.processingTime || 0,
        timestamp: new Date().toISOString(),
        ...metadata,
      },
    };
  }

  /**
   * 构建错误响应
   */
  protected buildErrorResponse(
    error: Error | ModelException,
    metadata?: Partial<UnifiedResponseMetadata>,
  ): UnifiedModelResponse {
    const isModelException = error instanceof ModelException;

    return {
      success: false,
      data: {
        status: TaskStatus.FAILED,
      },
      metadata: {
        modelId: metadata?.modelId || this.config.modelId,
        processingTime: metadata?.processingTime || 0,
        timestamp: new Date().toISOString(),
        ...metadata,
      },
      error: {
        code: isModelException ? error.code : 'ADAPTER_ERROR',
        message: error.message || '适配器处理失败',
        details: isModelException ? error.details : undefined,
        retryable: isModelException ? error.retryable : true,
      },
    };
  }

  /**
   * 解析统一输入
   * 将 UnifiedInput 转换为模型特定的输入格式
   */
  protected parseInput(input: UnifiedInput): {
    text?: string;
    messages?: Array<{ role: string; content: string }>;
    images?: string[];
    videos?: string[];
    audios?: string[];
  } {
    return {
      text: input.text,
      messages: input.messages,
      images:
        input.imageUrls || (input.imageUrl ? [input.imageUrl] : undefined),
      videos:
        input.videoUrls || (input.videoUrl ? [input.videoUrl] : undefined),
      audios:
        input.audioUrls || (input.audioUrl ? [input.audioUrl] : undefined),
    };
  }

  /**
   * 带超时的 fetch 封装，自动记录外部 API 请求/响应日志
   */
  protected async fetchWithTimeout(
    url: string,
    options: RequestInit & { timeout?: number },
  ): Promise<Response> {
    const { timeout = 30000, ...fetchOptions } = options;
    const startTime = Date.now();

    // 构造请求日志对象
    const logEntry: Record<string, any> = {
      type: 'external_api_request',
      timestamp: new Date().toISOString(),
      provider: this.config.modelId,
      url,
      method: fetchOptions.method || 'GET',
      headers: this.sanitizeApiHeaders(fetchOptions.headers),
      body: this.tryParseBody(fetchOptions.body),
    };

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    try {
      const response = await fetch(url, {
        ...fetchOptions,
        signal: controller.signal,
      });

      // 读取响应体（使用 clone 避免消耗原始 Response）
      let responseBody: any = null;
      try {
        const cloned = response.clone();
        const text = await cloned.text();
        responseBody = this.tryParseJson(text);
      } catch (readError) {
        // 超时中止发生在响应体流式传输期间时,clone 读取会以中止错误 reject;
        // 若在此处吞掉,调用方拿到的仍是已中止的 Response,后续 .json() 只会得到
        // 误导性的 "Body is unusable: Body has already been read"(2026-10-26 实测:
        // deepseek-v4-pro 180s 超时掐断报此文案,真实超时原因被掩盖)。
        // 这里把中止重新抛出让适配器按超时分类(各适配器 catch 的 AbortError 分支)。
        if (controller.signal.aborted) {
          throw new DOMException('请求超时,已被中止', 'AbortError');
        }
        responseBody = '[无法读取响应体]';
      }

      logEntry.responseStatus = response.status;
      logEntry.responseBody = responseBody;
      logEntry.duration = Date.now() - startTime;
      writeToLogFile(logEntry);

      // 同时写入 LLM 日志（JSON 格式，包含完整请求/响应）
      writeLLMLog(
        this.config.modelId,
        this.config.modelId,
        {
          baseUrl: url,
          method: fetchOptions.method || 'GET',
          headers: this.sanitizeApiHeaders(fetchOptions.headers),
          body: this.tryParseBody(fetchOptions.body),
        },
        {
          status: response.status,
          body: responseBody,
        },
        {
          url,
          method: fetchOptions.method || 'GET',
          headers: this.sanitizeApiHeaders(fetchOptions.headers),
          duration: logEntry.duration,
        },
      );

      return response;
    } catch (error) {
      logEntry.error = error instanceof Error ? error.message : String(error);
      logEntry.duration = Date.now() - startTime;
      writeToLogFile(logEntry);

      // 错误也写入 LLM 日志
      writeLLMLog(
        this.config.modelId,
        this.config.modelId,
        {
          baseUrl: url,
          method: fetchOptions.method || 'GET',
          headers: this.sanitizeApiHeaders(fetchOptions.headers),
          body: this.tryParseBody(fetchOptions.body),
        },
        {
          error: error instanceof Error ? error.message : String(error),
        },
        {
          url,
          method: fetchOptions.method || 'GET',
          headers: this.sanitizeApiHeaders(fetchOptions.headers),
          duration: logEntry.duration,
        },
      );

      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * 流式 fetch 封装（SSE）：与 fetchWithTimeout 的差异——
   * 1. 不 clone/记录响应体（clone().text() 会等整个流结束，且会阻止流式返回）
   * 2. AbortController 仅做总时长上限（流结束后由调用方 clear）
   * 返回原始 Response，body 由调用方流式消费（配合 parseSseChunks）
   */
  protected async fetchStream(
    url: string,
    options: RequestInit & { timeout?: number; abortSignal?: AbortSignal },
  ): Promise<{ response: Response; done: () => void }> {
    const { timeout = 600000, abortSignal, ...fetchOptions } = options;
    const startTime = Date.now();

    writeToLogFile({
      type: 'external_api_request',
      timestamp: new Date().toISOString(),
      provider: this.config.modelId,
      url,
      method: fetchOptions.method || 'GET',
      headers: this.sanitizeApiHeaders(fetchOptions.headers),
      body: this.tryParseBody(fetchOptions.body),
      note: 'stream request (response body not logged)',
    });

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);
    // 支持外部取消（如客户端断开）联动
    abortSignal?.addEventListener('abort', () => controller.abort(), { once: true });
    // abort 事件只派发一次：注册监听前信号已中止则不会再次触发监听，需显式联动一次。
    // 断点续传场景「上一 attempt 失败 ~ 下一 attempt 注册监听」之间的间隙客户端断开时，
    // 若没有本行，新 fetch 会一直跑到总超时为止（对单调用路径同样是无害加固）。
    if (abortSignal?.aborted) controller.abort();

    try {
      const response = await fetch(url, {
        ...fetchOptions,
        signal: controller.signal,
      });
      if (!response.ok) {
        clearTimeout(timeoutId);
        // 错误响应体非流式，直接读出便于排查
        const errorText = await response.text().catch(() => '');
        writeToLogFile({
          type: 'external_api_request',
          timestamp: new Date().toISOString(),
          provider: this.config.modelId,
          url,
          responseStatus: response.status,
          responseBody: this.tryParseJson(errorText),
          duration: Date.now() - startTime,
          error: 'stream request failed',
        });
        return { response, done: () => {} };
      }
      return {
        response,
        done: () => {
          clearTimeout(timeoutId);
          writeToLogFile({
            type: 'external_api_request',
            timestamp: new Date().toISOString(),
            provider: this.config.modelId,
            url,
            responseStatus: response.status,
            duration: Date.now() - startTime,
            note: 'stream finished',
          });
        },
      };
    } catch (error) {
      clearTimeout(timeoutId);
      writeToLogFile({
        type: 'external_api_request',
        timestamp: new Date().toISOString(),
        provider: this.config.modelId,
        url,
        error: error instanceof Error ? error.message : String(error),
        duration: Date.now() - startTime,
      });
      throw error;
    }
  }

  /**
   * 解析 OpenAI 兼容的 SSE 响应流：按 \n\n 分帧，逐 data: 行 JSON 解析。
   * 产出的 chunk 形如 { choices: [{ delta: { content?, reasoning_content? }, finish_reason? }], usage? }
   *
   * 两道防线（生产事故：kimi-k3 流中途停滞，用户假死 10 分钟）：
   * 1. 空闲掐流：单 chunk 等待超过 UPSTREAM_SSE_IDLE_TIMEOUT_MS 无任何数据，
   *    判定上游停滞（网络中断/服务端挂起），抛错让调用方快速失败、用户重试；
   * 2. 结束标记校验：连接关闭但未收到 [DONE] 视为上游中途断流（截断输出不得当作成功），抛错。
   */
  protected async *parseSseChunks(
    response: Response,
  ): AsyncGenerator<any, void, undefined> {
    const reader = response.body?.getReader();
    if (!reader) return;
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let sawDone = false;
    // 空闲掐流：read 与超时 promise 竞速；超时 promise 复用（reject 一次后恒拒绝），
    // 预先挂 catch 防止竞速失败侧产生未处理拒绝
    const idleRejectRef: { fn: (() => void) | null } = { fn: null };
    const idlePromise = new Promise<never>((_, reject) => {
      idleRejectRef.fn = () =>
        reject(
          new ModelException(
            `上游模型流停滞超过${UPSTREAM_SSE_IDLE_TIMEOUT_MS / 1000}秒（网络中断或服务端挂起），请重试`,
            'UPSTREAM_STREAM_STALL',
            504,
            true,
          ),
        );
    });
    idlePromise.catch(() => {});
    while (true) {
      const idleTimer = setTimeout(
        () => idleRejectRef.fn?.(),
        UPSTREAM_SSE_IDLE_TIMEOUT_MS,
      );
      let readResult: ReadableStreamReadResult<Uint8Array>;
      try {
        readResult = await Promise.race([reader.read(), idlePromise]);
      } finally {
        clearTimeout(idleTimer);
      }
      const { done, value } = readResult!;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() || '';
      for (const frame of frames) {
        for (const line of frame.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload) continue;
          if (payload === '[DONE]') {
            sawDone = true;
            return;
          }
          try {
            yield JSON.parse(payload);
          } catch {
            // 非 JSON 行忽略（注释行/心跳）
          }
        }
      }
    }
    if (!sawDone) {
      throw new ModelException(
        '上游连接中断（未收到流结束标记，输出已被截断），请重试',
        'UPSTREAM_STREAM_CUTOFF',
        502,
        true,
      );
    }
  }

  /**
   * 外部 API 请求头脱敏：authorization / api-key 等部分隐藏
   */
  private sanitizeApiHeaders(headers?: HeadersInit): Record<string, string> {
    const result: Record<string, string> = {};
    if (!headers) return result;

    const sensitiveKeys = [
      'authorization',
      'api-key',
      'x-api-key',
      'x-auth-token',
    ];
    const entries =
      headers instanceof Headers
        ? Array.from(headers.entries())
        : Array.isArray(headers)
          ? headers
          : Object.entries(headers);

    for (const [key, value] of entries) {
      const lowerKey = key.toLowerCase();
      if (sensitiveKeys.some((sk) => lowerKey.includes(sk))) {
        const str = String(value);
        result[key] =
          str.length > 8
            ? str.substring(0, 4) + '****' + str.substring(str.length - 4)
            : '****';
      } else {
        result[key] = String(value);
      }
    }

    return result;
  }

  /**
   * 尝试将请求体解析为可记录的格式
   */
  private tryParseBody(body: any): any {
    if (body === undefined || body === null) return null;
    if (typeof body === 'string') {
      return this.tryParseJson(body);
    }
    return body;
  }

  /**
   * 尝试解析 JSON 字符串，失败则返回原字符串
   */
  private tryParseJson(text: string): any {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  /**
   * 解析 API 错误
   */
  protected parseApiError(
    errorText: string,
  ): { code: string; message: string } | null {
    try {
      const errorJson = JSON.parse(errorText);
      return {
        code: errorJson.error?.code || errorJson.code || 'UNKNOWN',
        message: errorJson.error?.message || errorJson.message || errorText,
      };
    } catch {
      return null;
    }
  }

  /**
   * 获取 API Key(SaaS 模式感知)
   *
   * 经 getMemberEnvValue 读取:SaaS 模式下有会员上下文时返回该会员自己的 Key
   * (严格自备,未填返回空串);无上下文(定时健康检查/非 SaaS)回退 process.env。
   * 每次调用现取——适配器是单例,禁止把 Key 缓存进字段(并发请求会串 Key)。
   */
  protected getApiKey(): string {
    if (!this.config.apiKeyEnv) return '';
    return getMemberEnvValue(this.config.apiKeyEnv);
  }

  /**
   * 当前 API Key(getApiKey 的属性形态,供子类 `this.apiKey` 引用点零改动地动态化)
   *
   * 为什么是 getter 而不是缓存字段:适配器是单例,缓存字段会让并发请求互相覆盖
   * (用户 A 的 Key 被用户 B 覆盖后 A 用错凭据);getter 每次现取,无 setter——
   * 任何残留赋值编译期即报错,由 tsc 兜底防漏改。
   */
  protected get apiKey(): string {
    return this.getApiKey();
  }

  /**
   * doInitialize 里的「env 缺 Key 即禁用」判定(SaaS 模式感知)
   *
   * - 非 SaaS:与旧行为完全一致——env 无 Key 时 config.enabled=false(全局禁用)
   * - SaaS 模式:不禁用(model.json 声明为准);可用性在调用时按当前会员上下文
   *   由 ModelRouter 的凭证闸门拦截(缺 Key 报错引导填写)
   *
   * @returns 是否执行了禁用(便于调用处保留原有 warn 分支)
   */
  protected disableIfNoEnvApiKey(): boolean {
    if (isSaasMode()) return false;
    if (!this.getApiKey()) {
      this.config.enabled = false;
      return true;
    }
    return false;
  }

  /**
   * 健康检查的 Key 判定(SaaS 模式感知)
   *
   * 定时健康检查(30s)无会员上下文,读的是 env 口径;SaaS 模式下 env 缺 Key
   * 不代表模型不可用(会员可能填了自己的 Key),故不因此判 UNHEALTHY——
   * 模型列表的可用性由 model-router 按会员上下文单独修正。
   */
  protected hasApiKeyForHealthCheck(): boolean {
    return !!this.getApiKey() || isSaasMode();
  }

  /**
   * 获取脱敏后的 API Key
   */
  getMaskedApiKey(): string {
    const key = this.getApiKey();
    if (!key || key.length <= 8) return '****';
    return key.substring(0, 4) + '****' + key.substring(key.length - 4);
  }

  /**
   * 获取 API 文档 URL
   */
  getApiDocUrl(): string {
    return this.config.apiDocUrl || '';
  }

  /**
   * 获取提示词模板查找路径
   * 默认返回全局提示词目录下的约定路径
   */
  getPromptPaths(promptType: string): string[] {
    const parts = promptType.split('/');
    const fileName = `${parts.pop()!.replace(/-/g, '_').toUpperCase()}.md`;
    const subDir = parts.join('/');

    return [
      path.join(
        process.cwd(),
        'src/assets/prompts',
        subDir,
        'workflow',
        fileName,
      ),
      path.join(
        process.cwd(),
        'dist/assets/prompts',
        subDir,
        'workflow',
        fileName,
      ),
      path.join(
        process.cwd(),
        'src/assets/prompts',
        subDir,
        'instant',
        fileName,
      ),
      path.join(
        process.cwd(),
        'dist/assets/prompts',
        subDir,
        'instant',
        fileName,
      ),
      path.join(process.cwd(), 'src/assets/prompts', subDir, fileName),
      path.join(process.cwd(), 'dist/assets/prompts', subDir, fileName),
    ];
  }

  /**
   * 流式文本生成（OpenAI 兼容 SSE）：逐 chunk 产出思考（reasoning_content）
   * 与正文（content）增量。通用实现依赖子类的 transformRequest 构造请求体，
   * stream: true 经 parameters 透传（各家 transformRequest 已支持）。
   * 目前仅文本类适配器使用（剧本生成深度思考等场景）。
   * 生成器 return 值携带 finish_reason（length=输出被 max_tokens 截断），
   * 供 streamProcessWithResume 感知截断并续写——不经过事件通道（会污染 controller 累计）。
   */
  async *streamProcess(
    request: UnifiedModelRequest,
  ): AsyncGenerator<
    { type: 'reasoning' | 'content'; delta: string },
    StreamProcessResult,
    undefined
  > {
    const body = this.transformRequest({
      ...request,
      parameters: { ...request.parameters, stream: true },
    });
    const baseUrl = this.getVariantBaseUrl(request.modelId);
    const { response, done } = await this.fetchStream(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.getApiKey()}`,
      },
      body: JSON.stringify(body),
      timeout: request.options?.timeout || 600000,
      abortSignal: request.options?.abortSignal,
    });
    if (!response.ok) {
      done();
      await this.handleHttpError(response);
    }
    // 流式进度日志:每 60s 输出累计思考/正文字符数,区分「真停滞」(走空闲掐流)
    // 与「合法慢生成」(kimi-k3 大提示词 5 万 token 实测 20min+),后续排障不再靠猜
    const startedAt = Date.now();
    let lastLogAt = Date.now();
    let reasoningChars = 0;
    let contentChars = 0;
    // 结束原因：多个 chunk 均可能携带 finish_reason（有的 provider 在独立空 delta chunk 上发），
    // 记录最后一个非空值；reasoning 模型思考耗尽预算时为 'length'，正文 0 字或半截
    let finishReason: string | undefined;
    // <think> 分流:M3 等模型思考内嵌 content,统一拆成 reasoning 事件
    const splitter = createThinkTagSplitter();
    const emitSplit = function* (
      events: Array<{ type: 'reasoning' | 'content'; delta: string }>,
    ): Generator<{ type: 'reasoning' | 'content'; delta: string }> {
      for (const ev of events) {
        if (ev.type === 'reasoning') reasoningChars += ev.delta.length;
        else contentChars += ev.delta.length;
        yield ev;
      }
    };
    try {
      for await (const chunk of this.parseSseChunks(response)) {
        const delta = chunk?.choices?.[0]?.delta;
        const chunkFinish = chunk?.choices?.[0]?.finish_reason;
        if (typeof chunkFinish === 'string' && chunkFinish) {
          finishReason = chunkFinish;
        }
        if (delta?.reasoning_content) {
          reasoningChars += String(delta.reasoning_content).length;
          yield { type: 'reasoning', delta: String(delta.reasoning_content) };
        }
        if (delta?.content) {
          yield* emitSplit(splitter.push(String(delta.content)));
        }
        if (Date.now() - lastLogAt >= 60_000) {
          lastLogAt = Date.now();
          this.logger.log(
            `[streamProcess] model=${request.modelId} 流式进行中 elapsed=${Math.round((Date.now() - startedAt) / 1000)}s reasoning=${reasoningChars}字符 content=${contentChars}字符`,
          );
        }
      }
      yield* emitSplit(splitter.flush());
      this.logger.log(
        `[streamProcess] model=${request.modelId} 流式结束 elapsed=${Math.round((Date.now() - startedAt) / 1000)}s reasoning=${reasoningChars}字符 content=${contentChars}字符 finish_reason=${finishReason ?? '无'}`,
      );
      return { finishReason };
    } finally {
      done();
    }
  }

  /**
   * 带断点续传的流式文本生成：包装 streamProcess，两类中断自动携带
   * 「已产出内容尾部 + 续传指令」重试，对下游透明地继续产出事件。
   * 客户端主动断开（abortSignal.aborted）不重试。两类中断：
   * ① 异常断流（总超时 AbortError / 空闲停滞 / 连接中断等可重试错误）；
   * ② finish_reason=length 截断（reasoning 模型思考耗尽 max_tokens 预算，
   *    上游照常发 [DONE] 正常收尾——kimi-k3 生产事故：思考 10.5 万字符正文 0 字）。
   *
   * 语义保证：
   * - 首次尝试与 streamProcess 逐字节等价（dedupActive=false 零开销透传，零回归红线）；
   *   唯一差异：客户端已断开时首轮循环开头提前抛 CLIENT_DISCONNECTED（原为先发请求再被 abort），
   *   方向安全（客户端已走，重试只会向已关闭响应写数据并可能错误扣积分）。
   * - 续传产生的新 content 先做重叠去重再下发，controller 侧累计不会重复；
   * - 思考阶段断流（content 为空）回注思考尾部，要求模型重新完整输出正文；
   * - 重试请求把续传指令追加到 input.text，systemPrompt / parameters / options 原样保留
   *   （含 abortSignal）。重试 maxTokens 预算重置是必要代价（思考阶段续传需完整新预算），
   *   总量被前端 SSE 总超时（45min）自然封顶。
   * - 生成器 return 值携带最后一次尝试的 finish_reason（仅自然收尾时返回；
   *   length 预算耗尽抛 OUTPUT_TRUNCATED_BY_LENGTH）。
   */
  async *streamProcessWithResume(
    request: UnifiedModelRequest,
    opts?: { maxRetries?: number },
  ): AsyncGenerator<
    { type: 'reasoning' | 'content'; delta: string },
    StreamProcessResult,
    undefined
  > {
    const maxRetries = opts?.maxRetries ?? STREAM_RESUME_MAX_RETRIES;
    const abortSignal = request.options?.abortSignal;

    // 已向下游产出（去重后）的累计：重试回注与重叠去重的唯一事实来源。
    // 只累计实际 yield 出去的值，保证与 controller 侧累计恒等。
    let reasoningSoFar = '';
    let contentSoFar = '';
    // 上一轮尝试的中断原因：仅在两个重试入口赋值（catch 可重试路径='stream-cut'、
    // 成功路径 length 分支='length'），任何一轮重试前必被刷新——不存在残留旧值路径，
    // 下一轮指令构建按它分流，无需跨轮重置逻辑。
    let lastAttemptInterrupt: 'stream-cut' | 'length' = 'stream-cut';

    for (let attempt = 0; ; attempt++) {
      // 重试间隙客户端断开：abort 事件只派发一次，重试发起新 fetch 前必须显式检查，
      // 关闭「上一 attempt 失败 ~ 下一 attempt 注册监听」之间的竞态窗口。
      if (abortSignal?.aborted) {
        throw new ModelException(
          '客户端已断开，中止续传',
          'CLIENT_DISCONNECTED',
          499,
          false,
        );
      }

      let attemptRequest = request;
      if (attempt > 0) {
        const inContentPhase = contentSoFar.length > 0;
        const tail = (inContentPhase ? contentSoFar : reasoningSoFar).slice(
          -STREAM_RESUME_TAIL_CHARS,
        );
        // 指令按「上一轮中断原因 × 正文阶段」三分支：
        // - 异常断流：维持原指令原文（零回归红线）；
        // - length+正文有：正文续传指令，仅把「因网络中断」换成「因输出长度达到上限被截断」；
        // - length+正文空（reasoning 模型思考吃满输出预算的生产主场景）：要求立即止思
        //   直接输出正文——若仍复用「继续思考」指令，temperature=1 下大概率再跑满长思考白耗预算。
        let instruction: string;
        if (lastAttemptInterrupt === 'length' && !inContentPhase) {
          instruction = [
            '',
            '【续传指令】上一次生成时你的思考用尽了全部输出预算，正文一个字都还没来得及输出。以下是你此前思考记录的末尾（仅供衔接参考）：',
            '<<<已思考内容末尾>>>',
            tail,
            '<<<结束>>>',
            '你的思考预算已用尽。思考已充分，立即停止思考，不要再输出任何思考内容，直接从头完整输出全部正文（正文此前尚未输出任何内容）。',
          ].join('\n');
        } else if (lastAttemptInterrupt === 'length') {
          instruction = [
            '',
            '【续传指令】上一次生成因输出长度达到上限被截断，正文输出到一半被截断。以下是你已输出正文的末尾（截断点，仅供衔接参考）：',
            '<<<已输出正文末尾>>>',
            tail,
            '<<<结束>>>',
            '请从上述截断点继续逐字输出正文剩余部分：严禁重复「已输出正文末尾」中的任何文字，严禁重新开头或输出开场白/解释，直接输出正文的后续内容。',
          ].join('\n');
        } else {
          instruction = inContentPhase
            ? [
                '',
                '【续传指令】上一次生成因网络中断，正文输出到一半被截断。以下是你已输出正文的末尾（截断点，仅供衔接参考）：',
                '<<<已输出正文末尾>>>',
                tail,
                '<<<结束>>>',
                '请从上述截断点继续逐字输出正文剩余部分：严禁重复「已输出正文末尾」中的任何文字，严禁重新开头或输出开场白/解释，直接输出正文的后续内容。',
              ].join('\n')
            : [
                '',
                '【续传指令】上一次生成因网络中断，思考过程进行到一半被截断。以下是你此前思考记录的末尾（仅供衔接参考）：',
                '<<<已思考内容末尾>>>',
                tail,
                '<<<结束>>>',
                '请基于以上思考记录继续完成剩余思考（不要重复已有内容），然后从头完整输出全部正文（正文此前尚未输出任何内容）。',
              ].join('\n');
        }

        if (request.input.messages?.length) {
          attemptRequest = {
            ...request,
            input: {
              ...request.input,
              messages: [
                ...request.input.messages,
                { role: 'user' as const, content: instruction },
              ],
            },
          };
        } else {
          attemptRequest = {
            ...request,
            input: {
              ...request.input,
              text: `${request.input.text ?? ''}${instruction}`,
            },
          };
        }
      }

      // 续传尝试的 content 开头做重叠去重：窗口内缓冲，冲刷时一次性裁掉与
      // 已累计正文尾部的最长重复前缀（重复可能跨多个 delta，只看首个 delta 不够）。
      // 首次尝试 dedupActive=false，零开销透传。
      let dedupPending = '';
      let dedupActive = attempt > 0;
      const takeDedup = (): string => {
        if (!dedupPending) return '';
        const trimmed = stripResumeOverlap(contentSoFar, dedupPending);
        dedupPending = '';
        return trimmed;
      };

      try {
        // 闭包包装器捕获内层生成器的 return 值（finish_reason）：for-await 拿不到
        // 生成器返回值，yield* 又无法与循环体内的去重/累计逻辑共存——用包装器把
        // return 写进外层变量，事件序列逐字节透传不变。提前终止（客户端断开）时
        // attemptFinish 不赋值，走异常路径，无影响。
        let attemptFinish: StreamProcessResult | undefined;
        const wrap = async function* (
          gen: AsyncGenerator<
            { type: 'reasoning' | 'content'; delta: string },
            StreamProcessResult,
            undefined
          >,
        ): AsyncGenerator<
          { type: 'reasoning' | 'content'; delta: string },
          void,
          undefined
        > {
          attemptFinish = yield* gen;
        };
        for await (const ev of wrap(this.streamProcess(attemptRequest))) {
          if (ev.type === 'reasoning') {
            reasoningSoFar += ev.delta;
            yield ev;
            continue;
          }
          if (!dedupActive) {
            contentSoFar += ev.delta;
            yield ev;
            continue;
          }
          dedupPending += ev.delta;
          if (dedupPending.length >= STREAM_RESUME_OVERLAP_WINDOW) {
            dedupActive = false;
            const flushed = takeDedup();
            if (flushed) {
              contentSoFar += flushed;
              yield { type: 'content', delta: flushed };
            }
          }
        }
        // 流正常结束：冲刷残留的去重缓冲（总输出不足窗口时走这里），净增量不丢
        const flushed = takeDedup();
        if (flushed) {
          contentSoFar += flushed;
          yield { type: 'content', delta: flushed };
        }
        // finish_reason=length：正文被 max_tokens 截断（reasoning 模型思考耗尽预算时
        // 正文 0 字或半截），上游照常发 [DONE]——纳入断点续传，不再静默返回残缺内容
        if (attemptFinish?.finishReason === 'length') {
          if (attempt >= maxRetries) {
            throw new ModelException(
              `模型输出达到长度上限被截断（共${maxRetries + 1}次尝试，思考${reasoningSoFar.length}字/正文${contentSoFar.length}字），请缩小生成范围或切换模型`,
              'OUTPUT_TRUNCATED_BY_LENGTH',
              504,
              false,
            );
          }
          lastAttemptInterrupt = 'length';
          this.logger.warn(
            `[streamResume] model=${request.modelId} 第${attempt + 1}/${maxRetries + 1}次尝试 finish_reason=length 截断，` +
              `已累计 reasoning=${reasoningSoFar.length}字符 content=${contentSoFar.length}字符，` +
              `${STREAM_RESUME_RETRY_DELAY_MS}ms 后自动续写`,
          );
          // 续传提示下发到思考行：对用户解释停顿，兼作重试间隙的 SSE 心跳。
          // 不计入 reasoningSoFar（不回注提示词）
          yield {
            type: 'reasoning',
            delta: '\n\n[输出达到长度上限被截断，正在自动续写…]\n\n',
          };
          await new Promise((resolve) =>
            setTimeout(resolve, STREAM_RESUME_RETRY_DELAY_MS),
          );
          // 等待期间客户端断开 → 下一轮循环开头的 aborted 检查抛出
          continue;
        }
        return { finishReason: attemptFinish?.finishReason };
      } catch (err: any) {
        // 先冲刷已接收未下发的净增量：保证 contentSoFar 与已下发事件一致，
        // 否则重试后的去重基准缺失、缓冲内容丢失
        const flushed = takeDedup();
        if (flushed) {
          contentSoFar += flushed;
          yield { type: 'content', delta: flushed };
        }

        const isClientAbort = abortSignal?.aborted === true;
        const exhausted = attempt >= maxRetries;
        const isModelException = err instanceof ModelException;
        // 原生 AbortError（总超时/网络断，非 ModelException）视为可重试；
        // ModelException 按 retryable 判定；客户端断开/次数耗尽必不重试
        const retryable =
          !isClientAbort && !exhausted && (!isModelException || err.retryable);
        if (!retryable) throw err;

        // 刷新中断原因：本轮是异常断流（覆盖上一轮可能残留的 'length'——
        // length 续传后本轮又遇断流时，下一轮指令必须按断流语义构建）
        lastAttemptInterrupt = 'stream-cut';

        const errBrief = isModelException
          ? `${err.code}: ${err.message}`
          : `${err?.name || 'Error'}: ${err?.message || String(err)}`;
        this.logger.warn(
          `[streamResume] model=${request.modelId} 第${attempt + 1}/${maxRetries + 1}次尝试中断(${errBrief})，` +
            `已累计 reasoning=${reasoningSoFar.length}字符 content=${contentSoFar.length}字符，` +
            `${STREAM_RESUME_RETRY_DELAY_MS}ms 后断点续传`,
        );
        // 续传提示下发到思考行：对用户解释停顿，兼作重试间隙（延迟+新请求 prefill
        // 可达数十秒）的 SSE 心跳，防代理层空闲掐流。不计入 reasoningSoFar（不回注提示词）
        yield {
          type: 'reasoning',
          delta: '\n\n[上游流中断，正在自动断点续传…]\n\n',
        };
        await new Promise((resolve) =>
          setTimeout(resolve, STREAM_RESUME_RETRY_DELAY_MS),
        );
        // 等待期间客户端断开 → 下一轮循环开头的 aborted 检查抛出
      }
    }
  }

  /**
   * 获取变体的 baseUrl
   */
  protected getVariantBaseUrl(variantId?: string): string {
    if (!variantId) return this.config.baseUrl || '';

    const variant = this.config.variants?.find((v) => v.id === variantId);
    if (variant?.baseUrl) return variant.baseUrl;

    return this.config.baseUrl || '';
  }

  /**
   * 检查是否支持某能力
   */
  protected hasCapability(capability: string): boolean {
    return this.config.capabilities.includes(capability as any);
  }

  /**
   * 构建预览请求体（可选，子类可覆盖）
   */
  buildPreviewBody?(mode: string, params: Record<string, any>): any;

  /**
   * 获取 API Base URL（可选，子类可覆盖）
   */
  getApiBaseUrl?(variantId?: string): string;

  /**
   * 构建预览 Headers（可选，子类可覆盖）
   */
  buildPreviewHeaders?(): Record<string, string>;

  /**
   * 验证必需参数
   */
  protected validateRequired(
    params: Record<string, any>,
    requiredFields: string[],
  ): void {
    for (const field of requiredFields) {
      if (
        params[field] === undefined ||
        params[field] === null ||
        params[field] === ''
      ) {
        throw new ModelParameterException(`缺少必需参数: ${field}`, { field });
      }
    }
  }
}
