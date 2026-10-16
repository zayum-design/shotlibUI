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
  TaskStatus,
} from '@/shared/ai/domain/types/task-status.enum';
import {
  ModelException,
  ModelTimeoutException,
} from '@/shared/ai/domain/exceptions/model.exception';
import { DeepSeekErrorParser } from './error-parser';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';

/**
 * DeepSeek 文本模型适配器
 * API 文档: https://api-docs.deepseek.com/zh-cn/
 * 支持模型: deepseek-v4-flash, deepseek-v4-pro
 */
@Injectable()
export class DeepSeekAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'deepseek',
    modelName: 'DeepSeek',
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
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    baseUrl: 'https://api.deepseek.com',
  };

  private apiKey: string = '';
  private variantBaseUrlMap = new Map<string, string>();
  /** 推理模型集合（配置驱动：model.json variant.reasoning=true） */
  private reasoningModelSet = new Set<string>();
  /** 各变体最大输出 token 上限（model.json variant.maxOutputTokens） */
  private variantMaxOutputTokensMap = new Map<string, number>();
  /** 推理模型追加的输出预算（model.json config.reasoningTokenBuffer） */
  private reasoningTokenBuffer = 0;

  protected createErrorParser(): DeepSeekErrorParser {
    return new DeepSeekErrorParser();
  }

  protected async doInitialize(): Promise<void> {
    this.apiKey = this.getApiKey();

    // 尝试多个可能的路径（编译输出、NestJS asset 输出、源码目录）
    const possiblePaths = [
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
        'deepseek',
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
        'deepseek',
        'model.json',
      ),
      path.resolve(
        __dirname,
        '..',
        '..',
        '..',
        '..',
        '..',
        '..',
        'src',
        'apps',
        'portal',
        'creator',
        'shared',
        'providers',
        'deepseek',
        'model.json',
      ),
    ];

    let configPath = '';
    for (const p of possiblePaths) {
      if (fs.existsSync(p)) {
        configPath = p;
        break;
      }
    }

    if (configPath) {
      const modelConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      this.config.variants =
        modelConfig.variants?.filter((v: any) => v.enabled !== false) || [];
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
      }
      this.reasoningTokenBuffer = modelConfig.config?.reasoningTokenBuffer ?? 0;
      this.config.apiKeyEnv =
        modelConfig.config?.apiKeyEnv || this.config.apiKeyEnv;
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl = firstVariant?.apiDocUrl || this.config.apiDocUrl;
      this.logger.log(
        `[DeepSeekAdapter] 配置文件加载成功: ${configPath}, 变体数: ${this.config.variants?.length || 0}`,
      );
    } else {
      this.logger.warn(
        '[DeepSeekAdapter] 未找到 model.json 配置文件，尝试路径: ' +
          possiblePaths.join(', '),
      );
    }

    if (!this.apiKey) {
      this.logger.warn('[DeepSeekAdapter] API密钥未配置');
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
        'https://api.deepseek.com';

      this.logger.log(
        `[DeepSeekAdapter] 请求开始 model=${body.model}, max_tokens=${body.max_tokens}, timeout=${request.options?.timeout || 180000}ms`,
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
        `[DeepSeekAdapter] 请求完成 model=${body.model}, total=${totalTime}ms, network=${networkTime}ms, parse=${parseTime}ms, tokens=${rawData.usage?.total_tokens || 'unknown'}`,
      );

      return this.transformResponse(rawData, {
        modelId,
        processingTime: totalTime,
      });
    } catch (error) {
      const err = error as Error;
      this.logger.error(
        `[DeepSeekAdapter] 请求失败 model=${modelId}, elapsed=${Date.now() - startTime}ms, error=${sanitizeErrorMessage(err.message)}`,
      );
      if (err.name === 'AbortError') {
        throw new ModelTimeoutException(
          modelId,
          request.options?.timeout || 180000,
        );
      }
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `DeepSeek调用失败: ${sanitizeErrorMessage(err.message)}`,
        'DEEPSEEK_ERROR',
        500,
        true,
      );
    }
  }

  /**
   * 是否为推理模型（R1 / reasoner / 配置中 reasoning=true 的变体，如 V4 Flash）
   * 推理模型不支持 temperature、top_p 等参数；
   * 且 reasoning_content 消耗 max_tokens，需要更大的输出预算
   */
  private isReasoningModel(modelId: string): boolean {
    // 配置驱动优先（model.json variant.reasoning），
    // r1/reasoner 字符串判定为历史兼容兜底（对应官方 deepseek-reasoner）
    return (
      this.reasoningModelSet.has(modelId) ||
      modelId.includes('r1') ||
      modelId.includes('reasoner')
    );
  }

  transformRequest(request: UnifiedModelRequest): any {
    const input = this.parseInput(request.input);
    const modelId = request.modelId;
    const actualModel =
      modelId === 'deepseek'
        ? this.config.variants?.[0]?.id || 'deepseek-v4-flash'
        : modelId;

    // 构建消息数组
    const messages: Array<{
      role: string;
      content: string;
      reasoning_content?: string;
    }> = [];
    if (request.systemPrompt) {
      messages.push({ role: 'system', content: request.systemPrompt });
    }
    if (input.messages) {
      for (const m of input.messages) {
        const msg: any = { role: m.role, content: m.content };
        // 多轮对话时，如果上一条 assistant 消息有 reasoning_content，必须传回
        if (m.role === 'assistant' && (m as any).reasoning_content) {
          msg.reasoning_content = (m as any).reasoning_content;
        }
        messages.push(msg);
      }
    } else if (input.text) {
      messages.push({ role: 'user', content: input.text });
    }

    // 参数转换
    const params = request.parameters || {};
    const processedParams: Record<string, any> = {};

    // R1 / reasoner 模型不支持 temperature、top_p 等参数
    if (!this.isReasoningModel(actualModel)) {
      if (params.temperature !== undefined)
        processedParams.temperature = params.temperature;
      if (params.topP !== undefined) processedParams.top_p = params.topP;
      if (params.top_p !== undefined) processedParams.top_p = params.top_p;
      if (params.presence_penalty !== undefined)
        processedParams.presence_penalty = params.presence_penalty;
      if (params.frequency_penalty !== undefined)
        processedParams.frequency_penalty = params.frequency_penalty;
    }

    let maxTokens = params.maxTokens ?? params.max_tokens;
    if (maxTokens !== undefined) {
      // 推理模型的 reasoning_content 计入 max_tokens 输出预算：
      // 调用方传的 maxTokens 是期望的正文长度，推理链额外占用预算，
      // 不足时正文被截断甚至 content 为空（生产事故：flash 12000 全被推理耗尽）。
      // 推理预算（config.reasoningTokenBuffer）与输出上限（variant.maxOutputTokens）
      // 均由 model.json 配置驱动，不在代码中硬编码
      if (this.isReasoningModel(actualModel)) {
        maxTokens = maxTokens + this.reasoningTokenBuffer;
      }
      const maxOutputTokens = this.variantMaxOutputTokensMap.get(actualModel);
      if (maxOutputTokens !== undefined && maxTokens > maxOutputTokens) {
        this.logger.warn(
          `[DeepSeekAdapter] max_tokens ${maxTokens} exceeds limit ${maxOutputTokens} (model.json maxOutputTokens), capping`,
        );
        maxTokens = maxOutputTokens;
      }
      processedParams.max_tokens = maxTokens;
    }

    if (params.stream !== undefined) processedParams.stream = params.stream;
    if (params.responseFormat !== undefined)
      processedParams.response_format = params.responseFormat;
    if (params.response_format !== undefined)
      processedParams.response_format = params.response_format;
    // thinking 控制（DeepSeek V4 官方参数，如 {"type":"disabled"} 关闭思考模式）：
    // 仅在调用方显式携带时透传，未传时保持模型默认行为
    if (params.thinking !== undefined) processedParams.thinking = params.thinking;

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
    const reasoningContent = message.reasoning_content || '';
    const usage = rawResponse.usage;

    // 推理链耗尽输出预算时正文为空：打警告日志便于生产排查
    // （上游 HTTP 200 无法感知，finish_reason=length + content 空是特征）
    if (!content && reasoningContent) {
      this.logger.warn(
        `[DeepSeekAdapter] 正文为空（推理链耗尽 max_tokens？）model=${metadata?.modelId}, finish_reason=${choice?.finish_reason}, reasoning长度=${reasoningContent.length}`,
      );
    }

    // 构建 token 使用量（包含 DeepSeek 特有字段）
    const tokenInfo: any = usage
      ? {
          prompt: usage.prompt_tokens,
          completion: usage.completion_tokens,
          total: usage.total_tokens,
        }
      : undefined;

    // DeepSeek 特有字段放入 extra
    const extra: Record<string, any> = {};
    if (reasoningContent) {
      extra.reasoningContent = reasoningContent;
    }
    if (usage?.reasoning_tokens !== undefined) {
      extra.reasoningTokens = usage.reasoning_tokens;
    }
    if (usage?.prompt_cache_hit_tokens !== undefined) {
      extra.promptCacheHitTokens = usage.prompt_cache_hit_tokens;
    }
    if (usage?.prompt_cache_miss_tokens !== undefined) {
      extra.promptCacheMissTokens = usage.prompt_cache_miss_tokens;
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
        rawResponse: rawResponse,
      },
    );
  }
}
