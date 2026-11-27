import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { BaseAdapter } from '@/shared/ai/domain/adapters/base.adapter';
import { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';
import { UnifiedModelResponse } from '@/shared/ai/domain/types/unified-response.type';
import { AdapterConfig } from '@/shared/ai/domain/types/model-adapter.type';
import {
  HealthStatus,
  ModelCapability,
} from '@/shared/ai/domain/types/task-status.enum';
import {
  ModelException,
  ModelTimeoutException,
} from '@/shared/ai/domain/exceptions/model.exception';
import { SelfHostedErrorParser } from './error-parser';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';

/** 服务基址环境变量名（可在 model.json config.baseUrlEnv 覆盖） */
const SELFHOSTED_DEFAULT_BASE_URL_ENV = 'SELFHOSTED_BASE_URL';
/** OpenAI 兼容端点路径（基址含 /v1，故此处只拼 /chat/completions） */
const SELFHOSTED_DEFAULT_API_PATH = '/chat/completions';

/**
 * 自建文本模型适配器（OpenAI 兼容协议）
 *
 * 用于接入自建的 OpenAI 兼容推理服务器（vLLM / TGI / llama.cpp server 等），
 * 当前接入两个模型变体（见 model.json）：
 *  - qwen3.8-27b-uncensored（混合推理，标 reasoning: true）
 *  - xverse-ent
 *
 * 设计约束（遵循 CLAUDE.md 厂商隔离铁律）：
 *  - 服务地址、端口、Token 全部由环境变量驱动，代码与 model.json 不硬编码内网地址/密钥：
 *      SELFHOSTED_BASE_URL  OpenAI 兼容基址，含 /v1（如 http://<host>:<port>/v1）
 *      SELFHOSTED_API_KEY   服务鉴权 Token（Bearer）
 *  - 请求/响应结构复用 OpenAI 兼容格式，流式沿用基类通用 streamProcess（SSE）。
 *
 * 思考处理（qwen3.8-27b-uncensored 混合推理）：
 *  - 该模型思考是「英文裸文本」混在 content 开头、无 reasoning_content 字段、无 <think> 标签
 *    （实测 vllm-0.27.1），且思考里会夹杂中文引用（用户输入），无法可靠地从 content 剥离；
 *  - 故通过 chat_template_kwargs.enable_thinking 默认**关闭**思考 → content 直出纯答案，
 *    保证短剧中文剧本不被英文思考污染；模型级深度思考能力由 model.json variant.reasoning
 *    标记（供前端深度思考开关与后端流式端点识别）。
 *  - 若未来该服务端支持 reasoning_content 字段或 <think> 标签，仅需调整 model.json 与
 *    本类的 splitEmbeddedThink，不动公共层。
 */
@Injectable()
export class SelfHostedAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'selfhosted',
    modelName: '自建文本模型',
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
    apiKeyEnv: 'SELFHOSTED_API_KEY',
    // 运行时由 env 覆盖；此处留空，未配置 env 时适配器禁用
    baseUrl: '',
  };

  /** 服务基址环境变量名（model.json config.baseUrlEnv 可覆盖） */
  private baseUrlEnv: string = SELFHOSTED_DEFAULT_BASE_URL_ENV;
  /** 端点路径（model.json config.apiPath 可覆盖） */
  private apiPath: string = SELFHOSTED_DEFAULT_API_PATH;
  /** 各变体最大输出 token 上限（model.json variant.maxOutputTokens） */
  private variantMaxOutputTokensMap = new Map<string, number>();
  /** 推理变体集合（model.json variant.reasoning）：非流式调用改走流式聚合防 300s 断流 */
  private reasoningModelSet = new Set<string>();
  /**
   * 支持思考控制的变体 → 默认是否开启思考（model.json variant.thinkingDefault）。
   * 仅存在于本表的变体才会注入 chat_template_kwargs（如 qwen3.8-27b-uncensored，默认关）；
   * 未声明的变体（如 XVERSE-Ent）不注入，避免向不认识该参数的后端发送。
   */
  private variantThinkingDefaultMap = new Map<string, boolean>();
  /** 厂商级默认输出上限（model.json config.maxOutputTokens，可选兜底） */
  private defaultMaxOutputTokens?: number;

  protected createErrorParser(): SelfHostedErrorParser {
    return new SelfHostedErrorParser();
  }

  protected async doInitialize(): Promise<void> {
    // 先读 model.json（确定 apiKeyEnv / baseUrlEnv / 变体），再取密钥与地址——
    // 顺序反了会按旧 env 名读取（model.json 改 env 名时静默读空）
    const configPath = this.resolveModelConfigPath();
    if (configPath) {
      const modelConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      this.config.variants =
        modelConfig.variants?.filter((v: any) => v.enabled !== false) || [];
      for (const variant of this.config.variants || []) {
        if (typeof (variant as any).maxOutputTokens === 'number') {
          this.variantMaxOutputTokensMap.set(
            variant.id,
            (variant as any).maxOutputTokens,
          );
        }
        // 思考默认开关：仅声明了 thinkingDefault 的变体才纳入（配置驱动，禁止按模型名推断）
        if (typeof (variant as any).thinkingDefault === 'boolean') {
          this.variantThinkingDefaultMap.set(
            variant.id,
            (variant as any).thinkingDefault,
          );
        }
        if ((variant as any).reasoning === true) {
          this.reasoningModelSet.add(variant.id);
        }
      }
      this.config.apiKeyEnv =
        modelConfig.config?.apiKeyEnv || this.config.apiKeyEnv;
      this.baseUrlEnv = modelConfig.config?.baseUrlEnv || this.baseUrlEnv;
      this.apiPath = modelConfig.config?.apiPath || this.apiPath;
      if (typeof modelConfig.config?.maxOutputTokens === 'number') {
        this.defaultMaxOutputTokens = modelConfig.config.maxOutputTokens;
      }
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl = firstVariant?.apiDocUrl || this.config.apiDocUrl;
      this.logger.log(
        `[SelfHostedAdapter] 配置文件加载成功: ${configPath}, 变体数: ${this.config.variants?.length || 0}`,
      );
    } else {
      this.logger.warn(
        '[SelfHostedAdapter] 未找到 model.json 配置文件，尝试路径: ' +
          this.modelConfigPaths().join(', '),
      );
    }

    // 服务基址只来自 env（不允许 model.json 写死内网地址），去尾部斜杠
    this.config.baseUrl = this.resolveBaseUrl();

    if (this.disableIfNoEnvApiKey()) {
      this.logger.warn(
        `[SelfHostedAdapter] API密钥未配置（env ${this.config.apiKeyEnv}），自建文本模型不可用`,
      );
    }
    if (!this.config.baseUrl) {
      this.logger.warn(
        `[SelfHostedAdapter] 服务地址未配置（env ${this.baseUrlEnv}），自建文本模型不可用`,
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
        'selfhosted',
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
        'selfhosted',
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
   * 解析服务基址：只取 env（含 /v1 的 OpenAI 兼容基址），去尾部斜杠。
   * env 未配置时返回空串 → doInitialize 中判定为不可用。
   */
  private resolveBaseUrl(): string {
    const envBase = (process.env[this.baseUrlEnv] || '').trim();
    return envBase.replace(/\/+$/, '');
  }

  async healthCheck(): Promise<HealthStatus> {
    if (!this.config.enabled || !this.hasApiKeyForHealthCheck() || !this.config.baseUrl) {
      return HealthStatus.UNHEALTHY;
    }
    return HealthStatus.HEALTHY;
  }

  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const modelId = request.modelId;

    try {
      const body = this.transformRequest(request);
      const baseUrl = this.resolveBaseUrl();

      // 推理变体的非流式调用改走「流式聚合」（2026-11-25 stable 实测）：
      // 非流式请求在模型思考期间零字节回传，Node 内置 fetch(undici) 默认
      // headersTimeout=300s 会直接掐成 "fetch failed"（两次都精确 300,99x ms），
      // 与调用方设置的 600s/1200s 超时无关。改流式后字节持续下发，绕开 300s。
      if (this.reasoningModelSet.has(body.model)) {
        return await this.processWithStreamAggregate(
          body,
          baseUrl,
          request,
          startTime,
          modelId,
        );
      }

      this.logger.log(
        `[SelfHostedAdapter] 请求开始 model=${body.model}, max_tokens=${(body as any).max_tokens ?? '未设'}, enable_thinking=${body.chat_template_kwargs?.enable_thinking ?? '未设'}, timeout=${request.options?.timeout || 180000}ms`,
      );

      const fetchStartTime = Date.now();
      const response = await this.fetchWithTimeout(
        `${baseUrl}${this.apiPath}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(body),
          timeout: request.options?.timeout || 180000,
        },
      );
      const fetchEndTime = Date.now();

      if (!response.ok) {
        await this.handleHttpError(response);
      }

      const rawData = await response.json();
      this.handleBusinessError(rawData);
      const parseEndTime = Date.now();

      const totalTime = Date.now() - startTime;
      this.logger.log(
        `[SelfHostedAdapter] 请求完成 model=${body.model}, total=${totalTime}ms, network=${fetchEndTime - fetchStartTime}ms, parse=${parseEndTime - fetchEndTime}ms, tokens=${rawData?.usage?.total_tokens || 'unknown'}`,
      );

      return this.transformResponse(rawData, {
        modelId,
        processingTime: totalTime,
      });
    } catch (error) {
      const err = error as Error;
      this.logger.error(
        `[SelfHostedAdapter] 请求失败 model=${modelId}, elapsed=${Date.now() - startTime}ms, error=${sanitizeErrorMessage(err.message)}`,
      );
      if (err.name === 'AbortError') {
        throw new ModelTimeoutException(
          modelId,
          request.options?.timeout || 180000,
        );
      }
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `自建文本模型调用失败: ${sanitizeErrorMessage(err.message)}`,
        'SELFHOSTED_ERROR',
        500,
        true,
      );
    }
  }

  /**
   * 非流式调用方（队列路径）的「流式聚合」实现：
   * 以 SSE 方式请求同一端点，聚合 reasoning/content/finish_reason/usage，
   * 组装成非流式响应结构复用 transformResponse —— 上游调用方完全无感。
   *
   * 存在的唯一理由（2026-11-25 stable 事故）：推理变体在思考阶段零字节回传，
   * Node 内置 fetch(undici) 默认 headersTimeout=300s，会把请求掐成 "fetch failed"
   * （实测两次分别为 300,992ms / 301,032ms，与调用方 600s 超时无关）。
   * SSE 持续下发 delta 即持续有数据，不再触发 300s。
   *
   * 注意：本方法在 transformRequest **之后**才加 stream:true——思考开关
   * resolveEnableThinking 在 transformRequest 阶段判定「非流式默认关思考」，
   * 因此队列路径不会静默思考；深度思考端点走基类 streamProcess（params.stream=true）不受影响。
   */
  private async processWithStreamAggregate(
    body: Record<string, any>,
    baseUrl: string,
    request: UnifiedModelRequest,
    startTime: number,
    modelId: string,
  ): Promise<UnifiedModelResponse> {
    const streamBody: Record<string, any> = {
      ...body,
      stream: true,
      // 末 chunk 携带 usage（OpenAI 兼容服务普遍支持；服务端忽略时 usage 保持 undefined）
      stream_options: { include_usage: true },
    };
    // 超时沿用调用方预算（队列片段生成 20min / 剧本 10min）：流式已解决 300s 静默掐断，
    // 这里不再额外放大总超时，避免单次调用无限占用
    const streamTimeout = request.options?.timeout || 180000;

    this.logger.log(
      `[SelfHostedAdapter] 请求开始(流式聚合) model=${streamBody.model}, max_tokens=${streamBody.max_tokens ?? '未设'}, enable_thinking=${streamBody.chat_template_kwargs?.enable_thinking ?? '未设'}, timeout=${streamTimeout}ms`,
    );

    const { response, done } = await this.fetchStream(
      `${baseUrl}${this.apiPath}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(streamBody),
        timeout: streamTimeout,
        abortSignal: request.options?.abortSignal,
      },
    );
    try {
      if (!response.ok) {
        await this.handleHttpError(response);
      }
      let content = '';
      let reasoningContent = '';
      let finishReason: string | undefined;
      let usage: any;
      let lastLogAt = Date.now();
      let charCount = 0;
      for await (const chunk of this.parseSseChunks(response)) {
        const choice = chunk?.choices?.[0];
        const delta = choice?.delta;
        const chunkFinish = choice?.finish_reason;
        if (typeof chunkFinish === 'string' && chunkFinish) {
          finishReason = chunkFinish;
        }
        if (delta?.reasoning_content) {
          reasoningContent += String(delta.reasoning_content);
        }
        if (delta?.content) {
          content += String(delta.content);
        }
        if (chunk?.usage) {
          usage = chunk.usage;
        }
        charCount = content.length + reasoningContent.length;
        if (Date.now() - lastLogAt >= 60_000) {
          lastLogAt = Date.now();
          this.logger.log(
            `[SelfHostedAdapter] 流式聚合进行中 model=${streamBody.model}, elapsed=${Math.round((Date.now() - startTime) / 1000)}s, reasoning=${reasoningContent.length}字符, content=${content.length}字符`,
          );
        }
      }

      const totalTime = Date.now() - startTime;
      this.logger.log(
        `[SelfHostedAdapter] 请求完成(流式聚合) model=${streamBody.model}, total=${totalTime}ms, chars=${charCount}, tokens=${usage?.total_tokens || 'unknown'}, finish_reason=${finishReason ?? '无'}, reasoning=${reasoningContent.length}字符, content=${content.length}字符`,
      );

      const rawData = {
        choices: [
          {
            message: {
              role: 'assistant',
              content,
              reasoning_content: reasoningContent,
            },
            finish_reason: finishReason,
          },
        ],
        usage,
      };
      return this.transformResponse(rawData, {
        modelId,
        processingTime: totalTime,
      });
    } finally {
      done();
    }
  }

  transformRequest(request: UnifiedModelRequest): any {
    const input = this.parseInput(request.input);
    const modelId = request.modelId;
    // 主 id（selfhosted）→ 取第一个启用变体；否则视为具体变体 id
    const actualModel =
      modelId === 'selfhosted'
        ? this.config.variants?.[0]?.id || ''
        : modelId;

    const messages: Array<{ role: string; content: string }> = [];
    if (request.systemPrompt) {
      messages.push({ role: 'system', content: request.systemPrompt });
    }
    if (input.messages) {
      for (const m of input.messages) {
        messages.push({ role: m.role, content: m.content });
      }
    } else if (input.text) {
      messages.push({ role: 'user', content: input.text });
    }

    const params = request.parameters || {};
    const processedParams: Record<string, any> = {};

    if (params.temperature !== undefined)
      processedParams.temperature = params.temperature;
    if (params.topP !== undefined) processedParams.top_p = params.topP;
    if (params.top_p !== undefined) processedParams.top_p = params.top_p;
    if (params.presence_penalty !== undefined)
      processedParams.presence_penalty = params.presence_penalty;
    if (params.frequency_penalty !== undefined)
      processedParams.frequency_penalty = params.frequency_penalty;

    // 输出预算：调用方传了才下发；超过变体上限则钳制（防请求被判超限失败）
    const maxTokens = params.maxTokens ?? params.max_tokens;
    if (maxTokens !== undefined) {
      const cap =
        this.variantMaxOutputTokensMap.get(actualModel) ??
        this.defaultMaxOutputTokens;
      let finalMax = maxTokens;
      if (cap !== undefined && finalMax > cap) {
        this.logger.warn(
          `[SelfHostedAdapter] max_tokens ${finalMax} exceeds limit ${cap} (model.json maxOutputTokens), capping`,
        );
        finalMax = cap;
      }
      processedParams.max_tokens = finalMax;
    }

    if (params.stream !== undefined) processedParams.stream = params.stream;

    // 思考开关：chat_template_kwargs.enable_thinking。
    // 仅对声明了 thinkingDefault 的变体注入，或调用方显式传了开关时注入；
    // 未声明的变体（如 XVERSE）不注入，避免发送其不识别的参数。
    const thinkingDefault = this.variantThinkingDefaultMap.get(actualModel);
    const callerCtkw = params.chat_template_kwargs as
      | Record<string, any>
      | undefined;
    const hasCallerThinking =
      params.enableThinking !== undefined ||
      params.thinking !== undefined ||
      (callerCtkw && callerCtkw.enable_thinking !== undefined);
    if (thinkingDefault !== undefined || hasCallerThinking) {
      const ctkw: Record<string, any> = { ...(callerCtkw || {}) };
      // 调用方直接给的 enable_thinking 最优先；否则按 enableThinking/thinking/变体默认解析
      if (ctkw.enable_thinking === undefined) {
        ctkw.enable_thinking = this.resolveEnableThinking(actualModel, params);
      }
      processedParams.chat_template_kwargs = ctkw;
    }

    return {
      model: actualModel,
      messages,
      ...processedParams,
    };
  }

  /**
   * 解析本次请求是否开启思考
   * 优先级：enableThinking > thinking（bool 或 {type}）> 流式时的变体 thinkingDefault
   *
   * 非流式（队列路径）默认**不思考**（2026-11-25）：
   * qwen3.8-27b-f16 的 thinkingDefault=true，若队列路径仍静默开思考，
   * 模型会思考 5-20 分钟且正文 0 字，既撞 Node fetch 300s headersTimeout，
   * 也白烧 GPU。用户要看思考必须走深度思考流式端点（params.stream=true）。
   */
  private resolveEnableThinking(
    actualModel: string,
    params: Record<string, any>,
  ): boolean {
    if (params.enableThinking !== undefined) return !!params.enableThinking;
    if (params.thinking !== undefined) {
      if (typeof params.thinking === 'boolean') return params.thinking;
      if (params.thinking && typeof params.thinking === 'object') {
        const type = (params.thinking as any).type;
        if (type === 'disabled') return false;
        if (type === 'enabled' || type === 'adaptive') return true;
      }
    }
    // 变体默认只在流式（深度思考端点）生效；队列路径默认关
    if (params.stream === true) {
      return this.variantThinkingDefaultMap.get(actualModel) ?? false;
    }
    return false;
  }

  transformResponse(
    rawResponse: any,
    metadata?: { modelId: string; processingTime: number },
  ): UnifiedModelResponse {
    const choice = rawResponse.choices?.[0];
    const message = choice?.message || {};
    const rawContent = message.content || '';
    const rawReasoning = message.reasoning_content || '';
    const usage = rawResponse.usage;

    // 剥离 content 内嵌的 <think>…</think> 思考（部分服务端/模型用标签包裹思考）。
    // qwen3.8-27b-uncensored 实测为英文裸文本（无标签），且已默认关思考 → 纯答案，
    // 走到这里 content 通常无标签，原样返回；保留此剥离以兼容未来可能的标签格式。
    const { content, reasoningContent } = this.splitEmbeddedThink(
      rawContent,
      rawReasoning,
    );

    // 部分推理模型会把思考放在 reasoning_content，耗尽预算时正文为空：打警告便于排查
    if (!content && reasoningContent) {
      this.logger.warn(
        `[SelfHostedAdapter] 正文为空（思考耗尽 max_tokens 或仍在思考中）model=${metadata?.modelId}, finish_reason=${choice?.finish_reason}, reasoning长度=${reasoningContent.length}`,
      );
    }

    const tokenInfo = usage
      ? {
          prompt: usage.prompt_tokens,
          completion: usage.completion_tokens,
          total: usage.total_tokens,
        }
      : undefined;

    const extra: Record<string, any> = {};
    if (reasoningContent) {
      extra.reasoningContent = reasoningContent;
    }
    if (usage?.reasoning_tokens !== undefined) {
      extra.reasoningTokens = usage.reasoning_tokens;
    }

    return this.buildSuccessResponse(
      {
        content,
        extra: Object.keys(extra).length > 0 ? extra : undefined,
      },
      {
        modelId: metadata?.modelId || this.config.modelId,
        processingTime: metadata?.processingTime || 0,
        tokens: tokenInfo,
        rawResponse,
      },
    );
  }

  /**
   * 剥离 content 内嵌的 <think>…</think> 思考，转成 reasoningContent，正文只留答案。
   * 兼容三种形态：
   *  1. 标准 <think>思考</think>答案
   *  2. 省略开标签的「思考</think>答案」（Qwen 风格）
   *  3. 只有开标签无闭合（思考被 max_tokens 截断）→ 整段视为思考，正文为空
   * content 无思考标签时原样返回（qwen 默认关思考 → 纯答案，XVERSE 零影响）。
   */
  private splitEmbeddedThink(
    content: string,
    reasoning: string,
  ): { content: string; reasoningContent: string } {
    const CLOSE = '</think>';
    if (!content) return { content, reasoningContent: reasoning };
    const idx = content.indexOf(CLOSE);
    if (idx >= 0) {
      const head = content.slice(0, idx).replace(/^\s*<think>/i, '');
      const tail = content.slice(idx + CLOSE.length).replace(/^\s+/, '');
      const mergedReasoning = [head.trim(), reasoning.trim()]
        .filter(Boolean)
        .join('\n');
      return { content: tail, reasoningContent: mergedReasoning };
    }
    // 有开标签但无闭合：思考被截断，正文为空
    if (/^\s*<think>/i.test(content)) {
      const mergedReasoning = [
        content.replace(/^\s*<think>/i, '').trim(),
        reasoning.trim(),
      ]
        .filter(Boolean)
        .join('\n');
      return { content: '', reasoningContent: mergedReasoning };
    }
    return { content, reasoningContent: reasoning };
  }
}
