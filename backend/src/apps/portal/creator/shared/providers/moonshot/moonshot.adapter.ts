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
import { MoonshotErrorParser } from './error-parser';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';

/**
 * Moonshot 文本模型适配器
 */
@Injectable()
export class MoonshotAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'moonshot',
    modelName: 'Moonshot',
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
    apiKeyEnv: 'MOONSHOT_API_KEY',
    baseUrl: 'https://api.moonshot.cn/v1',
  };

  private apiKey: string = '';
  private variantBaseUrlMap = new Map<string, string>();
  // 变体级强制参数（来自 model.json variant.parameters，如 kimi 仅允许 temperature=1）
  private variantParametersMap = new Map<string, Record<string, any>>();
  /** 推理模型集合（配置驱动：model.json variant.reasoning=true，如 kimi-k3） */
  private reasoningModelSet = new Set<string>();
  /** 各变体最大输出 token 上限（model.json variant.maxOutputTokens） */
  private variantMaxOutputTokensMap = new Map<string, number>();
  /** 各变体输出预算字段名（model.json variant.outputTokenParam，如 kimi-k3 用官方 max_completion_tokens） */
  private variantOutputTokenParamMap = new Map<string, string>();
  /** 推理模型追加的输出预算（model.json config.reasoningTokenBuffer） */
  private reasoningTokenBuffer = 0;
  /** 非流式路径注入的推理强度（model.json config.nonStreamReasoningEffort，如 high）：
   *  普通队列模式未开深度思考开关，默认 max 的穷尽式思考是纯时长成本
   *  （实测思考 4 万 token≈7 分钟）；流式深度思考路径不注入，保持默认 max */
  private nonStreamReasoningEffort = '';

  protected createErrorParser(): MoonshotErrorParser {
    return new MoonshotErrorParser();
  }

  protected async doInitialize(): Promise<void> {
    this.apiKey = this.getApiKey();

    const configPath = path.resolve(__dirname, 'model.json');
    if (fs.existsSync(configPath)) {
      const modelConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      this.config.variants =
        modelConfig.variants?.filter((v: any) => v.enabled !== false) || [];
      for (const variant of this.config.variants || []) {
        this.variantBaseUrlMap.set(
          variant.id,
          variant.baseUrl || this.config.baseUrl!,
        );
        const variantParams = (variant as any).parameters;
        if (variantParams) {
          this.variantParametersMap.set(variant.id, variantParams);
        }
        // 推理模型由配置声明，禁止在代码中用 includes() 推断
        if ((variant as any).reasoning === true) {
          this.reasoningModelSet.add(variant.id);
        }
        if (typeof (variant as any).maxOutputTokens === 'number') {
          this.variantMaxOutputTokensMap.set(
            variant.id,
            (variant as any).maxOutputTokens,
          );
        }
        if (typeof (variant as any).outputTokenParam === 'string') {
          this.variantOutputTokenParamMap.set(
            variant.id,
            (variant as any).outputTokenParam,
          );
        }
      }
      this.reasoningTokenBuffer = modelConfig.config?.reasoningTokenBuffer ?? 0;
      this.nonStreamReasoningEffort =
        modelConfig.config?.nonStreamReasoningEffort || '';
      this.config.apiKeyEnv =
        modelConfig.config?.apiKeyEnv || this.config.apiKeyEnv;
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl = firstVariant?.apiDocUrl || this.config.apiDocUrl;
    }

    if (!this.apiKey) {
      this.logger.warn('[MoonshotAdapter] API密钥未配置');
      this.config.enabled = false;
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    if (!this.config.enabled || !this.apiKey) return HealthStatus.UNHEALTHY;
    return HealthStatus.HEALTHY;
  }

  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const modelId = request.modelId;

    try {
      const body = this.transformRequest(request);
      const baseUrl =
        this.variantBaseUrlMap.get(modelId) ||
        this.config.baseUrl ||
        'https://api.moonshot.cn/v1';

      // 推理模型(kimi-k3)非流式改流式聚合：大预算生成(思考+正文合计可达 8 万 token,
      // 实测 >300s)远超中间层 ~300s 无数据静默掐断窗口,纯非流式必死(2026-10-25
      // stable 实测 7/7 次 301s fetch failed)。SSE 持续下发 reasoning/content delta
      // 保活,聚合结果按非流式结构组装,上游调用方无感。非推理模型(k2.6 等)零变化。
      if (this.reasoningModelSet.has(modelId)) {
        return await this.processWithStreamAggregate(
          body,
          baseUrl,
          request,
          startTime,
          modelId,
        );
      }

      this.logger.log(
        `[MoonshotAdapter] 请求开始 model=${body.model}, 输出预算=${(body as any).max_completion_tokens ?? (body as any).max_tokens}, timeout=${request.options?.timeout || 180000}ms`,
      );

      const fetchStartTime = Date.now();
      const response = await this.fetchWithTimeout(
        `${baseUrl}/chat/completions`,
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
      const parseEndTime = Date.now();

      const totalTime = Date.now() - startTime;
      const networkTime = fetchEndTime - fetchStartTime;
      const parseTime = parseEndTime - fetchEndTime;

      this.logger.log(
        `[MoonshotAdapter] 请求完成 model=${body.model}, total=${totalTime}ms, network=${networkTime}ms, parse=${parseTime}ms, tokens=${rawData.usage?.total_tokens || 'unknown'}`,
      );

      return this.transformResponse(rawData, {
        modelId,
        processingTime: totalTime,
      });
    } catch (error) {
      const err = error as Error;
      this.logger.error(
        `[MoonshotAdapter] 请求失败 model=${modelId}, elapsed=${Date.now() - startTime}ms, error=${sanitizeErrorMessage(err.message)}`,
      );
      if (err.name === 'AbortError') {
        throw new ModelTimeoutException(
          modelId,
          request.options?.timeout || 180000,
        );
      }
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `Moonshot调用失败: ${sanitizeErrorMessage(err.message)}`,
        'MOONSHOT_ERROR',
        500,
        true,
      );
    }
  }

  /**
   * 非流式请求的流式聚合执行（仅推理模型）：
   * SSE 持续传输规避中间层 ~300s 无数据静默掐断，聚合 delta 后组装为
   * 非流式响应结构走 transformResponse（含推理链耗尽预算告警），上游无感。
   */
  private async processWithStreamAggregate(
    body: Record<string, any>,
    baseUrl: string,
    request: UnifiedModelRequest,
    startTime: number,
    modelId: string,
  ): Promise<UnifiedModelResponse> {
    // stream_options.include_usage：末 chunk 携带 usage（实测 2026-10-25
    // api.moonshot.cn 支持，含 completion_tokens_details.reasoning_tokens），
    // 计费/usage 记录不缺失
    const streamBody: Record<string, any> = {
      ...body,
      stream: true,
      stream_options: { include_usage: true },
    };

    this.logger.log(
      `[MoonshotAdapter] 请求开始(流式聚合) model=${streamBody.model}, 输出预算=${streamBody.max_completion_tokens ?? streamBody.max_tokens}, timeout=${request.options?.timeout || 180000}ms`,
    );

    // 总时长上限放宽至 40min（与流式端点同款）：非流式调用方传的 600s 是按「一次性
    // 返回」设的总时长，流式下大预算满额生成（8 万 token @~100tok/s≈800s）会超；
    // 真停滞由 parseSseChunks 的空闲掐流兜底，总上限只防无限挂死
    const streamTimeout = Math.max(request.options?.timeout || 180000, 2400000);
    const { response, done } = await this.fetchStream(
      `${baseUrl}/chat/completions`,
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
      // 聚合进度日志：与 streamProcess 同节奏（60s 一条），区分「合法慢生成」与「真停滞」
      let lastLogAt = Date.now();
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
        // 末 chunk（stream_options.include_usage）choices 为空数组、usage 在顶层
        if (chunk?.usage) {
          usage = chunk.usage;
        }
        if (Date.now() - lastLogAt >= 60_000) {
          lastLogAt = Date.now();
          this.logger.log(
            `[MoonshotAdapter] 流式聚合进行中 model=${streamBody.model}, elapsed=${Math.round((Date.now() - startTime) / 1000)}s, reasoning=${reasoningContent.length}字符, content=${content.length}字符`,
          );
        }
      }

      const totalTime = Date.now() - startTime;
      this.logger.log(
        `[MoonshotAdapter] 请求完成(流式聚合) model=${streamBody.model}, total=${totalTime}ms, tokens=${usage?.total_tokens || 'unknown'}, finish_reason=${finishReason ?? '无'}, reasoning=${reasoningContent.length}字符, content=${content.length}字符`,
      );

      // 组装为非流式结构复用 transformResponse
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
    const actualModel =
      request.modelId === 'moonshot'
        ? this.config.variants?.[0]?.id || 'kimi-k3'
        : request.modelId;

    const messages: Array<{ role: string; content: string }> = [];
    if (request.systemPrompt) {
      messages.push({ role: 'system', content: request.systemPrompt });
    }
    if (input.messages) {
      messages.push(
        ...input.messages.map((m) => ({ role: m.role, content: m.content })),
      );
    } else if (input.text) {
      messages.push({ role: 'user', content: input.text });
    }

    const params = request.parameters || {};

    // 推理模型的 reasoning_content 计入输出预算：
    // 调用方传的 maxTokens 是期望的正文长度，推理链额外占用预算，
    // 不足时正文被截断甚至 content 为空（生产事故：kimi-k3 三次 content=0）。
    // 推理预算（config.reasoningTokenBuffer）与输出上限（variant.maxOutputTokens）
    // 均由 model.json 配置驱动，不在代码中硬编码
    let maxTokens = params.maxTokens ?? params.max_tokens ?? 2000;
    if (this.reasoningModelSet.has(actualModel)) {
      maxTokens = maxTokens + this.reasoningTokenBuffer;
    }
    const maxOutputTokens = this.variantMaxOutputTokensMap.get(actualModel);
    if (maxOutputTokens !== undefined && maxTokens > maxOutputTokens) {
      this.logger.warn(
        `[MoonshotAdapter] 输出预算 ${maxTokens} exceeds limit ${maxOutputTokens} (model.json maxOutputTokens), capping`,
      );
      maxTokens = maxOutputTokens;
    }

    // 输出预算字段名由 variant 声明（model.json outputTokenParam）：
    // kimi-k3 官方口径为 max_completion_tokens（reasoning+content 合计，默认 131072/最大 1048576），
    // 实测 2026-10-25：截断按合计判定；老模型未声明时维持 max_tokens，零行为变化
    const outputTokenParam =
      this.variantOutputTokenParamMap.get(actualModel) || 'max_tokens';
    // 剔除调用方原始预算字段（驼峰 maxTokens / max_tokens），统一由计算值下发，避免 body 双发预算字段
    const restParams = { ...params };
    delete (restParams as any).maxTokens;
    delete (restParams as any).max_tokens;

    // 变体级强制参数必须放在 ...restParams 之后，确保覆盖调用方传入的同名参数
    const variantParams = this.variantParametersMap.get(actualModel) || {};
    // 非流式路径注入推理强度（流式 params.stream=true 不注入，保持默认 max——
    // 深度思考端点是用户主动要看思考的场景）；非流式聚合路径的 stream:true 在
    // processWithStreamAggregate 中后加，此时尚未标记，正常注入
    const injectedReasoningEffort =
      !params.stream &&
      this.nonStreamReasoningEffort &&
      this.reasoningModelSet.has(actualModel)
        ? this.nonStreamReasoningEffort
        : undefined;
    return {
      model: actualModel,
      messages,
      temperature: params.temperature ?? 0.7,
      ...restParams,
      // 输出预算放在 ...restParams 之后：推理预算计算结果覆盖调用方原始值
      [outputTokenParam]: maxTokens,
      ...(injectedReasoningEffort
        ? { reasoning_effort: injectedReasoningEffort }
        : {}),
      ...variantParams,
    };
  }

  transformResponse(
    rawResponse: any,
    metadata?: { modelId: string; processingTime: number },
  ): UnifiedModelResponse {
    const choice = rawResponse.choices?.[0];
    const message = choice?.message || {};
    const content = message.content || '';
    const reasoningContent = message.reasoning_content || '';
    const usage = rawResponse.usage;

    // 推理链耗尽输出预算时正文为空：打警告日志便于生产排查
    if (!content && reasoningContent) {
      this.logger.warn(
        `[MoonshotAdapter] 正文为空（推理链耗尽 max_tokens？）model=${metadata?.modelId}, finish_reason=${choice?.finish_reason}, reasoning长度=${reasoningContent.length}`,
      );
    }

    return this.buildSuccessResponse(
      { content },
      {
        modelId: metadata?.modelId || this.config.modelId,
        processingTime: metadata?.processingTime || 0,
        tokens: usage
          ? {
              prompt: usage.prompt_tokens,
              completion: usage.completion_tokens,
              total: usage.total_tokens,
            }
          : undefined,
        rawResponse,
      },
    );
  }
}
