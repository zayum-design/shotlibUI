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
  /** 推理模型追加的输出预算（model.json config.reasoningTokenBuffer） */
  private reasoningTokenBuffer = 0;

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
      }
      this.reasoningTokenBuffer = modelConfig.config?.reasoningTokenBuffer ?? 0;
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

      this.logger.log(
        `[MoonshotAdapter] 请求开始 model=${body.model}, max_tokens=${body.max_tokens}, timeout=${request.options?.timeout || 180000}ms`,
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

    // 推理模型的 reasoning_content 计入 max_tokens 输出预算：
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
        `[MoonshotAdapter] max_tokens ${maxTokens} exceeds limit ${maxOutputTokens} (model.json maxOutputTokens), capping`,
      );
      maxTokens = maxOutputTokens;
    }

    // 变体级强制参数必须放在 ...params 之后，确保覆盖调用方传入的同名参数
    const variantParams = this.variantParametersMap.get(actualModel) || {};
    return {
      model: actualModel,
      messages,
      temperature: params.temperature ?? 0.7,
      ...params,
      // max_tokens 放在 ...params 之后：推理预算计算结果覆盖调用方原始 max_tokens
      max_tokens: maxTokens,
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
