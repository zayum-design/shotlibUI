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
import { MiniMaxErrorParser } from './error-parser';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';

/**
 * MiniMax 视频模型适配器（MiniMax H3）
 * API 文档: https://platform.minimaxi.com/docs/api-reference/video-generation-v2-create
 * 支持模式: 文生视频(t2va) / 首尾帧图生视频(i2va) / 全能参考生视频(r2va)
 * 协议: 多模态 content[] 结构，异步任务（submit + query 轮询）
 */
@Injectable()
export class MiniMaxVideoAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'minimax-video',
    modelName: 'MiniMax 视频',
    modelType: 'video',
    capabilities: [
      ModelCapability.VIDEO_GENERATION,
      ModelCapability.ASYNC_TASK,
    ],
    isAsync: true,
    pollingMode: PollingMode.CLIENT_SIDE,
    enabled: true,
    apiKeyEnv: 'MINIMAX_API_KEY',
    baseUrl: 'https://api.minimaxi.com',
  };

  private apiKey: string = '';
  private variantBaseUrlMap = new Map<string, string>();
  private variantSupportsMap = new Map<string, Record<string, any>>();

  protected createErrorParser(): MiniMaxErrorParser {
    return new MiniMaxErrorParser();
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
        'minimaxi',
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
        'minimaxi',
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
        'minimaxi',
        'model.json',
      ),
    ];

    let effectivePath = '';
    let latestMtime = 0;
    for (const p of possiblePaths) {
      if (fs.existsSync(p)) {
        const stat = fs.statSync(p);
        if (stat.mtimeMs > latestMtime) {
          latestMtime = stat.mtimeMs;
          effectivePath = p;
        }
      }
    }

    if (effectivePath) {
      this.logger.log(`[MiniMaxVideoAdapter] 加载模型配置: ${effectivePath}`);
      const modelConfig = JSON.parse(fs.readFileSync(effectivePath, 'utf-8'));
      const variants =
        modelConfig.variants?.filter(
          (v: any) => v.enabled !== false && v.type === 'video',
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
      }
      this.logger.log(
        `[MiniMaxVideoAdapter] 已加载 ${variants.length} 个视频变体`,
      );
      this.config.apiKeyEnv =
        modelConfig.config?.apiKeyEnv || this.config.apiKeyEnv;
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl = firstVariant?.apiDocUrl || this.config.apiDocUrl;
    } else {
      this.logger.warn('[MiniMaxVideoAdapter] 未找到 model.json');
    }

    if (!this.apiKey) {
      this.logger.warn('[MiniMaxVideoAdapter] API密钥未配置');
      this.config.enabled = false;
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    if (!this.config.enabled || !this.apiKey) return HealthStatus.UNHEALTHY;
    return HealthStatus.HEALTHY;
  }

  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    // 视频模型是异步的，process 直接委托给 submit
    return this.submit(request);
  }

  async submit(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const modelId = request.modelId;

    try {
      const body = this.transformRequest(request);
      this.logger.debug(
        `[MiniMaxVideoAdapter] submit body: ${JSON.stringify(body)}`,
      );
      const baseUrl =
        this.variantBaseUrlMap.get(modelId) || this.config.baseUrl!;

      const response = await this.fetchWithTimeout(
        `${baseUrl}/v2/video_generation`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(body),
          timeout: request.options?.timeout || 60000,
        },
      );

      if (!response.ok) {
        await this.handleHttpError(response);
      }

      const rawData = await response.json();
      this.handleBusinessError(rawData);

      const taskId = rawData.task_id;
      if (!taskId) {
        this.logger.error(
          `[MiniMaxVideoAdapter] API 未返回 task_id, rawData: ${JSON.stringify(rawData)}`,
        );
        throw new ModelException(
          'MiniMax Video API未返回任务ID，请检查模型权限或请求参数',
          'NO_TASK_ID',
          500,
          true,
        );
      }

      this.logger.log(
        `[MiniMaxVideoAdapter] submit success, taskId: ${taskId}, model: ${body.model}`,
      );

      return this.buildSuccessResponse(
        {
          taskId,
          status: TaskStatus.PENDING,
        },
        {
          modelId,
          processingTime: Date.now() - startTime,
          rawResponse: rawData,
        },
      );
    } catch (error: any) {
      if (error.name === 'AbortError') {
        throw new ModelTimeoutException(
          modelId,
          request.options?.timeout || 60000,
        );
      }
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `MiniMax Video提交失败: ${sanitizeErrorMessage(error?.message || '未知错误')}`,
        'MINIMAX_VIDEO_ERROR',
        500,
        true,
      );
    }
  }

  async query(taskId: string, modelId?: string): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const actualModelId = modelId || this.config.variants?.[0]?.id || '';
    const baseUrl =
      this.variantBaseUrlMap.get(actualModelId) || this.config.baseUrl!;

    try {
      const response = await this.fetchWithTimeout(
        `${baseUrl}/v2/query/video_generation/${taskId}`,
        {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          timeout: 10000,
        },
      );

      if (!response.ok) {
        await this.handleHttpError(response);
      }

      const rawData = await response.json();
      this.handleBusinessError(rawData);

      return this.transformResponse(rawData, {
        modelId: actualModelId,
        processingTime: Date.now() - startTime,
      });
    } catch (error: any) {
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `查询任务失败: ${sanitizeErrorMessage(error?.message || '未知错误')}`,
        'QUERY_ERROR',
        500,
        true,
      );
    }
  }

  transformRequest(request: UnifiedModelRequest): any {
    const input = request.input;
    const params = request.parameters || {};
    const actualModel =
      request.modelId === 'minimax-video'
        ? this.config.variants?.[0]?.id || 'MiniMax-H3'
        : request.modelId;

    const variantSupports = this.variantSupportsMap.get(actualModel);

    // 按类型截断参考资源，避免超出 API 限制
    const referenceImageUrls = this.truncateUrls(
      input.referenceImageUrls,
      variantSupports?.reference_image_max_count,
      'reference_image',
      actualModel,
    );
    const referenceVideoUrls = this.truncateUrls(
      input.referenceVideoUrls,
      variantSupports?.reference_video_max_count,
      'reference_video',
      actualModel,
    );
    const referenceAudioUrls = this.truncateUrls(
      input.referenceAudioUrls,
      variantSupports?.reference_audio_max_count,
      'reference_audio',
      actualModel,
    );

    const content: any[] = [];

    // 文本提示（必填），清理前端残留的 HTML 标签（role/scene/portrait/img）
    const rawText = input.text || params.prompt;
    if (rawText) {
      let sanitizedText = rawText
        .replace(/@<role\s+[^>]*>([^<]*)(?:<img[^>]*>)?<\/role>/gi, '$1')
        .replace(/#<scene\s+[^>]*>([^<]*)(?:<img[^>]*>)?<\/scene>/gi, '$1')
        .replace(
          /@<portrait\s+[^>]*>([^<]*)(?:<img[^>]*>)?<\/portrait>/gi,
          '$1',
        )
        .replace(/<img[^>]*>/gi, '')
        .replace(/<\/?[a-z][^>]*>/gi, '')
        .trim();

      const maxChars = variantSupports?.prompt_max_chars;
      if (maxChars && sanitizedText.length > maxChars) {
        this.logger.warn(
          `[MiniMaxVideoAdapter] 提示词超长 model=${actualModel}, ${sanitizedText.length}字符, 截断至${maxChars}字符`,
        );
        sanitizedText = sanitizedText.slice(0, maxChars);
      }

      content.push({ type: 'text', text: sanitizedText });
    }

    // 首帧/尾帧（role=first_frame / last_frame）
    if (input.firstFrameUrl) {
      content.push({
        type: 'image_url',
        image_url: { url: input.firstFrameUrl },
        role: 'first_frame',
      });
    }
    if (input.lastFrameUrl) {
      content.push({
        type: 'image_url',
        image_url: { url: input.lastFrameUrl },
        role: 'last_frame',
      });
    }

    // 参考图片
    if (referenceImageUrls?.length) {
      for (const url of referenceImageUrls) {
        content.push({
          type: 'image_url',
          image_url: { url },
          role: 'reference_image',
        });
      }
    }

    // 参考视频
    if (referenceVideoUrls?.length) {
      for (const url of referenceVideoUrls) {
        content.push({
          type: 'video_url',
          video_url: { url },
          role: 'reference_video',
        });
      }
    }

    // 参考音频（必须搭配图片或视频输入，不能单独传入）
    const hasVisualInput = content.some(
      (c) => c.type === 'image_url' || c.type === 'video_url',
    );
    if (referenceAudioUrls?.length && hasVisualInput) {
      for (const url of referenceAudioUrls) {
        content.push({
          type: 'audio_url',
          audio_url: { url },
          role: 'reference_audio',
        });
      }
    }

    const body: Record<string, any> = {
      model: actualModel,
      content,
    };

    // 时长：H3 仅支持 4~15 秒整数，越界收敛到范围内
    if (params.duration) {
      const duration = Math.round(Number(params.duration));
      const min = 4;
      const max = 15;
      body.duration = Math.min(max, Math.max(min, duration));
    }

    // 分辨率：归一化到 H3 支持的档位（768P / 2K），高清档（1080p/2K）取最高档，其余取默认档
    const resolutions: string[] = variantSupports?.resolutions || ['768P'];
    body.resolution = this.normalizeResolution(params.resolution, resolutions);

    // 宽高比：
    // - 纯文生视频（无任何图片/视频输入）：ratio 必填且不能为 adaptive，取业务传入比例，兜底 16:9
    // - 全能参考（r2va，无首/尾帧）：ratio 可选，显式传业务比例；否则默认 adaptive 可能选出与项目不一致的比例
    // - 首尾帧/图生视频（i2va）：宽高比由输入图片决定，API 恒按 adaptive 处理，传入也会被忽略，不传
    const hasFrameInput = !!(input.firstFrameUrl || input.lastFrameUrl);
    if (!hasVisualInput) {
      body.ratio = params.ratio || '16:9';
    } else if (!hasFrameInput && params.ratio) {
      body.ratio = params.ratio;
    }

    this.logger.debug(
      `[MiniMaxVideoAdapter] transformRequest result: content.length=${content.length}, hasVisual=${hasVisualInput}, hasFrame=${hasFrameInput}, ratio=${body.ratio}, duration=${body.duration}, resolution=${body.resolution}`,
    );
    return body;
  }

  transformResponse(
    rawResponse: any,
    metadata?: { modelId: string; processingTime: number },
  ): UnifiedModelResponse {
    const task = rawResponse.task || {};
    const status = task.status;
    const isSucceeded = status === 'succeeded';
    const isFailed = status === 'failed' || status === 'cancelled';

    const normalizedStatus = isSucceeded
      ? TaskStatus.COMPLETED
      : isFailed
        ? TaskStatus.FAILED
        : TaskStatus.RUNNING;

    return this.buildSuccessResponse(
      {
        status: normalizedStatus,
        urls: isSucceeded ? [task.content?.url].filter(Boolean) : undefined,
        taskId: task.task_id || rawResponse.task_id,
        extra: {
          error: task.error,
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
   * 将传入的分辨率参数归一化到模型支持的档位
   * 优先精确匹配；否则高清参数（1080p 等）映射到最高档，标清参数（720p 等）映射到最低档
   */
  private normalizeResolution(
    resolution: string | undefined,
    resolutions: string[],
  ): string {
    const defaultResolution = resolutions[0];
    if (!resolution) return defaultResolution;
    if (resolutions.includes(resolution)) return resolution;

    // 数字档位比较（如 1080p → 1080，720p → 720，2K 视为最高档）
    const isHighRes = /2k|4k|1080/i.test(resolution);
    return isHighRes ? resolutions[resolutions.length - 1] : defaultResolution;
  }

  private truncateUrls(
    urls: string[] | undefined,
    maxCount: number | undefined,
    typeLabel: string,
    modelId: string,
  ): string[] | undefined {
    if (!urls?.length) return urls;
    if (maxCount === undefined || maxCount <= 0) return urls;
    if (urls.length <= maxCount) return urls;
    this.logger.warn(
      `[MiniMaxVideoAdapter] ${typeLabel} 数量超限 model=${modelId}, 原始=${urls.length}项, 截断后=${maxCount}项`,
    );
    return urls.slice(0, maxCount);
  }
}
