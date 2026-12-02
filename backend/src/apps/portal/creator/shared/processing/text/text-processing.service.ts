import { Injectable } from '@nestjs/common';
import * as fs from 'fs';
import {
  TextProcessingRequest,
  TextProcessingResponse,
  BatchTextProcessingRequest,
} from '@/shared/processing/dto/text-processing.dto';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import { ModelSDKService } from '@/shared/ai/application/model-sdk.service';
import { ModelMetadataService } from '@/shared/ai/application/model-metadata.service';
import { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';
import { PromptLoaderService } from '@/shared/ai/application/services/prompt-loader.service';

@Injectable()
export class TextProcessingService {
  constructor(
    private readonly modelConfigService: ModelConfigService,
    private readonly modelSDK: ModelSDKService,
    private readonly modelMetadataService: ModelMetadataService,
    private readonly promptLoaderService: PromptLoaderService,
  ) {}

  loadPromptTemplate(
    promptType: string,
    parameters: Record<string, any> = {},
    modelId?: string,
  ): string {
    const parts = promptType.split('/');
    const fileName = `${parts.pop()!.replace(/-/g, '_').toUpperCase()}.md`;

    let pathsToTry: string[] = [];
    if (modelId) {
      pathsToTry = this.modelMetadataService.getPromptPaths(
        modelId,
        promptType,
      );
    }
    if (pathsToTry.length === 0) {
      return '';
    }

    for (const promptPath of pathsToTry) {
      try {
        if (fs.existsSync(promptPath)) {
          let template = fs.readFileSync(promptPath, 'utf-8');
          // 与 PromptLoaderService 主链路一致：先内联注册表声明的共享模板
          template = this.promptLoaderService.inlineSharedVarsFor(
            promptType,
            template,
          );
          // 复用 renderTemplate：同时支持 {{var}} 替换与 {{#if var}} 条件块
          //（条件块变量缺失时整块移除，避免占位符残留在最终提示词中）
          template = this.promptLoaderService.renderTemplate(
            template,
            this.buildTemplateVars(parameters),
          );
          return template;
        }
      } catch (error) {
        console.error(
          `[TextProcessingService] 读取提示词模板失败: ${promptPath}`,
          error,
        );
      }
    }
    return '';
  }

  /**
   * 模板渲染变量（`parameters` 一物二用：既当模板变量、又被原样塞进 sdkRequest.parameters）。
   *
   * 这里把「画幅」换算成画幅镜头合同（aspectRatioGuide）并入模板变量：
   * 模板里写 `{{#if aspectRatioGuide}}…{{aspectRatioGuide}}{{/if}}`，
   * 没有画幅 → 空串 → 条件块整体移除（行为退化为未接画幅合同前）。
   */
  private buildTemplateVars(
    parameters?: Record<string, any>,
  ): Record<string, any> {
    const vars = { ...(parameters || {}) };
    if (vars.aspectRatio && vars.aspectRatioGuide === undefined) {
      // 2026-11-29 三模式隔离：预览参数带 creationMode 时按模式取画幅合同（story/mood 各有版本；缺省 drama 不变）
      vars.aspectRatioGuide = this.promptLoaderService.loadAspectRatioGuide(
        vars.aspectRatio,
        typeof vars.creationMode === 'string' ? vars.creationMode : undefined,
      );
    }
    return vars;
  }

  async process(
    request: TextProcessingRequest,
  ): Promise<TextProcessingResponse> {
    const { modelId, type, input, parameters, systemPrompt, promptType } =
      request;

    let finalSystemPrompt = systemPrompt;
    if (promptType) {
      finalSystemPrompt = this.loadPromptTemplate(
        promptType,
        parameters || {},
        modelId,
      );
      if (!finalSystemPrompt) {
        throw new Error(`提示词模板加载失败: ${promptType}`);
      }
    }

    // 画幅只用于模板渲染，不发给模型厂商：
    // `parameters` 会原样进 sdkRequest.parameters，而部分 adapter（如 moonshot）
    // 用 `...restParams` 把未知参数原样透传进厂商请求体 → 必须在此剔除。
    const llmParameters = { ...(parameters || {}) };
    delete llmParameters.aspectRatio;

    const sdkRequest: UnifiedModelRequest = {
      modelId,
      taskType: 'text',
      operation: this.mapOperation(type),
      input: { text: input },
      systemPrompt: finalSystemPrompt,
      parameters: llmParameters,
    };

    const response = await this.modelSDK.process(sdkRequest);

    if (!response.success) {
      throw new Error(response.error?.message || '文本处理失败');
    }

    return {
      text: response.data.content || '',
      modelId: response.metadata.modelId,
      type,
      processingTime: response.metadata.processingTime,
      metadata: {
        tokens: response.metadata.tokens,
        rawResponse: response.metadata.rawResponse,
      },
    };
  }

  async batchProcess(
    request: BatchTextProcessingRequest,
  ): Promise<TextProcessingResponse[]> {
    const { modelId, type, inputs, parameters } = request;

    const sdkRequest = {
      modelId,
      taskType: 'text' as const,
      operation: this.mapOperation(type),
      inputs: inputs.map((input) => ({ text: input })),
      parameters,
    };

    const batchResponse = await this.modelSDK.batchProcess(sdkRequest);

    return batchResponse.results.map((result) => ({
      text: result.data.content || '',
      modelId: result.metadata.modelId,
      type,
      processingTime: result.metadata.processingTime,
      metadata: {
        tokens: result.metadata.tokens,
      },
    }));
  }

  buildPreview(
    modelId: string,
    params: Record<string, any>,
  ): {
    baseUrl: string;
    method: string;
    headers: Record<string, string>;
    body: any;
    apiDocUrl: string;
  } {
    const adapter = this.modelSDK['modelRouter']?.getAdapter?.(modelId);
    if (adapter?.buildPreviewBody) {
      const body = adapter.buildPreviewBody('chat', { ...params, modelId });
      const baseUrl = adapter.getApiBaseUrl
        ? adapter.getApiBaseUrl(modelId)
        : this.modelMetadataService.getBaseUrl(modelId);
      const headers = adapter.buildPreviewHeaders
        ? adapter.buildPreviewHeaders()
        : this.buildDefaultHeaders(modelId);
      return {
        baseUrl,
        method: 'POST',
        headers,
        body,
        apiDocUrl: adapter.getApiDocUrl
          ? adapter.getApiDocUrl()
          : this.modelMetadataService.getApiDocUrl(modelId),
      };
    }

    return this.buildPreviewFallback(modelId, params);
  }

  private mapOperation(
    type: string,
  ): 'generate' | 'chat' | 'summarize' | 'translate' | 'analyze' {
    switch (type) {
      case 'generation':
        return 'generate';
      case 'summarization':
        return 'summarize';
      case 'translation':
        return 'translate';
      case 'analysis':
        return 'analyze';
      default:
        return 'chat';
    }
  }

  private buildPreviewFallback(modelId: string, params: Record<string, any>) {
    const messages: any[] = [];
    if (params.systemPrompt)
      messages.push({ role: 'system', content: params.systemPrompt });
    messages.push({
      role: 'user',
      content: params.input || params.prompt || '',
    });

    const body: Record<string, any> = { model: modelId, messages };
    if (params.stream !== undefined) body.stream = params.stream;
    if (params.temperature !== undefined) body.temperature = params.temperature;
    if (params.maxTokens !== undefined) body.max_tokens = params.maxTokens;
    if (params.tools !== undefined) body.tools = params.tools;

    return {
      baseUrl: `${this.modelMetadataService.getBaseUrl(modelId) || ''}/chat/completions`,
      method: 'POST',
      headers: this.buildDefaultHeaders(modelId),
      body,
      apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
    };
  }

  private buildDefaultHeaders(modelId: string): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.modelMetadataService.getMaskedApiKey(modelId)}`,
    };
  }

  async getAvailableModels() {
    const enabledVariants = this.modelConfigService.getEnabledVariants();
    return enabledVariants.filter((variant: any) => variant.type === 'text');
  }
}
