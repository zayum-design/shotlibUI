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
import { NanoBananaErrorParser } from './error-parser';
import { writeLLMLog } from '@/shared/core/utils/log-writer.util';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';

/**
 * Nano Banana 图片模型适配器
 *
 * API 文档: https://www.nananobanana.com/api/v1
 * 支持模式: sync / async / stream
 *
 * 为避免同步阻塞导致代理超时，process() 内部使用 async 模式：
 * 1. 提交异步任务（立即返回 generationId）
 * 2. 服务端轮询直到完成
 * 3. 返回最终结果
 */
@Injectable()
export class NanoBananaImageAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'nano-banana',
    modelName: 'Nano Banana',
    modelType: 'image',
    capabilities: [
      ModelCapability.IMAGE_GENERATION,
      ModelCapability.IMAGE_EDIT,
    ],
    isAsync: true,
    enabled: true,
    apiKeyEnv: 'NANO_BANANA_API_KEY',
    baseUrl: 'https://www.nananobanana.com/api/v1',
  };

  private apiKey: string = '';

  protected createErrorParser(): NanoBananaErrorParser {
    return new NanoBananaErrorParser();
  }

  protected async doInitialize(): Promise<void> {
    this.apiKey = this.getApiKey();

    const configPath = path.resolve(__dirname, 'model.json');
    if (fs.existsSync(configPath)) {
      const modelConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      const variants =
        modelConfig.variants?.filter(
          (v: any) => v.enabled !== false && v.type === 'image',
        ) || [];
      this.config.variants = variants;
      this.config.apiKeyEnv =
        modelConfig.config?.apiKeyEnv || this.config.apiKeyEnv;
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl = firstVariant?.apiDocUrl || this.config.apiDocUrl;
    }

    if (!this.apiKey) {
      this.logger.warn('[NanoBananaImageAdapter] API密钥未配置');
      this.config.enabled = false;
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    if (!this.config.enabled || !this.apiKey) return HealthStatus.UNHEALTHY;
    return HealthStatus.HEALTHY;
  }

  /**
   * 同步入口 — 内部使用 async + 服务端轮询，避免单请求长时间阻塞导致代理超时
   */
  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startTime = Date.now();

    // 先提交异步任务
    const submitResponse = await this.submit(request);
    if (!submitResponse.success) {
      return submitResponse;
    }

    const generationId = submitResponse.data.taskId;
    if (!generationId) {
      throw new ModelException(
        'Nano Banana 未返回 generationId',
        'NANO_BANANA_NO_TASK_ID',
        500,
        true,
      );
    }

    this.logger.log(
      `[NanoBanana] 任务已提交，generationId=${generationId}，开始轮询...`,
    );

    // 服务端轮询：3秒间隔，最多120次（6分钟）
    const maxAttempts = 120;
    const interval = 3000;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await this.delay(interval);

      try {
        const status = await this.query(generationId);

        if (!status.success) {
          this.logger.warn(
            `[NanoBanana] 轮询出错: ${sanitizeErrorMessage(status.error?.message || '')}`,
          );
          continue;
        }

        const rawData = status.metadata.rawResponse;
        const processingStatus =
          rawData?.processingStatus || rawData?.data?.processingStatus;
        const taskStatus = status.data.status;
        this.logger.log(
          `[NanoBanana] 轮询 ${attempt}/${maxAttempts}: status=${processingStatus}, taskStatus=${taskStatus}`,
        );

        if (
          taskStatus === TaskStatus.COMPLETED ||
          processingStatus === 'completed'
        ) {
          // 优先用 query() 解析好的 urls，兜底从原始响应中提取
          const imageUrls =
            (status.data.urls || []).length > 0
              ? status.data.urls
              : this.extractImageUrls(rawData);
          const safeUrls = Array.isArray(imageUrls) ? imageUrls : [];
          this.logger.log(
            `[NanoBanana] 生成完成，${safeUrls.length} 张图片: ${JSON.stringify(safeUrls)}`,
          );
          return this.buildSuccessResponse(
            { urls: safeUrls },
            {
              modelId: request.modelId,
              processingTime: Date.now() - startTime,
              rawResponse: rawData,
            },
          );
        }

        if (taskStatus === TaskStatus.FAILED || processingStatus === 'failed') {
          this.handleBusinessError(rawData);
          // 如果 handleBusinessError 没有抛出（未识别到业务错误），兜底抛出
          throw new ModelException(
            'Nano Banana 生成失败',
            'NANO_BANANA_GENERATION_FAILED',
            500,
            false,
          );
        }

        // processing 状态继续轮询
      } catch (error) {
        if (error instanceof ModelException) throw error;
        this.logger.warn(
          `[NanoBanana] 轮询异常: ${sanitizeErrorMessage((error as Error).message)}`,
        );
      }
    }

    throw new ModelTimeoutException(request.modelId, maxAttempts * interval);
  }

  /**
   * 提交异步生成任务
   */
  async submit(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startTime = Date.now();

    const body = this.transformRequest(request);
    body.mode = 'async';

    this.logger.log(`[NanoBanana] 提交异步任务: ${JSON.stringify(body)}`);

    const requestUrl = `${this.config.baseUrl}/generate`;
    const response = await this.fetchWithTimeout(requestUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
      timeout: 30000,
    });

    const rawData = await response.json();
    this.logger.log(`[NanoBanana] 提交响应: ${JSON.stringify(rawData)}`);
    writeLLMLog(
      'nano-banana',
      this.config.modelId,
      { url: requestUrl, body },
      rawData,
    );

    if (!response.ok) {
      await this.handleHttpError(response);
    }

    // 处理业务错误（HTTP 200 但返回 error 字段）
    this.handleBusinessError(rawData);

    return this.buildSuccessResponse(
      {
        taskId: rawData.generationId,
        status: TaskStatus.PENDING,
      },
      {
        modelId: request.modelId,
        processingTime: Date.now() - startTime,
        rawResponse: rawData,
      },
    );
  }

  /**
   * 查询异步任务状态
   */
  async query(
    taskId: string,
    _modelId?: string,
  ): Promise<UnifiedModelResponse> {
    const response = await this.fetchWithTimeout(
      `${this.config.baseUrl}/generate?id=${encodeURIComponent(taskId)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
        timeout: 15000,
      },
    );

    if (!response.ok) {
      await this.handleHttpError(response);
    }

    const rawData = await response.json();
    const data = rawData.data || rawData;

    const processingStatus = data.processingStatus;
    // 兼容多种可能的图片 URL 字段
    const imageUrls = this.extractImageUrls(data);

    this.logger.log(
      `[NanoBanana] 查询任务 ${taskId}: processingStatus=${processingStatus}, urls=${JSON.stringify(imageUrls)}`,
    );
    writeLLMLog(
      'nano-banana',
      this.config.modelId,
      {
        url: `${this.config.baseUrl}/generate?id=${encodeURIComponent(taskId)}`,
        taskId,
      },
      rawData,
    );

    return this.buildSuccessResponse(
      {
        urls: Array.isArray(imageUrls) ? imageUrls : [],
        status:
          processingStatus === 'completed'
            ? TaskStatus.COMPLETED
            : processingStatus === 'failed'
              ? TaskStatus.FAILED
              : TaskStatus.RUNNING,
      },
      {
        modelId: this.config.modelId,
        rawResponse: rawData,
      },
    );
  }

  /**
   * 从任意响应结构中提取图片 URL 列表
   * 兼容 Nano Banana API 的各种响应格式
   */
  private extractImageUrls(responseData: any): string[] {
    if (!responseData || typeof responseData !== 'object') return [];

    const candidates = [
      responseData.outputImageUrls,
      responseData.imageUrls,
      responseData.images,
      responseData.outputImageUrl,
      responseData.imageUrl,
      responseData.url,
      responseData.outputUrl,
      responseData.urls,
      responseData.data?.outputImageUrls,
      responseData.data?.imageUrls,
      responseData.data?.urls,
      responseData.data?.images,
      responseData.output?.imageUrls,
    ];

    for (const candidate of candidates) {
      if (Array.isArray(candidate) && candidate.length > 0) {
        return candidate.filter(
          (url: any) => typeof url === 'string' && url.length > 0,
        );
      }
      if (typeof candidate === 'string' && candidate.length > 0) {
        return [candidate];
      }
    }

    return [];
  }

  /**
   * 将像素尺寸转换为 Vertex AI 支持的标准宽高比
   */
  private pixelsToAspectRatio(width: number, height: number): string {
    const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
    const divisor = gcd(width, height);
    const w = width / divisor;
    const h = height / divisor;

    // 标准支持的宽高比列表
    const standardRatios = [
      { ratio: '1:1', w: 1, h: 1 },
      { ratio: '1:4', w: 1, h: 4 },
      { ratio: '1:8', w: 1, h: 8 },
      { ratio: '2:3', w: 2, h: 3 },
      { ratio: '3:2', w: 3, h: 2 },
      { ratio: '3:4', w: 3, h: 4 },
      { ratio: '4:1', w: 4, h: 1 },
      { ratio: '4:3', w: 4, h: 3 },
      { ratio: '4:5', w: 4, h: 5 },
      { ratio: '5:4', w: 5, h: 4 },
      { ratio: '8:1', w: 8, h: 1 },
      { ratio: '9:16', w: 9, h: 16 },
      { ratio: '16:9', w: 16, h: 9 },
      { ratio: '21:9', w: 21, h: 9 },
    ];

    // 先精确匹配
    const exact = standardRatios.find((r) => r.w === w && r.h === h);
    if (exact) return exact.ratio;

    // 计算目标比例值，找最接近的
    const target = width / height;
    let closest = standardRatios[0];
    let minDiff = Math.abs(target - closest.w / closest.h);

    for (const r of standardRatios) {
      const diff = Math.abs(target - r.w / r.h);
      if (diff < minDiff) {
        minDiff = diff;
        closest = r;
      }
    }

    return closest.ratio;
  }

  transformRequest(request: UnifiedModelRequest): any {
    const input = this.parseInput(request.input);
    const params = request.parameters || {};

    // 上游模型名：优先取 variant 配置中的 upstreamModel（config 驱动），
    // 解决上游模型名含「&」等特殊字符（如 nanobanan2&pro）不适合作为内部 variant id 的问题
    const variants = this.config.variants as
      | Array<{ id: string; upstreamModel?: string }>
      | undefined;
    const variant = variants?.find((v) => v.id === request.modelId);

    const body: Record<string, any> = {
      prompt: input.text || params.prompt || '',
      selectedModel: variant?.upstreamModel ?? request.modelId,
    };

    // 负面提示词：前端未传时注入默认质量负面词
    body.negativePrompt =
      params.negativePrompt ?? '模糊,低质量,变形,丑陋,不合理构图';

    // 参考图片（图生图）
    if (input.images && input.images.length > 0) {
      body.referenceImageUrls = input.images;
    }

    // 尺寸 — 转换为标准宽高比
    if (params.width && params.height) {
      body.aspectRatio = this.pixelsToAspectRatio(
        Number(params.width),
        Number(params.height),
      );
    }

    // 生成数量
    if (params.numImages) {
      body.numImages = params.numImages;
    }

    // 透传其他参数
    const passThroughKeys = [
      'seed',
      'guidanceScale',
      'steps',
      'aspectRatio',
      'format',
      'quality',
    ];
    for (const key of passThroughKeys) {
      if (params[key] !== undefined) {
        body[key] = params[key];
      }
    }

    // 清理 undefined
    Object.keys(body).forEach((key) => {
      if (body[key] === undefined) delete body[key];
    });

    return body;
  }

  transformResponse(
    rawResponse: any,
    metadata?: { modelId: string; processingTime: number },
  ): UnifiedModelResponse {
    // 同步模式响应格式
    if (rawResponse.success === false) {
      return this.buildErrorResponse(
        new ModelException(
          sanitizeErrorMessage(
            rawResponse.message || rawResponse.error || '生成失败',
          ),
          rawResponse.warning ? 'CONTENT_WARNING' : 'GENERATION_FAILED',
          200,
          false,
        ),
        {
          modelId: metadata?.modelId || this.config.modelId,
          processingTime: metadata?.processingTime || 0,
          rawResponse,
        },
      );
    }

    const images =
      rawResponse.imageUrls ||
      rawResponse.outputImageUrls ||
      rawResponse.images ||
      rawResponse.imageUrl ||
      rawResponse.url ||
      rawResponse.outputUrl ||
      rawResponse.urls ||
      rawResponse.data?.outputImageUrls ||
      rawResponse.data?.imageUrls ||
      rawResponse.data?.urls ||
      rawResponse.output?.imageUrls ||
      [];

    const imageArray = Array.isArray(images) ? images : images ? [images] : [];

    return this.buildSuccessResponse(
      {
        urls: imageArray,
        taskId: rawResponse.generationId,
      },
      {
        modelId: metadata?.modelId || this.config.modelId,
        processingTime: metadata?.processingTime || 0,
        rawResponse,
      },
    );
  }

  /**
   * 预览用：构建请求体。
   * 复用 transformRequest，保证预览 remote 与真实生成一致
   * （消除旧手写 body 的 `${width}:${height}` 未约分漂移）。
   */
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
        aspectRatio: params.aspectRatio,
        numImages: params.numImages,
        negativePrompt: params.negativePrompt,
        seed: params.seed,
        guidanceScale: params.guidanceScale,
        steps: params.steps,
      },
    };
    return this.transformRequest(request);
  }

  getApiBaseUrl(_variantId?: string): string {
    return `${this.config.baseUrl}/generate`;
  }

  getApiDocUrl(): string {
    return 'https://www.nananobanana.com/docs';
  }

  buildPreviewHeaders(): Record<string, string> {
    const apiKey = this.apiKey;
    const maskedKey =
      apiKey.length > 8
        ? `${apiKey.substring(0, 4)}****${apiKey.substring(apiKey.length - 4)}`
        : '****';
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${maskedKey}`,
    };
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
