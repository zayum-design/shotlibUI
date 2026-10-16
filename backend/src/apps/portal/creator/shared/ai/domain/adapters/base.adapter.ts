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
      } catch {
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
   * 产出的 chunk 形如 { choices: [{ delta: { content?, reasoning_content? } }], usage? }
   */
  protected async *parseSseChunks(
    response: Response,
  ): AsyncGenerator<any, void, undefined> {
    const reader = response.body?.getReader();
    if (!reader) return;
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() || '';
      for (const frame of frames) {
        for (const line of frame.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            yield JSON.parse(payload);
          } catch {
            // 非 JSON 行忽略（注释行/心跳）
          }
        }
      }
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
   * 获取 API Key
   */
  protected getApiKey(): string {
    if (!this.config.apiKeyEnv) return '';
    return process.env[this.config.apiKeyEnv] || '';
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
   */
  async *streamProcess(
    request: UnifiedModelRequest,
  ): AsyncGenerator<
    { type: 'reasoning' | 'content'; delta: string },
    void,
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
    try {
      for await (const chunk of this.parseSseChunks(response)) {
        const delta = chunk?.choices?.[0]?.delta;
        if (delta?.reasoning_content) {
          yield { type: 'reasoning', delta: String(delta.reasoning_content) };
        }
        if (delta?.content) {
          yield { type: 'content', delta: String(delta.content) };
        }
      }
    } finally {
      done();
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
