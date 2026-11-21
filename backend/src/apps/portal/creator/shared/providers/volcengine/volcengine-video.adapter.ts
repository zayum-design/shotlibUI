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
  AsyncTaskFailedException,
} from '@/shared/ai/domain/exceptions/model.exception';
import { VolcEngineErrorParser } from './error-parser';
import { PromptTransformerFactory } from '@/shared/ai/domain/prompt-transformer/prompt-transformer.factory';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';

/**
 * 火山引擎视频模型适配器
 */
@Injectable()
export class VolcEngineVideoAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'volcengine-video',
    modelName: '即梦视频',
    modelType: 'video',
    capabilities: [
      ModelCapability.VIDEO_GENERATION,
      ModelCapability.ASYNC_TASK,
    ],
    isAsync: true,
    pollingMode: PollingMode.CLIENT_SIDE,
    enabled: true,
    apiKeyEnv: 'VOLCENGINE_API_KEY',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
  };

  private apiKey: string = '';
  private variantBaseUrlMap = new Map<string, string>();
  private variantSupportsMap = new Map<string, Record<string, any>>();

  protected createErrorParser(): VolcEngineErrorParser {
    return new VolcEngineErrorParser();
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
        'volcengine',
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
        'volcengine',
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
        'volcengine',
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
      this.logger.log(
        `[VolcEngineVideoAdapter] 加载模型配置: ${effectivePath}`,
      );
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
        `[VolcEngineVideoAdapter] 已加载 ${variants.length} 个视频变体`,
      );
      this.config.apiKeyEnv =
        modelConfig.config?.apiKeyEnv || this.config.apiKeyEnv;
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl = firstVariant?.apiDocUrl || this.config.apiDocUrl;
    } else {
      this.logger.warn('[VolcEngineVideoAdapter] 未找到 model.json');
    }

    if (!this.apiKey) {
      this.logger.warn('[VolcEngineVideoAdapter] API密钥未配置');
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
    const actualModel =
      modelId === 'volcengine-video'
        ? this.config.variants?.[0]?.id || 'doubao-seedance-2-0-260128'
        : modelId;

    try {
      const body = this.transformRequest(request);
      this.logger.debug(
        `[VolcEngineVideoAdapter] submit body: ${JSON.stringify(body)}`,
      );
      const baseUrl =
        this.variantBaseUrlMap.get(modelId) || this.config.baseUrl!;

      const response = await this.fetchWithTimeout(
        `${baseUrl}/contents/generations/tasks`,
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

      if (!response.ok) {
        await this.handleHttpError(response);
      }

      const rawData = await response.json();
      this.handleBusinessError(rawData);

      const taskId = rawData.id;
      if (!taskId) {
        this.logger.error(
          `[VolcEngineVideoAdapter] API 未返回 taskId, rawData: ${JSON.stringify(rawData)}`,
        );
        throw new ModelException(
          'VolcEngine Video API未返回任务ID，请检查模型权限或请求参数',
          'NO_TASK_ID',
          500,
          true,
        );
      }

      this.logger.log(
        `[VolcEngineVideoAdapter] submit success, taskId: ${taskId}, model: ${actualModel}`,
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
          request.options?.timeout || 30000,
        );
      }
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `VolcEngine Video提交失败: ${sanitizeErrorMessage(error?.message || '未知错误')}`,
        'VOLCENGINE_VIDEO_ERROR',
        500,
        true,
      );
    }
  }

  async query(taskId: string, modelId?: string): Promise<UnifiedModelResponse> {
    const startTime = Date.now();
    const actualModelId = modelId || 'doubao-seedance-2-0-260128';
    const baseUrl =
      this.variantBaseUrlMap.get(actualModelId) || this.config.baseUrl!;

    try {
      const response = await this.fetchWithTimeout(
        `${baseUrl}/contents/generations/tasks/${taskId}`,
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

  /**
   * 净化提示词：
   * 1. 移除HTML标签但保留文本内容
   * 2. 移除 [图N] 占位符标记
   * 3. 移除音频参考、面部特征/装束/五官锁定等技术描述
   * 4. 清理多余空白
   */
  private sanitizePrompt(prompt: string): string {
    if (!prompt) return '';

    // 移除HTML标签但保留其中的文本内容
    let result = prompt
      .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
      .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '');

    // 首先处理带 img 的自定义标签（如 @<role>名字<img src="..."></role>）
    // 保留标签内的文本内容，移除 img 标签
    result = result
      // 处理带 img 的 role 标签：保留名字，移除 img
      .replace(/@<role\s+[^>]*>([^<]*)(?:<img[^>]*>)?<\/role>/gi, '$1')
      // 处理带 img 的 scene 标签：保留场景名，移除 img
      .replace(/#<scene\s+[^>]*>([^<]*)(?:<img[^>]*>)?<\/scene>/gi, '$1')
      // 处理带 img 的 portrait 标签：保留形象照名称，移除 img
      .replace(/@<portrait\s+[^>]*>([^<]*)(?:<img[^>]*>)?<\/portrait>/gi, '$1')
      // 处理不带 img 的 role 标签
      .replace(/@<role\s+[^>]*>([^<]*)<\/role>/gi, '$1')
      // 处理不带 img 的 scene 标签
      .replace(/#<scene\s+[^>]*>([^<]*)<\/scene>/gi, '$1')
      // 处理不带 img 的 portrait 标签
      .replace(/@<portrait\s+[^>]*>([^<]*)<\/portrait>/gi, '$1')
      // 移除残留的 img 标签
      .replace(/<img[^>]*>/gi, '')
      // 移除其他HTML标签
      .replace(/<\/?[a-z][^>]*>/gi, '')
      .replace(/on\w+\s*=/gi, 'data-blocked=')
      .replace(/javascript:/gi, 'blocked:');

    // 移除音频参考描述（如"音频参考：参考音频1中的音色"）
    result = result.replace(/，?音频参考：参考音频\d+中的音色/g, '');
    result = result.replace(/\(音频参考：参考音频\d+中的音色\)/g, '');
    result = result.replace(/（音频参考：参考音频\d+中的音色）/g, '');

    // 移除技术描述性短语（面部特征/装束/五官锁定等）
    result = result.replace(/全程面部特征严格参考[^，。；！？\n]*，?/g, '');
    result = result.replace(/全程保持人物ID一致，?/g, '');
    result = result.replace(/装束参照[^，。；！？\n]*，?/g, '');
    result = result.replace(/五官锁定，禁止修改五官妆容，?/g, '');

    // 清理角色括号内可能遗留的空括号、多余标点
    result = result.replace(/（\s*，*\s*）/g, '');
    result = result.replace(/（([^（）]*?)\s*，\s*）/g, '（$1）');
    result = result.replace(/（\s*，/g, '（');
    result = result.replace(/，\s*）/g, '）');

    // 清理多余空白和换行
    result = result
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    return result;
  }

  transformRequest(request: UnifiedModelRequest): any {
    const input = request.input;
    const params = request.parameters || {};
    const actualModel =
      request.modelId === 'volcengine-video'
        ? this.config.variants?.[0]?.id || 'doubao-seedance-2-0-260128'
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

    // 文本提示（清理HTML标签 + 厂商预处理）
    const rawText = input.text || params.prompt;
    if (rawText) {
      let sanitizedText = this.sanitizePrompt(rawText);
      // 应用厂商提示词转换
      const transformer = PromptTransformerFactory.getTransformer(
        this.config.modelId,
      );
      if (transformer) {
        sanitizedText = transformer.transform(sanitizedText, {
          taskType: 'video',
          modelId: actualModel,
        });
      }

      // 根据首帧/尾帧添加引导语
      // 仅在全能参考生成模式（references_to_video）下添加，首尾帧模式（frames_to_video）下不添加
      // content 数组中图片顺序：first_frame → last_frame → reference_image → ...
      // 对应自然语言中的 图片1、图片2...
      const isReferencesToVideo = request.operation === 'references_to_video';
      let imageIndex = 1;
      const guidanceParts: string[] = [];

      if (isReferencesToVideo && input.firstFrameUrl) {
        guidanceParts.push(`首帧为图片${imageIndex}`);
        imageIndex++;
      }
      if (isReferencesToVideo && input.lastFrameUrl) {
        guidanceParts.push(`尾帧为图片${imageIndex}`);
        imageIndex++;
      }

      if (guidanceParts.length > 0) {
        // 引导语放在提示词开头
        sanitizedText = `${guidanceParts.join('，')}，${sanitizedText}`;
      }

      content.push({ type: 'text', text: sanitizedText });
    }

    // 首帧/尾帧
    if (input.firstFrameUrl && input.lastFrameUrl) {
      content.push(
        {
          type: 'image_url',
          image_url: { url: input.firstFrameUrl },
          role: 'first_frame',
        },
        {
          type: 'image_url',
          image_url: { url: input.lastFrameUrl },
          role: 'last_frame',
        },
      );
    } else if (input.firstFrameUrl) {
      content.push({
        type: 'image_url',
        image_url: { url: input.firstFrameUrl },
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
    if (
      referenceVideoUrls?.length &&
      this.supportsParameter(actualModel, 'reference_video')
    ) {
      for (const url of referenceVideoUrls) {
        content.push({
          type: 'video_url',
          video_url: { url },
          role: 'reference_video',
        });
      }
    }

    // 参考音频
    if (
      referenceAudioUrls?.length &&
      this.supportsParameter(actualModel, 'reference_audio')
    ) {
      const audioTotalMax =
        variantSupports?.reference_audio_duration?.total_max;
      if (audioTotalMax !== undefined && referenceAudioUrls.length > 1) {
        this.logger.warn(
          `[VolcEngineVideoAdapter] 传入 ${referenceAudioUrls.length} 个参考音频，模型 ${actualModel} 要求音频总时长 ≤ ${audioTotalMax} 秒，请确保各音频时长之和不超过限制`,
        );
      }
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

    // 画面比例：**首尾帧模式(frames_to_video)不下发 ratio**。
    //
    // 火山引擎在「首帧 / 首尾帧」模式下**输出比例跟随首帧图**（平台原话：
    //   "For first-frame or first-last-frame generation,
    //    the output ratio follows the first-frame image."），
    // 此时再传 ratio 会被判非法（实测 400：
    //   "the parameter ratio specified in the request is not valid"
    //  → 中文提示「当前模型不支持该画面比例，请切换其他比例后重试」），
    // 而报错文案又让用户去「切换比例」——首帧图本来就是按项目比例生成的，
    // 切比例解决不了（正确解法是不传 ratio，让平台跟首帧图）。
    //
    // 全能参考(references_to_video)/文生视频(text_to_video)没有首帧图，
    // 比例必须显式下发 ⇒ 保持原样。
    const isFramesToVideo = request.operation === 'frames_to_video';
    if (params.ratio && !isFramesToVideo) {
      body.ratio = params.ratio;
    } else if (isFramesToVideo && params.ratio) {
      this.logger.log(
        `[VolcEngineVideoAdapter] 首尾帧模式不传 ratio(输出比例跟随首帧图): model=${actualModel} 传入ratio=${params.ratio}`,
      );
    }
    if (params.duration) body.duration = params.duration;
    if (params.generateAudio !== undefined)
      body.generate_audio = params.generateAudio;
    if (params.resolution && this.supportsParameter(actualModel, 'resolution'))
      body.resolution = params.resolution;
    if (
      params.seed !== undefined &&
      this.supportsParameter(actualModel, 'seed')
    )
      body.seed = params.seed;
    if (params.watermark !== undefined) body.watermark = params.watermark;
    // human_face_mode 仅部分模型支持（Seedance 2.5 不支持，传入会报 InvalidParameter），
    // 是否下发由 model.json 各变体的 supports.human_face_mode 控制；
    // 默认值：未指定时使用 'inpainting'（人像保护模式）
    if (this.supportsParameter(actualModel, 'human_face_mode')) {
      body.human_face_mode = params.humanFaceMode ?? 'inpainting';
    }

    this.logger.debug(
      `[VolcEngineVideoAdapter] transformRequest result: content.length=${content.length}, hasAudio=${content.some((c: any) => c.type === 'audio_url')}, hasImage=${content.some((c: any) => c.type === 'image_url')}`,
    );
    return body;
  }

  buildPreviewBody(mode: string, params: Record<string, any>): any {
    this.logger.debug(
      `[VolcEngineVideoAdapter] buildPreviewBody params: referenceImageUrls.length=${params.referenceImageUrls?.length}, referenceAudios.length=${params.referenceAudios?.length || params.referenceAudioUrls?.length}, modelId=${params.modelId}`,
    );
    const request: UnifiedModelRequest = {
      modelId: params.modelId || this.config.modelId,
      taskType: 'video',
      operation: (mode as any) || 'references_to_video',
      input: {
        text: params.prompt || params.videoPrompt,
        referenceImageUrls: params.referenceImageUrls,
        firstFrameUrl: params.firstFrameUrl,
        lastFrameUrl: params.lastFrameUrl,
        referenceVideoUrls: params.referenceVideos || params.referenceVideoUrls,
        referenceAudioUrls: params.referenceAudios || params.referenceAudioUrls,
      },
      parameters: {
        ratio: params.ratio,
        duration: params.duration,
        generateAudio: params.generateAudio,
        resolution: params.resolution,
        seed: params.seed,
        watermark: params.watermark,
        humanFaceMode: params.humanFaceMode,
      },
    };
    return this.transformRequest(request);
  }

  transformResponse(
    rawResponse: any,
    metadata?: { modelId: string; processingTime: number },
  ): UnifiedModelResponse {
    const status = rawResponse.status;
    const isSucceeded = status === 'succeeded';
    const isFailed = status === 'failed';

    const normalizedStatus = isSucceeded
      ? TaskStatus.COMPLETED
      : isFailed
        ? TaskStatus.FAILED
        : TaskStatus.RUNNING;

    const usage = rawResponse.usage;
    const tokens = usage
      ? {
          prompt: usage.prompt_tokens,
          completion: usage.completion_tokens,
          total: usage.total_tokens,
        }
      : undefined;

    return this.buildSuccessResponse(
      {
        status: normalizedStatus,
        urls: isSucceeded
          ? [rawResponse.content?.video_url].filter(Boolean)
          : undefined,
        taskId: rawResponse.id,
        extra: {
          lastFrameUrl: rawResponse.content?.last_frame_url,
          error: rawResponse.error,
        },
      },
      {
        modelId: metadata?.modelId || this.config.modelId,
        processingTime: metadata?.processingTime || 0,
        tokens,
        rawResponse,
      },
    );
  }

  private supportsParameter(modelId: string, parameter: string): boolean {
    const supports = this.variantSupportsMap.get(modelId);
    if (!supports) return true;
    return supports[parameter] === true;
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
      `[VolcEngineVideoAdapter] ${typeLabel} 数量超限 model=${modelId}, 原始=${urls.length}项, 截断后=${maxCount}项`,
    );
    return urls.slice(0, maxCount);
  }
}
