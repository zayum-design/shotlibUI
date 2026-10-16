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
import { VolcEngineErrorParser } from './error-parser';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';

/**
 * 火山引擎文本模型适配器
 */
@Injectable()
export class VolcEngineTextAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'volcengine-text',
    modelName: '豆包对话',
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
    apiKeyEnv: 'VOLCENGINE_API_KEY',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
  };

  private apiKey: string = '';
  private variantBaseUrlMap = new Map<string, string>();
  private variantSupportsMap = new Map<string, Record<string, any>>();
  /** 推理模型集合（配置驱动：model.json variant.reasoning=true） */
  private reasoningModelSet = new Set<string>();
  /** 各变体最大输出 token 上限（model.json variant.maxOutputTokens） */
  private variantMaxOutputTokensMap = new Map<string, number>();
  /** 推理模型追加的输出预算（model.json config.reasoningTokenBuffer） */
  private reasoningTokenBuffer = 0;

  protected createErrorParser(): VolcEngineErrorParser {
    return new VolcEngineErrorParser();
  }

  protected async doInitialize(): Promise<void> {
    this.apiKey = this.getApiKey();

    const configPath = path.resolve(__dirname, 'model.json');
    if (fs.existsSync(configPath)) {
      const modelConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      const variants =
        modelConfig.variants?.filter(
          (v: any) => v.enabled !== false && v.type === 'text',
        ) || [];
      this.config.variants = variants;
      for (const variant of variants) {
        this.variantBaseUrlMap.set(
          variant.id,
          variant.baseUrl || this.config.baseUrl!,
        );
        if (variant.supports) {
          this.variantSupportsMap.set(variant.id, variant.supports);
        }
        // 推理模型由配置声明，禁止在代码中用 includes() 推断
        if (variant.reasoning === true) {
          this.reasoningModelSet.add(variant.id);
        }
        if (typeof variant.maxOutputTokens === 'number') {
          this.variantMaxOutputTokensMap.set(
            variant.id,
            variant.maxOutputTokens,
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
      this.logger.warn('[VolcEngineTextAdapter] API密钥未配置');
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
        this.variantBaseUrlMap.get(modelId) || this.config.baseUrl!;

      const response = await this.fetchWithTimeout(baseUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        timeout: request.options?.timeout || 180000,
      });

      if (!response.ok) {
        await this.handleHttpError(response);
      }

      const rawData = await response.json();
      return this.transformResponse(rawData, {
        modelId,
        processingTime: Date.now() - startTime,
      });
    } catch (error) {
      const err = error as Error;
      if (err.name === 'AbortError') {
        throw new ModelTimeoutException(
          modelId,
          request.options?.timeout || 180000,
        );
      }
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `VolcEngine调用失败: ${sanitizeErrorMessage(err.message)}`,
        'VOLCENGINE_ERROR',
        500,
        true,
      );
    }
  }

  transformRequest(request: UnifiedModelRequest): any {
    const input = this.parseInput(request.input);
    const actualModel =
      request.modelId === 'volcengine-text'
        ? this.config.variants?.find((v) => v.type === 'text')?.id ||
          'doubao-seed-evolving'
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
    const processedParams: Record<string, any> = {};

    if (params.temperature !== undefined)
      processedParams.temperature = params.temperature;
    // 推理模型的 reasoning_content 计入 max_tokens 输出预算：
    // 推理预算（config.reasoningTokenBuffer）与输出上限（variant.maxOutputTokens）
    // 均由 model.json 配置驱动，不在代码中硬编码
    let maxTokens = params.maxTokens ?? params.max_tokens;
    if (maxTokens !== undefined) {
      if (this.reasoningModelSet.has(actualModel)) {
        maxTokens = maxTokens + this.reasoningTokenBuffer;
      }
      const maxOutputTokens = this.variantMaxOutputTokensMap.get(actualModel);
      if (maxOutputTokens !== undefined && maxTokens > maxOutputTokens) {
        this.logger.warn(
          `[VolcEngineTextAdapter] max_tokens ${maxTokens} exceeds limit ${maxOutputTokens} (model.json maxOutputTokens), capping`,
        );
        maxTokens = maxOutputTokens;
      }
      processedParams.max_tokens = maxTokens;
    }
    if (params.topP !== undefined) processedParams.top_p = params.topP;
    if (params.stream !== undefined) processedParams.stream = params.stream;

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
    const content = message.content || '';
    // 火山推理模型（Seed 1.6+/2.x）返回 reasoning_content，正文为空时打警告便于排查
    const reasoningContent = message.reasoning_content || '';
    if (!content && reasoningContent) {
      this.logger.warn(
        `[VolcEngineTextAdapter] 正文为空（推理链耗尽 max_tokens？）model=${metadata?.modelId}, finish_reason=${choice?.finish_reason}, reasoning长度=${reasoningContent.length}`,
      );
    }
    const usage = rawResponse.usage;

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

  getPromptPaths(promptType: string): string[] {
    const parts = promptType.split('/');
    const fileName = `${parts.pop()!.replace(/-/g, '_').toUpperCase()}.md`;
    const subDir = parts.join('/');
    const vendorDir = path.resolve(__dirname);

    return [
      path.join(vendorDir, 'prompts', subDir, 'workflow', fileName),
      path.join(vendorDir, 'prompts', subDir, 'instant', fileName),
      path.join(vendorDir, 'prompts', subDir, fileName),
      ...super.getPromptPaths(promptType),
    ];
  }
}
