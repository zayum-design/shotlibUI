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
import { MiniMaxErrorParser } from './error-parser';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';

/**
 * MiniMax 文本模型适配器
 * API 文档: https://platform.minimaxi.com/docs/llms.txt
 * 支持模型: MiniMax-M2.7, MiniMax-M2.7-highspeed
 * 协议: OpenAI 兼容 (/v1/chat/completions)
 */
@Injectable()
export class MiniMaxAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'minimax',
    modelName: 'MiniMax',
    modelType: 'text',
    capabilities: [
      ModelCapability.TEXT_GENERATION,
      ModelCapability.TEXT_CHAT,
      ModelCapability.TEXT_SUMMARIZATION,
      ModelCapability.TEXT_TRANSLATION,
      ModelCapability.TEXT_ANALYSIS,
    ],
    isAsync: false,
    enabled: true,
    apiKeyEnv: 'MINIMAX_API_KEY',
    baseUrl: 'https://api.minimaxi.com/v1',
  };

  private apiKey: string = '';
  private variantBaseUrlMap = new Map<string, string>();
  /** 推理模型集合（配置驱动：model.json variant.reasoning=true，如 MiniMax-M2.7） */
  private reasoningModelSet = new Set<string>();
  /** 各变体最大输出 token 上限（model.json variant.maxOutputTokens） */
  private variantMaxOutputTokensMap = new Map<string, number>();
  /** 各变体默认思考深度（model.json variant.reasoningEffort，业务未显式指定时生效） */
  private variantReasoningEffortMap = new Map<string, string>();
  /** 推理模型追加的输出预算（model.json config.reasoningTokenBuffer） */
  private reasoningTokenBuffer = 0;

  protected createErrorParser(): MiniMaxErrorParser {
    return new MiniMaxErrorParser();
  }

  protected async doInitialize(): Promise<void> {
    this.apiKey = this.getApiKey();

    const configPath = path.resolve(__dirname, 'model.json');
    if (fs.existsSync(configPath)) {
      const modelConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      this.config.variants =
        modelConfig.variants?.filter(
          (v: any) => v.enabled !== false && v.type === 'text',
        ) || [];
      for (const variant of this.config.variants || []) {
        this.variantBaseUrlMap.set(
          variant.id,
          variant.baseUrl || this.config.baseUrl!,
        );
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
        // 变体默认思考深度（如 MiniMax-M3 默认 low：未约束的推理链会耗尽
        // 输出预算导致正文为空/JSON 截断，见 model.json variant.reasoningEffort）
        if (typeof (variant as any).reasoningEffort === 'string') {
          this.variantReasoningEffortMap.set(
            variant.id,
            (variant as any).reasoningEffort,
          );
        }
      }
      this.reasoningTokenBuffer = modelConfig.config?.reasoningTokenBuffer ?? 0;
      this.config.apiKeyEnv =
        modelConfig.config?.apiKeyEnv || this.config.apiKeyEnv;
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl = firstVariant?.apiDocUrl || this.config.apiDocUrl;
    }

    if (!this.apiKey) {
      this.logger.warn('[MiniMaxAdapter] API密钥未配置');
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
        'https://api.minimaxi.com/v1';

      this.logger.log(
        `[MiniMaxAdapter] 请求开始 model=${body.model}, max_tokens=${body.max_tokens}, timeout=${request.options?.timeout || 180000}ms`,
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
        `[MiniMaxAdapter] 请求完成 model=${body.model}, total=${totalTime}ms, network=${networkTime}ms, parse=${parseTime}ms, tokens=${rawData.usage?.total_tokens || 'unknown'}`,
      );

      return this.transformResponse(rawData, {
        modelId,
        processingTime: totalTime,
      });
    } catch (error) {
      const err = error as Error;
      this.logger.error(
        `[MiniMaxAdapter] 请求失败 model=${modelId}, elapsed=${Date.now() - startTime}ms, error=${sanitizeErrorMessage(err.message)}`,
      );
      if (err.name === 'AbortError') {
        throw new ModelTimeoutException(
          modelId,
          request.options?.timeout || 180000,
        );
      }
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `MiniMax调用失败: ${sanitizeErrorMessage(err.message)}`,
        'MINIMAX_ERROR',
        500,
        true,
      );
    }
  }

  transformRequest(request: UnifiedModelRequest): any {
    const input = this.parseInput(request.input);
    const modelId = request.modelId;
    const actualModel =
      modelId === 'minimax'
        ? this.config.variants?.[0]?.id || 'MiniMax-M3'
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

    let maxTokens = params.maxTokens ?? params.max_tokens;
    if (maxTokens !== undefined) {
      // 推理模型的 reasoning_content 计入 max_tokens 输出预算：
      // 额外追加推理预算，避免推理链耗尽预算导致正文为空。
      // 推理预算（config.reasoningTokenBuffer）与输出上限（variant.maxOutputTokens）
      // 均由 model.json 配置驱动，不在代码中硬编码
      if (this.reasoningModelSet.has(actualModel)) {
        maxTokens = maxTokens + this.reasoningTokenBuffer;
      }
      const maxOutputTokens = this.variantMaxOutputTokensMap.get(actualModel);
      if (maxOutputTokens !== undefined && maxTokens > maxOutputTokens) {
        this.logger.warn(
          `[MiniMaxAdapter] max_tokens ${maxTokens} exceeds limit ${maxOutputTokens} (model.json maxOutputTokens), capping`,
        );
        maxTokens = maxOutputTokens;
      }
      processedParams.max_tokens = maxTokens;
    }

    if (params.stream !== undefined) processedParams.stream = params.stream;
    // MiniMax M 系列思考深度调节（OpenAI 兼容协议为 reasoning_effort，
    // 档位 low/medium/high/xhigh/max，省略时上游默认 max）；仅推理模型透传。
    // 优先级：业务显式传参 > model.json 变体默认（variant.reasoningEffort）
    if (this.reasoningModelSet.has(actualModel)) {
      const effort =
        params.reasoning_effort ??
        params.reasoningEffort ??
        this.variantReasoningEffortMap.get(actualModel);
      if (effort !== undefined) processedParams.reasoning_effort = effort;
    }
    if (params.responseFormat !== undefined)
      processedParams.response_format = params.responseFormat;
    if (params.response_format !== undefined)
      processedParams.response_format = params.response_format;

    return {
      model: actualModel,
      messages,
      ...processedParams,
    };
  }

  transformResponse(
    rawResponse: any,
    metadata?: { modelId: string; processingTime: number },
  ): UnifiedModelResponse {
    const choice = rawResponse.choices?.[0];
    const message = choice?.message || {};
    // MiniMax M3 等模型把思考内嵌在 content(<think>…</think> 包裹,直连实测),
    // 非流式路径在此剥离:已闭合的完整块删除;未闭合(输出被截断)时从 <think> 起全删
    let content: string = (message.content || '')
      .replace(/<think>[\s\S]*?<\/think>/g, '')
      .replace(/<think>[\s\S]*$/g, '')
      .trimStart();
    const reasoningContent = message.reasoning_content || '';
    const usage = rawResponse.usage;

    // 推理链耗尽输出预算时正文为空：打警告日志便于生产排查
    if (!content && (reasoningContent || message.content)) {
      this.logger.warn(
        `[MiniMaxAdapter] 正文为空（推理链耗尽 max_tokens 或 think 块剥离后无剩余？）model=${metadata?.modelId}, finish_reason=${choice?.finish_reason}, reasoning长度=${reasoningContent.length}`,
      );
    }

    const tokenInfo: any = usage
      ? {
          prompt: usage.prompt_tokens,
          completion: usage.completion_tokens,
          total: usage.total_tokens,
        }
      : undefined;

    return this.buildSuccessResponse(
      {
        content,
      },
      {
        modelId: metadata?.modelId || this.config.modelId,
        processingTime: metadata?.processingTime || 0,
        tokens: tokenInfo,
        rawResponse: rawResponse,
      },
    );
  }
}
