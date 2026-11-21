import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import {
  BaseAdapter,
  UPSTREAM_SSE_IDLE_TIMEOUT_MS,
} from '@/shared/ai/domain/adapters/base.adapter';
import { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';
import { UnifiedModelResponse } from '@/shared/ai/domain/types/unified-response.type';
import {
  AdapterConfig,
  StreamProcessResult,
} from '@/shared/ai/domain/types/model-adapter.type';
import {
  HealthStatus,
  ModelCapability,
} from '@/shared/ai/domain/types/task-status.enum';
import {
  ModelException,
  ModelTimeoutException,
} from '@/shared/ai/domain/exceptions/model.exception';
import { OmlxErrorParser } from './error-parser';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';

/** 服务默认地址（可用 env OMLX_BASE_URL 覆盖，如局域网另一台 Mac） */
const OMLX_DEFAULT_BASE_URL = 'http://127.0.0.1:8000';
/** Anthropic Messages 兼容端点（oMLX 服务端本地已挂载 /v1/messages） */
const OMLX_DEFAULT_API_PATH = '/v1/messages';

/**
 * oMLX 本地推理服务适配器
 *
 * 协议：Anthropic Messages（POST {baseUrl}/v1/messages），与 Claude 官方请求/响应结构一致
 *  - 请求: { model, max_tokens(必填), system, messages, temperature, top_p, top_k, stream, chat_template_kwargs }
 *  - 响应: { content: [{type:'text',text} | {type:'thinking',thinking}], stop_reason, usage:{input_tokens,output_tokens} }
 *  - 流式: SSE 事件 message_start / content_block_delta(text_delta|thinking_delta) / message_delta / message_stop
 *
 * 思考开关：oMLX 由 chat_template_kwargs.enable_thinking 控制（实测 122B/27B 有效，Coder 模板不支持思考）。
 * 是否开启思考由 model.json variant.reasoning 驱动（配置驱动，禁止按模型名推断），
 * 调用方可用 parameters.enableThinking / parameters.thinking 显式覆盖。
 *
 * 环境变量：
 *  - OMLX_API_KEY   oMLX 管理面板的 API Key（必填，缺失则适配器禁用）
 *  - OMLX_BASE_URL  服务地址（可选，默认 http://127.0.0.1:8000）
 */
@Injectable()
export class OmlxAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'omlx',
    modelName: 'oMLX 本地推理',
    modelType: 'text',
    capabilities: [
      ModelCapability.TEXT_GENERATION,
      ModelCapability.TEXT_CHAT,
      ModelCapability.TEXT_SUMMARIZATION,
      ModelCapability.TEXT_TRANSLATION,
      ModelCapability.TEXT_ANALYSIS,
      ModelCapability.BATCH_PROCESSING,
    ],
    isAsync: false,
    enabled: true,
    apiKeyEnv: 'OMLX_API_KEY',
    baseUrl: OMLX_DEFAULT_BASE_URL,
  };

  private apiKey: string = '';
  /** Anthropic 端点路径（model.json config.apiPath 可覆盖） */
  private apiPath: string = OMLX_DEFAULT_API_PATH;
  /** 未显式传 max_tokens 时的默认输出预算 */
  private defaultMaxTokens: number = 8192;
  private variantBaseUrlMap = new Map<string, string>();
  /** 推理模型集合（配置驱动：model.json variant.reasoning=true） */
  private reasoningModelSet = new Set<string>();
  /** 各变体最大输出 token 上限（model.json variant.maxOutputTokens） */
  private variantMaxOutputTokensMap = new Map<string, number>();
  /** 各变体单次请求的最小时长预算（model.json variant.requestTimeoutMs） */
  private variantRequestTimeoutMap = new Map<string, number>();

  protected createErrorParser(): OmlxErrorParser {
    return new OmlxErrorParser();
  }

  protected async doInitialize(): Promise<void> {
    // 先读 model.json（确定 apiKeyEnv / 变体），再取 API Key——
    // 顺序反了会按旧 env 名读 key（model.json 改 env 名时静默读空）
    const configPath = this.resolveModelConfigPath();
    if (configPath) {
      const modelConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      this.config.variants =
        modelConfig.variants?.filter((v: any) => v.enabled !== false) || [];
      for (const variant of this.config.variants || []) {
        this.variantBaseUrlMap.set(
          variant.id,
          variant.baseUrl || this.config.baseUrl!,
        );
        // 推理模型由配置声明，禁止在代码中用模型名推断
        if ((variant as any).reasoning === true) {
          this.reasoningModelSet.add(variant.id);
        }
        if (typeof (variant as any).maxOutputTokens === 'number') {
          this.variantMaxOutputTokensMap.set(
            variant.id,
            (variant as any).maxOutputTokens,
          );
        }
        // 单次请求最小时长预算（慢速本地模型不被调用方短超时掐断）
        if (typeof (variant as any).requestTimeoutMs === 'number') {
          this.variantRequestTimeoutMap.set(
            variant.id,
            (variant as any).requestTimeoutMs,
          );
        }
      }
      this.config.apiKeyEnv =
        modelConfig.config?.apiKeyEnv || this.config.apiKeyEnv;
      this.config.baseUrl =
        modelConfig.config?.defaultBaseUrl || this.config.baseUrl;
      this.apiPath = modelConfig.config?.apiPath || this.apiPath;
      if (typeof modelConfig.config?.defaultMaxTokens === 'number') {
        this.defaultMaxTokens = modelConfig.config.defaultMaxTokens;
      }
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl = firstVariant?.apiDocUrl || this.config.apiDocUrl;
      this.logger.log(
        `[OmlxAdapter] 配置文件加载成功: ${configPath}, 变体数: ${this.config.variants?.length || 0}`,
      );
    } else {
      this.logger.warn(
        '[OmlxAdapter] 未找到 model.json 配置文件，尝试路径: ' +
          this.modelConfigPaths().join(', '),
      );
    }

    this.apiKey = this.getApiKey();

    if (!this.apiKey) {
      this.logger.warn(
        '[OmlxAdapter] API密钥未配置（env OMLX_API_KEY），本地 oMLX 不可用',
      );
      this.config.enabled = false;
    }
  }

  /**
   * model.json 候选路径：编译产物(__dirname)、dist/src、src 三处
   * （开发用 ts-node 时 __dirname 指向 src，生产 dist 优先）
   */
  private modelConfigPaths(): string[] {
    return [
      path.resolve(__dirname, 'model.json'),
      path.resolve(
        process.cwd(),
        'dist',
        'src',
        'apps',
        'portal',
        'creator',
        'shared',
        'providers',
        'omlx',
        'model.json',
      ),
      path.resolve(
        process.cwd(),
        'src',
        'apps',
        'portal',
        'creator',
        'shared',
        'providers',
        'omlx',
        'model.json',
      ),
    ];
  }

  private resolveModelConfigPath(): string {
    for (const p of this.modelConfigPaths()) {
      if (fs.existsSync(p)) return p;
    }
    return '';
  }

  /**
   * 解析服务基址：env 覆盖 > 变体 baseUrl > 默认地址
   * （env 优先级最高：允许把本机服务指向局域网另一台机器）
   */
  private resolveBaseUrl(modelId?: string): string {
    const envBase = (process.env.OMLX_BASE_URL || '').trim();
    if (envBase) return envBase.replace(/\/+$/, '');
    const variantBase = modelId ? this.variantBaseUrlMap.get(modelId) : undefined;
    return (variantBase || this.config.baseUrl || OMLX_DEFAULT_BASE_URL).replace(
      /\/+$/,
      '',
    );
  }

  /**
   * 解析本次请求的实际超时时长
   *
   * 本地推理模型速度与云端差一个量级（约 50 token/s，生成整集剧本需十分钟级），
   * 调用方的默认超时（10 分钟 / 40 分钟）会把它提前掐断。
   * 故按 model.json variant.requestTimeoutMs 取**下限**：实际超时 = max(调用方超时, 变体预算)。
   * （沿用 moonshot 适配器「流式至少 40 分钟」的同类做法，改动收敛在厂商层）
   */
  private resolveTimeout(modelId: string, callerTimeout?: number): number {
    const budget = this.variantRequestTimeoutMap.get(modelId);
    if (!budget) return callerTimeout ?? 300000;
    const effective = Math.max(callerTimeout ?? budget, budget);
    if (callerTimeout !== undefined && callerTimeout < budget) {
      this.logger.warn(
        `[OmlxAdapter] 调用方超时 ${callerTimeout}ms 低于本模型预算 ${budget}ms，已按预算放宽（本地推理较慢）`,
      );
    }
    return effective;
  }

  /**
   * Anthropic 兼容请求头：x-api-key 为主，Authorization 兜底（两种鉴权都兼容）
   */
  private buildHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'x-api-key': this.apiKey,
      Authorization: `Bearer ${this.apiKey}`,
      'anthropic-version': '2023-06-01',
    };
  }

  async healthCheck(): Promise<HealthStatus> {
    if (!this.config.enabled || !this.apiKey) return HealthStatus.UNHEALTHY;
    try {
      // oMLX 的 /health 不需要鉴权，用于确认本机服务是否在跑
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const resp = await fetch(`${this.resolveBaseUrl()}/health`, {
          method: 'GET',
          signal: controller.signal,
        });
        if (!resp.ok) return HealthStatus.UNHEALTHY;
        const data = await resp.json().catch(() => null);
        return data?.status === 'healthy'
          ? HealthStatus.HEALTHY
          : HealthStatus.DEGRADED;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return HealthStatus.UNHEALTHY;
    }
  }

  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const modelId = request.modelId;

    try {
      const body = this.transformRequest(request);
      const url = `${this.resolveBaseUrl(modelId)}${this.apiPath}`;
      const timeout = this.resolveTimeout(modelId, request.options?.timeout);

      this.logger.log(
        `[OmlxAdapter] 请求开始 model=${body.model}, max_tokens=${body.max_tokens}, thinking=${body.chat_template_kwargs?.enable_thinking}, timeout=${timeout}ms`,
      );

      const fetchStart = Date.now();
      const response = await this.fetchWithTimeout(url, {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify(body),
        timeout,
      });
      const fetchEnd = Date.now();

      if (!response.ok) {
        await this.handleHttpError(response);
      }

      const rawData = await response.json();
      this.handleBusinessError(rawData);
      const parseEnd = Date.now();

      const totalTime = Date.now() - startTime;
      this.logger.log(
        `[OmlxAdapter] 请求完成 model=${body.model}, total=${totalTime}ms, network=${fetchEnd - fetchStart}ms, parse=${parseEnd - fetchEnd}ms, tokens=${rawData?.usage?.output_tokens ?? 'unknown'}`,
      );

      return this.transformResponse(rawData, {
        modelId,
        processingTime: totalTime,
      });
    } catch (error) {
      const err = error as Error;
      this.logger.error(
        `[OmlxAdapter] 请求失败 model=${modelId}, elapsed=${Date.now() - startTime}ms, error=${sanitizeErrorMessage(err.message)}`,
      );
      if (err.name === 'AbortError') {
        throw new ModelTimeoutException(
          modelId,
          this.resolveTimeout(modelId, request.options?.timeout),
        );
      }
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `oMLX 调用失败: ${sanitizeErrorMessage(err.message)}`,
        'OMLX_ERROR',
        500,
        true,
      );
    }
  }

  /**
   * 是否开启深度思考
   * 优先级：调用方显式参数 > model.json variant.reasoning（配置驱动）
   */
  private resolveThinkingEnabled(
    actualModel: string,
    params: Record<string, any>,
  ): boolean {
    if (params.enableThinking !== undefined) {
      return !!params.enableThinking;
    }
    if (params.thinking !== undefined) {
      if (typeof params.thinking === 'boolean') return params.thinking;
      if (params.thinking && typeof params.thinking === 'object') {
        const type = (params.thinking as any).type;
        if (type === 'disabled') return false;
        if (type === 'enabled' || type === 'adaptive') return true;
      }
    }
    return this.reasoningModelSet.has(actualModel);
  }

  transformRequest(request: UnifiedModelRequest): any {
    const input = this.parseInput(request.input);
    const modelId = request.modelId;
    const actualModel =
      modelId === 'omlx'
        ? this.config.variants?.[0]?.id || ''
        : modelId;

    // Anthropic 协议：system 独立成字段，messages 只允许 user/assistant
    const systemParts: string[] = [];
    if (request.systemPrompt) systemParts.push(request.systemPrompt);

    const messages: Array<{ role: string; content: string }> = [];
    if (input.messages?.length) {
      for (const m of input.messages) {
        if (m.role === 'system') {
          if (m.content) systemParts.push(m.content);
          continue;
        }
        messages.push({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: m.content,
        });
      }
    } else if (input.text) {
      messages.push({ role: 'user', content: input.text });
    }

    const params = request.parameters || {};
    const body: Record<string, any> = {
      model: actualModel,
      messages,
    };

    // max_tokens：Anthropic 协议必填，且受变体上限约束
    let maxTokens = params.maxTokens ?? params.max_tokens ?? this.defaultMaxTokens;
    const cap = this.variantMaxOutputTokensMap.get(actualModel);
    if (cap !== undefined && maxTokens > cap) {
      this.logger.warn(
        `[OmlxAdapter] max_tokens ${maxTokens} exceeds limit ${cap} (model.json maxOutputTokens), capping`,
      );
      maxTokens = cap;
    }
    body.max_tokens = maxTokens;

    if (systemParts.length) body.system = systemParts.join('\n\n');

    if (params.temperature !== undefined) body.temperature = params.temperature;
    if (params.topP !== undefined) body.top_p = params.topP;
    if (params.top_p !== undefined) body.top_p = params.top_p;
    if (params.topK !== undefined) body.top_k = params.topK;
    if (params.top_k !== undefined) body.top_k = params.top_k;
    if (params.stopSequences !== undefined)
      body.stop_sequences = params.stopSequences;
    if (params.stop_sequences !== undefined)
      body.stop_sequences = params.stop_sequences;
    if (params.stream !== undefined) body.stream = params.stream;

    // 思考开关：oMLX 由 chat_template_kwargs.enable_thinking 控制
    // （实测 122B/27B 生效；Coder 模板不支持思考，该参数被忽略）
    body.chat_template_kwargs = {
      enable_thinking: this.resolveThinkingEnabled(actualModel, params),
    };

    return body;
  }

  transformResponse(
    rawResponse: any,
    metadata?: { modelId: string; processingTime: number },
  ): UnifiedModelResponse {
    const blocks: any[] = Array.isArray(rawResponse?.content)
      ? rawResponse.content
      : [];
    let content = '';
    let reasoningContent = '';
    for (const block of blocks) {
      if (block?.type === 'thinking') {
        if (typeof block.thinking === 'string') {
          reasoningContent += block.thinking;
        }
        continue;
      }
      if (typeof block?.text === 'string') content += block.text;
    }

    const usage = rawResponse?.usage || {};
    const stopReason = rawResponse?.stop_reason;

    // 思考吃满输出预算 → 正文为空（上游 HTTP 200 无法感知，靠特征判断）
    if (!content && reasoningContent) {
      this.logger.warn(
        `[OmlxAdapter] 正文为空（思考耗尽 max_tokens？）model=${metadata?.modelId}, stop_reason=${stopReason}, 思考长度=${reasoningContent.length}`,
      );
    }
    if (stopReason === 'max_tokens') {
      this.logger.warn(
        `[OmlxAdapter] 输出被 max_tokens 截断 model=${metadata?.modelId}, 输出长度=${content.length}`,
      );
    }

    const extra: Record<string, any> = {};
    if (reasoningContent) extra.reasoningContent = reasoningContent;
    if (usage.cache_read_input_tokens !== undefined) {
      extra.promptCacheHitTokens = usage.cache_read_input_tokens;
    }
    if (usage.cache_creation_input_tokens !== undefined) {
      extra.promptCacheCreateTokens = usage.cache_creation_input_tokens;
    }

    const tokenInfo =
      usage.input_tokens !== undefined || usage.output_tokens !== undefined
        ? {
            prompt: usage.input_tokens,
            completion: usage.output_tokens,
            total: (usage.input_tokens || 0) + (usage.output_tokens || 0),
          }
        : undefined;

    return this.buildSuccessResponse(
      {
        content,
        extra: Object.keys(extra).length > 0 ? extra : undefined,
      },
      {
        modelId: metadata?.modelId || this.config.modelId,
        processingTime: metadata?.processingTime || 0,
        tokens: tokenInfo,
        rawResponse: rawResponse,
      },
    );
  }

  /**
   * 流式生成（Anthropic Messages SSE）
   *
   * 与基类 OpenAI 兼容实现的差异：Anthropic 协议没有 [DONE]，
   * 以 message_stop 事件收尾；正文/思考增量分别在
   * content_block_delta 的 text_delta / thinking_delta 里。
   * 两道防线沿用基线语义：空闲掐流 + 结束标记校验（截断输出不得当成功）。
   *
   * stop_reason 归一化：Anthropic 的 max_tokens → 基类续传层认的 length。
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
    const url = `${this.resolveBaseUrl(request.modelId)}${this.apiPath}`;
    const timeout = this.resolveTimeout(request.modelId, request.options?.timeout);

    this.logger.log(
      `[OmlxAdapter] 流式开始 model=${body.model}, max_tokens=${body.max_tokens}, thinking=${body.chat_template_kwargs?.enable_thinking}, timeout=${timeout}ms`,
    );

    const { response, done } = await this.fetchStream(url, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify(body),
      timeout,
      abortSignal: request.options?.abortSignal,
    });
    if (!response.ok) {
      done();
      await this.handleHttpError(response);
    }

    const startedAt = Date.now();
    let lastLogAt = Date.now();
    let reasoningChars = 0;
    let contentChars = 0;
    let stopReason: string | undefined;
    let sawStop = false;

    // 空闲掐流：单次 read 超过阈值无任何数据 → 判定上游停滞，快速失败
    const idleRejectRef: { fn: (() => void) | null } = { fn: null };
    const idlePromise = new Promise<never>((_, reject) => {
      idleRejectRef.fn = () =>
        reject(
          new ModelException(
            `上游模型流停滞超过${UPSTREAM_SSE_IDLE_TIMEOUT_MS / 1000}秒（本地 oMLX 卡住或模型加载中），请重试`,
            'UPSTREAM_STREAM_STALL',
            504,
            true,
          ),
        );
    });
    idlePromise.catch(() => {});

    try {
      const reader = response.body?.getReader();
      if (!reader) {
        throw new ModelException(
          '本地 oMLX 未返回可读响应流',
          'OMLX_EMPTY_STREAM',
          502,
          true,
        );
      }
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (true) {
        const idleTimer = setTimeout(() => idleRejectRef.fn?.(), UPSTREAM_SSE_IDLE_TIMEOUT_MS);
        let readResult: ReadableStreamReadResult<Uint8Array>;
        try {
          readResult = await Promise.race([reader.read(), idlePromise]);
        } finally {
          clearTimeout(idleTimer);
        }
        const { done: streamDone, value } = readResult!;
        if (streamDone) break;

        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() || '';

        for (const frame of frames) {
          for (const line of frame.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const payload = trimmed.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            let event: any;
            try {
              event = JSON.parse(payload);
            } catch {
              continue;
            }
            const type = event?.type;
            if (type === 'content_block_delta') {
              const delta = event.delta || {};
              if (delta.type === 'thinking_delta' && delta.thinking) {
                reasoningChars += String(delta.thinking).length;
                yield { type: 'reasoning', delta: String(delta.thinking) };
              } else if (delta.type === 'text_delta' && delta.text) {
                contentChars += String(delta.text).length;
                yield { type: 'content', delta: String(delta.text) };
              }
            } else if (type === 'message_delta') {
              stopReason = event?.delta?.stop_reason || stopReason;
            } else if (type === 'message_stop') {
              sawStop = true;
            } else if (type === 'error') {
              throw new ModelException(
                event?.error?.message || '本地 oMLX 流式返回错误',
                'OMLX_STREAM_ERROR',
                502,
                true,
              );
            }
            // message_start / content_block_start / content_block_stop / ping → 忽略
          }
        }

        if (Date.now() - lastLogAt >= 60_000) {
          lastLogAt = Date.now();
          this.logger.log(
            `[OmlxAdapter] 流式进行中 model=${request.modelId} elapsed=${Math.round((Date.now() - startedAt) / 1000)}s reasoning=${reasoningChars}字符 content=${contentChars}字符`,
          );
        }
      }

      if (!sawStop) {
        throw new ModelException(
          '上游连接中断（未收到流结束标记，输出已被截断），请重试',
          'UPSTREAM_STREAM_CUTOFF',
          502,
          true,
        );
      }

      this.logger.log(
        `[OmlxAdapter] 流式结束 model=${request.modelId} elapsed=${Math.round((Date.now() - startedAt) / 1000)}s reasoning=${reasoningChars}字符 content=${contentChars}字符 stop_reason=${stopReason ?? '无'}`,
      );

      // Anthropic stop_reason → 基类续传层口径（max_tokens 即 length 截断）
      const finishReason = stopReason === 'max_tokens' ? 'length' : stopReason;
      return { finishReason };
    } finally {
      done();
    }
  }
}
