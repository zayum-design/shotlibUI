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
import { PromptTransformerFactory } from '@/shared/ai/domain/prompt-transformer/prompt-transformer.factory';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';

/**
 * 阿里云视频模型适配器
 */
@Injectable()
export class AliyunVideoAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'aliyun-video',
    modelName: '阿里云万相视频',
    modelType: 'video',
    capabilities: [
      ModelCapability.VIDEO_GENERATION,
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
  private variantAsyncConfigMap = new Map<
    string,
    { taskQueryUrl: string; taskQueryPath: string }
  >();

  protected createErrorParser(): AliyunErrorParser {
    return new AliyunErrorParser();
  }

  protected async doInitialize(): Promise<void> {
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
        'aliyun',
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
        'aliyun',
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
        'aliyun',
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
      this.logger.log(`[AliyunVideoAdapter] 加载模型配置: ${effectivePath}`);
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
        if (variant.async) {
          this.variantAsyncConfigMap.set(variant.id, {
            taskQueryUrl:
              variant.taskQueryUrl || variant.baseUrl || this.config.baseUrl!,
            taskQueryPath: variant.taskQueryPath || '/tasks/{taskId}',
          });
        }
      }
      this.logger.log(
        `[AliyunVideoAdapter] 已加载 ${variants.length} 个视频变体`,
      );
      this.config.apiKeyEnv =
        modelConfig.config?.apiKeyEnv || this.config.apiKeyEnv;
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl = firstVariant?.apiDocUrl || this.config.apiDocUrl;
    } else {
      this.logger.warn('[AliyunVideoAdapter] 未找到 model.json');
    }

    if (this.disableIfNoEnvApiKey()) {
      this.logger.warn('[AliyunVideoAdapter] API密钥未配置');
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    if (!this.config.enabled || !this.hasApiKeyForHealthCheck())
      return HealthStatus.UNHEALTHY;
    return HealthStatus.HEALTHY;
  }

  async process(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    return this.submit(request);
  }

  async submit(request: UnifiedModelRequest): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const modelId = request.modelId;
    const actualModel =
      modelId === 'aliyun-video'
        ? this.config.variants?.[0]?.id || 'wan2.7-i2v'
        : modelId;

    try {
      const body = this.transformRequest(request);
      const baseUrl =
        this.variantBaseUrlMap.get(actualModel) || this.config.baseUrl!;

      const response = await this.fetchWithTimeout(
        `${baseUrl}/services/aigc/video-generation/video-synthesis`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
            'X-DashScope-Async': 'enable',
          },
          body: JSON.stringify(body),
          timeout: request.options?.timeout || 30000,
        },
      );

      if (!response.ok) {
        await this.handleHttpError(response);
      }

      const rawData = await response.json();
      const taskId = rawData.output?.task_id;

      return this.buildSuccessResponse(
        {
          taskId,
          status: TaskStatus.PENDING,
        },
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
        `Aliyun Video提交失败: ${sanitizeErrorMessage(err.message)}`,
        'ALIYUN_VIDEO_ERROR',
        500,
        true,
      );
    }
  }

  async query(taskId: string, modelId?: string): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const actualModelId = modelId || 'wan2.7-i2v';

    try {
      const queryUrl = this.buildQueryUrl(actualModelId, taskId);

      const response = await this.fetchWithTimeout(queryUrl, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        timeout: 10000,
      });

      if (!response.ok) {
        await this.handleHttpError(response);
      }

      const rawData = await response.json();
      return this.transformResponse(rawData, {
        modelId: actualModelId,
        processingTime: Date.now() - startTime,
      });
    } catch (error) {
      const err = error as Error;
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `查询任务失败: ${sanitizeErrorMessage(err.message)}`,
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
      request.modelId === 'aliyun-video'
        ? this.config.variants?.[0]?.id || 'wan2.7-i2v'
        : request.modelId;

    // 从 variant 配置动态读取能力支持
    const variantSupports = this.variantSupportsMap.get(actualModel);
    const supportsTextToVideo = !!variantSupports?.text_to_video;
    const supportsReferenceImage = !!variantSupports?.reference_image;
    const supportsReferenceVideo = !!variantSupports?.reference_video;
    const supportsReferenceVoice = !!variantSupports?.reference_voice;
    const supportsFirstFrame = !!variantSupports?.first_frame;
    const supportsLastFrame = !!variantSupports?.last_frame;
    const supportsDrivingAudio = !!variantSupports?.driving_audio;
    const mediaMaxCount =
      variantSupports?.media_max_count !== undefined
        ? Number(variantSupports.media_max_count)
        : undefined;

    const isHappyHorse = variantSupports?.modelFamily === 'happyhorse';
    const isHappyHorseI2V = isHappyHorse && supportsFirstFrame;
    const isHappyHorseR2V = isHappyHorse && supportsReferenceImage;
    // wan3.0 全能参考（All-in-One）：有 media 输入时仍需写入 media 数组（自动路由任务类型）
    const supportsMultimodal = variantSupports?.multimodal === true;
    // wan3.0 音频参考格式：音频作为独立 media 项（type=reference_audio），而非 reference_voice 绑定字段
    const audioAsMedia = variantSupports?.audio_as_media === true;

    // 构建 input
    const requestInput: Record<string, any> = {};
    const requestParams: Record<string, any> = {};

    if (input.text || params.prompt) {
      let prompt = input.text || params.prompt;
      // 清理前端残留的 HTML 标签（role/scene/portrait/img）
      prompt = prompt
        .replace(/@<role\s+[^>]*>([^<]*)(?:<img[^>]*>)?<\/role>/gi, '$1')
        .replace(/#<scene\s+[^>]*>([^<]*)(?:<img[^>]*>)?<\/scene>/gi, '$1')
        .replace(
          /@<portrait\s+[^>]*>([^<]*)(?:<img[^>]*>)?<\/portrait>/gi,
          '$1',
        )
        .replace(/<img[^>]*>/gi, '')
        .replace(/<\/?[a-z][^>]*>/gi, '');
      // 应用厂商提示词转换
      const transformer = PromptTransformerFactory.getTransformer(
        this.config.modelId,
      );
      if (transformer) {
        prompt = transformer.transform(prompt, {
          taskType: 'video',
          modelId: actualModel,
          supports: variantSupports,
        });
      }
      requestInput.prompt = prompt;
    }

    // 媒体处理
    const media: any[] = [];

    // 音频映射：图片/视频 URL -> 音频 URL（供 wan2.7-r2v 绑定 reference_voice 用）
    const referenceAudioMap: Record<string, string> =
      params.referenceAudioMap || {};

    if (input.firstFrameUrl) {
      // HappyHorse r2v 用 reference_image，其余模型统一用 first_frame
      const mediaType = isHappyHorseR2V ? 'reference_image' : 'first_frame';
      media.push({ type: mediaType, url: input.firstFrameUrl });
    }
    if (input.lastFrameUrl && supportsLastFrame) {
      media.push({ type: 'last_frame', url: input.lastFrameUrl });
    }
    if (input.referenceImageUrls?.length) {
      for (const url of input.referenceImageUrls) {
        if (supportsReferenceImage) {
          const mediaItem: any = { type: 'reference_image', url };
          // 支持为每个 reference_image 绑定 reference_voice（音色参考）
          if (supportsReferenceVoice && referenceAudioMap[url]) {
            mediaItem.reference_voice = referenceAudioMap[url];
          }
          media.push(mediaItem);
        } else if (supportsFirstFrame && media.length === 0) {
          // 模型不支持 reference_image 但支持 first_frame：仅取第一张作为首帧，忽略其余
          media.push({ type: 'first_frame', url });
        }
        // 不支持 reference_image 也不支持 first_frame 的模型直接忽略参考图
      }
    }
    if (input.referenceVideoUrls?.length) {
      for (const url of input.referenceVideoUrls) {
        if (supportsReferenceVideo) {
          const mediaItem: any = { type: 'reference_video', url };
          // 支持为每个 reference_video 绑定 reference_voice（音色参考）
          if (supportsReferenceVoice && referenceAudioMap[url]) {
            mediaItem.reference_voice = referenceAudioMap[url];
          }
          media.push(mediaItem);
        }
      }
    }
    if (input.referenceAudioUrls?.length) {
      if (audioAsMedia) {
        // wan3.0 全模态参考：音频作为独立 media 项（reference_audio，官方上限 5 段）
        for (const url of input.referenceAudioUrls.slice(0, 5)) {
          media.push({ type: 'reference_audio', url });
        }
      } else if (supportsReferenceVoice) {
        // 通过 reference_voice 绑定到对应 media 项上
        // 若 referenceAudioMap 未提供或匹配失败，将第一个音频作为 fallback 绑定到首个 reference_image/reference_video
        const unboundAudioUrls = input.referenceAudioUrls.filter(
          (audioUrl) => !media.some((m: any) => m.reference_voice === audioUrl),
        );
        for (const mediaItem of media) {
          if (unboundAudioUrls.length === 0) break;
          if (
            (mediaItem.type === 'reference_image' ||
              mediaItem.type === 'reference_video') &&
            !mediaItem.reference_voice
          ) {
            mediaItem.reference_voice = unboundAudioUrls.shift();
          }
        }
      } else if (supportsDrivingAudio) {
        media.push({ type: 'driving_audio', url: input.referenceAudioUrls[0] });
      }
    }

    // 对 media 数组做数量限制截断（如 wan2.7-r2v 要求 media 最多 5 项）
    if (
      mediaMaxCount !== undefined &&
      mediaMaxCount > 0 &&
      media.length > mediaMaxCount
    ) {
      // 优先保留有 reference_voice 绑定的项
      const sorted = [...media].sort((a, b) => {
        const aHasVoice = a.reference_voice ? 1 : 0;
        const bHasVoice = b.reference_voice ? 1 : 0;
        return bHasVoice - aHasVoice;
      });
      const truncated = sorted.slice(0, mediaMaxCount);
      this.logger.warn(
        `[AliyunVideoAdapter] media 数组超限 model=${actualModel}, 原始=${media.length}项, 截断后=${truncated.length}项, max=${mediaMaxCount}`,
      );
      media.length = 0;
      media.push(...truncated);
    }

    if (media.length > 0 && (!supportsTextToVideo || supportsMultimodal)) {
      requestInput.media = media;
    }

    // 图生视频/参考生视频模型不支持纯文生视频，必须有 media 输入；
    // 缺图时直接抛错，避免无效请求发到阿里云才报 "Field required: input.media"
    if (!supportsTextToVideo && media.length === 0) {
      throw new ModelException(
        `模型 ${actualModel} 为图生视频模型，请上传参考图或首帧图后再生成`,
        'ALIYUN_VIDEO_MISSING_MEDIA',
        400,
        false,
      );
    }

    // 音频URL（t2v）：wan3.0（audio_as_media）官方无 audio_url 参数，音频已作为 reference_audio media 项传入
    if (supportsTextToVideo && !audioAsMedia && input.referenceAudioUrls?.length) {
      requestInput.audio_url = input.referenceAudioUrls[0];
    }

    // 参数
    if (params.negativePrompt && !isHappyHorse)
      requestInput.negative_prompt = params.negativePrompt;

    // resolution / size
    // 阿里云要求 resolution 为大写 '720P' / '1080P'，前端视频统一传小写 '720p'，需归一化
    // 支持档位从 variant.supports.supported_resolutions 读取（如 wan3.0 含 480P），
    // 未声明时保持原默认 ['720P','1080P']，旧模型行为不变
    const supportedResolutions: string[] = Array.isArray(
      variantSupports?.supported_resolutions,
    )
      ? (variantSupports.supported_resolutions as string[]).map((r) =>
          String(r).toUpperCase(),
        )
      : ['720P', '1080P'];
    const rawResolution = (params.resolution || '720P') as string;
    const normalizedResolution = rawResolution.toUpperCase();
    requestParams.resolution = supportedResolutions.includes(
      normalizedResolution,
    )
      ? normalizedResolution
      : supportedResolutions[0];

    if (params.ratio) {
      requestParams.ratio = params.ratio;
    }

    requestParams.duration = params.duration || 5;
    if (!isHappyHorse) {
      requestParams.prompt_extend =
        params.promptExtend !== undefined ? Boolean(params.promptExtend) : true;
    }
    requestParams.watermark =
      params.watermark !== undefined ? Boolean(params.watermark) : false;

    // wan3.0 有声视频开关（官方 audio 参数默认 true：原生输出台词/BGM/音效）
    if (variantSupports?.audio_switch && params.generateAudio !== undefined) {
      requestParams.audio = Boolean(params.generateAudio);
    }

    if (params.seed !== undefined) requestParams.seed = params.seed;

    return {
      model: actualModel,
      input: requestInput,
      parameters: requestParams,
    };
  }

  transformResponse(
    rawResponse: any,
    metadata?: { modelId: string; processingTime: number },
  ): UnifiedModelResponse {
    const output = rawResponse.output || {};
    const status = (output.task_status || 'unknown').toLowerCase();
    const isSucceeded = status === 'succeeded';
    const isFailed = status === 'failed';

    const normalizedStatus = isSucceeded
      ? TaskStatus.COMPLETED
      : isFailed
        ? TaskStatus.FAILED
        : TaskStatus.RUNNING;

    return this.buildSuccessResponse(
      {
        status: normalizedStatus,
        urls: isSucceeded ? this.extractVideoUrls(output) : undefined,
        taskId: output.task_id,
        extra: {
          requestId: rawResponse.request_id,
          taskStatus: output.task_status,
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

  private extractVideoUrls(output: any): string[] {
    const urls: string[] = [];
    // 阿里云可能返回 video_urls 数组（多个视频）或 video_url 单个
    if (output.video_urls && Array.isArray(output.video_urls)) {
      urls.push(
        ...output.video_urls.filter(
          (url: any) => typeof url === 'string' && url.length > 0,
        ),
      );
    }
    if (typeof output.video_url === 'string' && output.video_url.length > 0) {
      urls.push(output.video_url);
    }
    // 去重
    return [...new Set(urls)];
  }

  private buildQueryUrl(modelId: string, taskId: string): string {
    const asyncConfig = this.variantAsyncConfigMap.get(modelId);
    if (asyncConfig) {
      const path = asyncConfig.taskQueryPath.replace('{taskId}', taskId);
      return `${asyncConfig.taskQueryUrl}${path}`;
    }
    const baseUrl = this.variantBaseUrlMap.get(modelId) || this.config.baseUrl!;
    return `${baseUrl}/tasks/${taskId}`;
  }

  private resolutionToSize(resolution: string, ratio?: string): string {
    const sizeMap: Record<string, Record<string, string>> = {
      '720P': {
        '16:9': '1280*720',
        '9:16': '720*1280',
        '1:1': '960*960',
        '4:3': '1088*832',
        '3:4': '832*1088',
      },
      '1080P': {
        '16:9': '1920*1080',
        '9:16': '1080*1920',
        '1:1': '1440*1440',
        '4:3': '1632*1248',
        '3:4': '1248*1632',
      },
    };
    const ratioKey = ratio || '16:9';
    const resKey = resolution === '720P' ? '720P' : '1080P';
    return sizeMap[resKey]?.[ratioKey] || '1920*1080';
  }

  /** 预览用：获取模型 API 基地址 */
  getApiBaseUrl(modelId: string): string {
    return (
      this.variantBaseUrlMap.get(modelId) ||
      this.config.baseUrl ||
      'https://dashscope.aliyuncs.com/api/v1'
    );
  }

  /** 预览用：获取 API 文档地址，取首个变体的文档链接 */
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
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey.substring(0, 4)}****${apiKey.substring(apiKey.length - 4)}`,
      'X-DashScope-Async': 'enable',
    };
  }

  /** 预览用：构建请求体 */
  buildPreviewBody(mode: string, params: Record<string, any>): any {
    const request: UnifiedModelRequest = {
      modelId: params.modelId,
      taskType: 'video',
      operation: mode as any,
      input: {
        text: params.prompt || params.videoPrompt,
        firstFrameUrl: params.firstFrameUrl,
        lastFrameUrl: params.lastFrameUrl,
        referenceImageUrls: params.referenceImageUrls,
        referenceVideoUrls: params.referenceVideos,
        referenceAudioUrls: params.referenceAudios,
      },
      parameters: {
        duration: params.duration || 5,
        ratio: params.ratio,
        resolution: params.resolution,
        seed: params.seed,
        generateAudio: params.generateAudio,
        referenceAudioMap: params.referenceAudioMap,
      },
    };
    return this.transformRequest(request);
  }
}
