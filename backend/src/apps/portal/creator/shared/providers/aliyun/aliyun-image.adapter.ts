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
  PollingMode,
  TaskStatus,
} from '@/shared/ai/domain/types/task-status.enum';
import {
  ModelException,
  ModelTimeoutException,
} from '@/shared/ai/domain/exceptions/model.exception';
import { AliyunErrorParser } from './error-parser';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';
import {
  extractImageUrls,
  resolveSize,
  snapToQwenFixedSize,
  normalizeSize,
  resolveActualModelId,
} from './aliyun-image.utils';

/**
 * 阿里云图片模型适配器
 *
 * 支持两套 API：
 * 1. 万相 (Wan) 异步：POST /services/aigc/image-generation/generation 提交任务，轮询 /tasks/{taskId}
 * 2. 千问 (Qwen) / Z-Image 同步：POST /services/aigc/multimodal-generation/generation 直接返回结果
 *
 * 异步模型 process() 内部完成提交 + 服务端轮询，避免阻塞代理；同时也暴露 submit/query 给客户端轮询
 */
@Injectable()
export class AliyunImageAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'aliyun-image',
    modelName: '阿里云万相图片',
    modelType: 'image',
    capabilities: [
      ModelCapability.IMAGE_GENERATION,
      ModelCapability.IMAGE_EDIT,
      ModelCapability.ASYNC_TASK,
    ],
    isAsync: true,
    pollingMode: PollingMode.CLIENT_SIDE,
    enabled: true,
    apiKeyEnv: 'ALIYUN_DASHSCOPE_API_KEY',
    baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
  };

  private variantBaseUrlMap = new Map<string, string>();
  private variantSupportsMap = new Map<string, Record<string, any>>();
  private variantAsyncMap = new Map<string, boolean>();
  private variantAsyncConfigMap = new Map<
    string,
    { taskQueryUrl: string; taskQueryPath: string }
  >();

  protected createErrorParser(): AliyunErrorParser {
    return new AliyunErrorParser();
  }

  protected async doInitialize(): Promise<void> {
    const configPath = path.resolve(__dirname, 'model.json');
    const fallbackPath = path.resolve(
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
      'aliyun',
      'model.json',
    );
    const effectivePath = fs.existsSync(configPath) ? configPath : fallbackPath;

    if (fs.existsSync(effectivePath)) {
      const modelConfig = JSON.parse(fs.readFileSync(effectivePath, 'utf-8'));
      const variants =
        modelConfig.variants?.filter(
          (v: any) => v.enabled !== false && v.type === 'image',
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
        this.variantAsyncMap.set(variant.id, !!variant.async);
        if (variant.async) {
          this.variantAsyncConfigMap.set(variant.id, {
            taskQueryUrl: variant.taskQueryUrl || this.config.baseUrl!,
            taskQueryPath: variant.taskQueryPath || '/tasks/{taskId}',
          });
        }
      }
      this.config.apiKeyEnv =
        modelConfig.config?.apiKeyEnv || this.config.apiKeyEnv;
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl = firstVariant?.apiDocUrl || this.config.apiDocUrl;
    }

    if (this.disableIfNoEnvApiKey()) {
      this.logger.warn('[AliyunImageAdapter] API密钥未配置');
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    if (!this.config.enabled || !this.hasApiKeyForHealthCheck())
      return HealthStatus.UNHEALTHY;
    return HealthStatus.HEALTHY;
  }

  /**
   * 同步入口
   * - Wan 异步模型：内部提交 + 服务端轮询，避免代理超时
   * - Qwen / Z-Image 同步模型：直接请求返回
   */
  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const actualModel = resolveActualModelId(
      request.modelId,
      this.config.variants,
    );
    const isAsync = this.variantAsyncMap.get(actualModel) ?? false;

    if (isAsync) {
      return this.processAsync(request, actualModel);
    }
    return this.processSync(request, actualModel);
  }

  /**
   * 同步模型直接请求
   */
  private async processSync(
    request: UnifiedModelRequest,
    actualModel: string,
  ): Promise<UnifiedModelResponse> {
    const startTime = Date.now();

    try {
      const body = this.transformRequest({ ...request, modelId: actualModel });
      const url =
        this.variantBaseUrlMap.get(actualModel) ||
        `${this.config.baseUrl}/services/aigc/multimodal-generation/generation`;

      const response = await this.fetchWithTimeout(url, {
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
      this.handleBusinessError(rawData);

      return this.transformResponse(rawData, {
        modelId: actualModel,
        processingTime: Date.now() - startTime,
      });
    } catch (error) {
      const err = error as Error;
      if (err.name === 'AbortError') {
        throw new ModelTimeoutException(
          actualModel,
          request.options?.timeout || 180000,
        );
      }
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `Aliyun Image 调用失败: ${sanitizeErrorMessage(err.message)}`,
        'ALIYUN_IMAGE_ERROR',
        500,
        true,
      );
    }
  }

  /**
   * 异步模型：提交 + 服务端轮询
   */
  private async processAsync(
    request: UnifiedModelRequest,
    actualModel: string,
  ): Promise<UnifiedModelResponse> {
    const startTime = Date.now();

    const submitResponse = await this.submit({
      ...request,
      modelId: actualModel,
    });
    if (!submitResponse.success) return submitResponse;

    const taskId = submitResponse.data.taskId;
    if (!taskId) {
      throw new ModelException(
        'Aliyun Image 未返回 task_id',
        'ALIYUN_IMAGE_NO_TASK_ID',
        500,
        true,
      );
    }

    this.logger.log(
      `[AliyunImage] 异步任务已提交，taskId=${taskId}，模型=${actualModel}，开始轮询...`,
    );

    // 阿里云建议前30秒每3秒轮询一次，之后拉长间隔；这里简化为 3s 间隔最多 80 次（4 分钟）
    const maxAttempts = 80;
    const interval = 3000;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await this.delay(interval);

      try {
        const status = await this.query(taskId, actualModel);
        const rawData = status.metadata.rawResponse;
        const taskStatus = status.data.status;
        const rawTaskStatus = rawData?.output?.task_status;

        this.logger.log(
          `[AliyunImage] 轮询 ${attempt}/${maxAttempts}: taskStatus=${rawTaskStatus} (${taskStatus})`,
        );

        if (taskStatus === TaskStatus.COMPLETED) {
          const urls =
            status.data.urls && status.data.urls.length > 0
              ? status.data.urls
              : extractImageUrls(rawData?.output);
          return this.buildSuccessResponse(
            { urls, taskId },
            {
              modelId: actualModel,
              processingTime: Date.now() - startTime,
              rawResponse: rawData,
            },
          );
        }

        if (taskStatus === TaskStatus.FAILED) {
          this.handleBusinessError(rawData);
          throw new ModelException(
            `Aliyun Image 生成失败: ${sanitizeErrorMessage(rawData?.message || rawData?.output?.message || rawTaskStatus)}`,
            'ALIYUN_IMAGE_GENERATION_FAILED',
            500,
            false,
          );
        }
      } catch (error) {
        if (error instanceof ModelException) throw error;
        this.logger.warn(
          `[AliyunImage] 轮询异常: ${sanitizeErrorMessage((error as Error).message)}`,
        );
      }
    }

    throw new ModelTimeoutException(actualModel, maxAttempts * interval);
  }

  /**
   * 提交异步任务（仅 Wan 异步模型）
   */
  async submit(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const actualModel = resolveActualModelId(
      request.modelId,
      this.config.variants,
    );

    try {
      const body = this.transformRequest({ ...request, modelId: actualModel });
      const url =
        this.variantBaseUrlMap.get(actualModel) ||
        `${this.config.baseUrl}/services/aigc/image-generation/generation`;

      const response = await this.fetchWithTimeout(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
          'X-DashScope-Async': 'enable',
        },
        body: JSON.stringify(body),
        timeout: request.options?.timeout || 30000,
      });

      if (!response.ok) {
        await this.handleHttpError(response);
      }

      const rawData = await response.json();
      this.handleBusinessError(rawData);
      const taskId = rawData?.output?.task_id;

      return this.buildSuccessResponse(
        { taskId, status: TaskStatus.PENDING },
        {
          modelId: actualModel,
          processingTime: Date.now() - startTime,
          rawResponse: rawData,
        },
      );
    } catch (error) {
      const err = error as Error;
      if (err.name === 'AbortError') {
        throw new ModelTimeoutException(
          actualModel,
          request.options?.timeout || 30000,
        );
      }
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `Aliyun Image 提交失败: ${sanitizeErrorMessage(err.message)}`,
        'ALIYUN_IMAGE_SUBMIT_ERROR',
        500,
        true,
      );
    }
  }

  /**
   * 查询异步任务状态
   */
  async query(taskId: string, modelId?: string): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const actualModel = modelId
      ? resolveActualModelId(modelId, this.config.variants)
      : this.config.variants?.[0]?.id || 'wan2.7-image-pro';

    try {
      const queryUrl = this.buildQueryUrl(actualModel, taskId);

      const response = await this.fetchWithTimeout(queryUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
        timeout: 15000,
      });

      if (!response.ok) {
        await this.handleHttpError(response);
      }

      const rawData = await response.json();
      const output = rawData.output || {};
      const rawStatus = (output.task_status || '').toUpperCase();
      const normalized =
        rawStatus === 'SUCCEEDED'
          ? TaskStatus.COMPLETED
          : rawStatus === 'FAILED' || rawStatus === 'ERROR'
            ? TaskStatus.FAILED
            : TaskStatus.RUNNING;

      return this.buildSuccessResponse(
        {
          status: normalized,
          urls:
            normalized === TaskStatus.COMPLETED
              ? extractImageUrls(output)
              : undefined,
          taskId,
          extra: {
            requestId: rawData.request_id,
            taskStatus: output.task_status,
            usage: rawData.usage,
          },
        },
        {
          modelId: actualModel,
          processingTime: Date.now() - startTime,
          rawResponse: rawData,
        },
      );
    } catch (error) {
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `Aliyun Image 查询失败: ${sanitizeErrorMessage((error as Error).message)}`,
        'ALIYUN_IMAGE_QUERY_ERROR',
        500,
        true,
      );
    }
  }

  /**
   * 构造请求体（同步/异步共用，DashScope 标准格式）
   */
  transformRequest(request: UnifiedModelRequest): any {
    const input = this.parseInput(request.input);
    const params = request.parameters || {};
    const actualModel = resolveActualModelId(
      request.modelId,
      this.config.variants,
    );
    const supports = this.variantSupportsMap.get(actualModel) || {};

    const promptText = input.text || params.prompt || '';
    const content: any[] = [];

    // 参考图（图生图）—— 阿里云 multimodal/image-generation 接口支持在 content 中混合 image 与 text
    const hasReferenceImage =
      input.images &&
      input.images.length > 0 &&
      supports.image_to_image === true;

    if (hasReferenceImage) {
      // 部分模型限制参考图数量（如 qwen-image-2.0 系列最多 3 张），按 supports 限制截断
      const maxImages =
        (supports.reference_image_max_count as number) || input.images!.length;
      for (const url of input.images!.slice(0, maxImages)) {
        content.push({ image: url });
      }
      // 阿里云要求：如果有参考图，需要在 text 中标注"参考图1"等标记
      // 这帮助模型正确关联参考图和提示词
      content.push({ text: `参考图1，${promptText}` });
    } else {
      content.push({ text: promptText });
    }

    const messages = [
      {
        role: 'user',
        content,
      },
    ];

    // 参数构造
    const parameters: Record<string, any> = {};

    // 尺寸
    const sizeValue = resolveSize(params, supports);
    if (sizeValue) {
      // wan2.7-image-pro / wan2.7-image 支持 1K/2K/4K 缩写
      parameters.size = sizeValue;
    }

    // 图片数量
    if (params.numImages || params.n) {
      parameters.n = Number(params.numImages || params.n) || 1;
    }

    // 水印
    parameters.watermark =
      params.watermark !== undefined ? Boolean(params.watermark) : false;

    // 负向提示词：前端未传时注入默认质量负面词（wan2.7-image-pro / wan2.7-image 不支持）
    const negativePrompt =
      params.negativePrompt ?? '模糊,低质量,变形,丑陋,不合理构图';
    if (negativePrompt && supports.negative_prompt !== false) {
      parameters.negative_prompt = negativePrompt;
    }

    // prompt_extend（wan2.7-image-pro / wan2.7-image 不支持）
    if (supports.prompt_extend !== false) {
      parameters.prompt_extend =
        params.promptExtend !== undefined ? Boolean(params.promptExtend) : true;
    }

    // thinking_mode（wan2.7-image-pro / wan2.7-image 独有）
    if (supports.thinking_mode && !params.enableSequential) {
      parameters.thinking_mode =
        params.thinkingMode !== undefined ? Boolean(params.thinkingMode) : true;
    }

    // 组图模式
    if (supports.enable_sequential && params.enableSequential !== undefined) {
      parameters.enable_sequential = Boolean(params.enableSequential);
    }

    // 自定义色板
    if (
      supports.color_palette &&
      Array.isArray(params.colorPalette) &&
      params.colorPalette.length > 0
    ) {
      parameters.color_palette = params.colorPalette;
    }

    // seed
    if (params.seed !== undefined && supports.seed !== false) {
      parameters.seed = Number(params.seed);
    }

    const body: Record<string, any> = {
      model: actualModel,
      input: { messages },
      parameters,
    };

    // 千问同步接口的额外参数
    if (!this.variantAsyncMap.get(actualModel)) {
      body.parameters.result_format =
        body.parameters.result_format || 'message';
    }

    return body;
  }

  /**
   * 解析同步响应（异步任务的成功响应也走这里）
   */
  transformResponse(
    rawResponse: any,
    metadata?: { modelId: string; processingTime: number },
  ): UnifiedModelResponse {
    const output = rawResponse.output || {};
    const urls = extractImageUrls(output);

    return this.buildSuccessResponse(
      {
        urls,
        extra: {
          requestId: rawResponse.request_id,
          usage: rawResponse.usage,
        },
      },
      {
        modelId: metadata?.modelId || this.config.modelId,
        processingTime: metadata?.processingTime || 0,
        rawResponse,
      },
    );
  }

  /**
   * 从 DashScope 响应中提取图片 URL
   * 兼容 choices/message/content 与 results/url 等结构
   */
  private buildQueryUrl(modelId: string, taskId: string): string {
    const asyncConfig = this.variantAsyncConfigMap.get(modelId);
    if (asyncConfig) {
      const p = asyncConfig.taskQueryPath.replace('{taskId}', taskId);
      return `${asyncConfig.taskQueryUrl}${p}`;
    }
    return `${this.config.baseUrl}/tasks/${taskId}`;
  }

  /** 预览用：获取模型 API 基地址 */
  getApiBaseUrl(modelId: string): string {
    return (
      this.variantBaseUrlMap.get(modelId) ||
      `${this.config.baseUrl}/services/aigc/image-generation/generation`
    );
  }

  /** 预览用：取首个变体的文档地址 */
  getApiDocUrl(): string {
    const firstVariant = this.config.variants?.[0];
    return (
      (firstVariant as any)?.apiDocUrl ||
      'https://help.aliyun.com/zh/model-studio'
    );
  }

  /** 预览用：构建请求头 */
  buildPreviewHeaders(): Record<string, string> {
    const apiKey = this.getApiKey();
    const maskedKey =
      apiKey.length > 8
        ? `${apiKey.substring(0, 4)}****${apiKey.substring(apiKey.length - 4)}`
        : '****';
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${maskedKey}`,
    };
    return headers;
  }

  /** 预览用：构建请求体 */
  buildPreviewBody(_mode: string, params: Record<string, any>): any {
    const request: UnifiedModelRequest = {
      modelId: params.modelId,
      taskType: 'image',
      operation: 'generate' as any,
      input: {
        text: params.prompt,
        imageUrls:
          params.referenceImages ||
          params.referenceImageUrls ||
          (params.referenceImage ? [params.referenceImage] : undefined),
      },
      parameters: {
        width: params.width,
        height: params.height,
        size: params.size,
        aspectRatio: params.aspectRatio,
        // 交付分辨率档位：与真实提交同口径（否则 4K 档预览显示 2K）
        resolution: params.resolution,
        numImages: params.numImages,
        seed: params.seed,
        watermark: params.watermark,
        negativePrompt: params.negativePrompt,
        promptExtend: params.promptExtend,
        thinkingMode: params.thinkingMode,
        enableSequential: params.enableSequential,
        colorPalette: params.colorPalette,
      },
    };
    return this.transformRequest(request);
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
