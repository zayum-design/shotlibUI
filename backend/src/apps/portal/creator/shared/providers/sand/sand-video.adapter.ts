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
import { SandErrorParser } from './sand-error.parser';
import { sanitizeErrorMessage } from '@core/common/utils/sanitize-error.util';
import { fetchAssetBuffer } from '@/shared/upload/asset-fetch.util';

/**
 * Sand AI 视频模型适配器（Magi 系列，当前 magi-2）
 * API 文档: https://platform.sand.ai/docs/ark-generations/
 *
 * 经 Sand 官方 Volcengine Ark 兼容协议接入（与 Native v2 相比多了
 * first_frame/last_frame 角色，覆盖本平台首尾帧图生视频主链路）：
 * - 提交: POST /compatible/ark/api/v3/contents/generations/tasks → 200 {id}
 * - 轮询: GET  /compatible/ark/api/v3/contents/generations/tasks/{id}
 *   status: queued/running → 继续；succeeded → content.video_url（短命地址，
 *   60 分钟过期，公共层 video-processing.service 会经 AiAssetProxyService 转存）；
 *   failed/cancelled/expired → 终态失败
 * - 参考素材: 先经 POST /v1/assets(multipart) 上传得数值 id，
 *   再以 asset://<id>(十进制字符串) 引用——不依赖本站 URL 对 Sand 公网可达
 *
 * 限制（2026-11 文档口径）：时长 4~30 秒整数、比例枚举 6 种、分辨率仅 1080p、
 * 参考图≤10/参考视频≤5(各 2~30s 且合计≤30s)/参考音频≤5(合计≤30s)、
 * 提示词≤15000 字符、首尾帧请求不得混入通用参考素材。
 */
@Injectable()
export class SandVideoAdapter extends BaseAdapter {
  readonly config: AdapterConfig = {
    modelId: 'sand-video',
    modelName: 'Sand 视频',
    modelType: 'video',
    capabilities: [
      ModelCapability.VIDEO_GENERATION,
      ModelCapability.ASYNC_TASK,
    ],
    isAsync: true,
    pollingMode: PollingMode.CLIENT_SIDE,
    enabled: true,
    apiKeyEnv: 'SAND_API_KEY',
    baseUrl: 'https://api.sand.ai',
  };

  /** Ark 兼容协议路径前缀 */
  private static readonly ARK_BASE_PATH =
    '/compatible/ark/api/v3/contents/generations/tasks';

  /** ratio 合法枚举（Ark 兼容协议） */
  private static readonly RATIOS = [
    '21:9',
    '16:9',
    '4:3',
    '1:1',
    '3:4',
    '9:16',
  ];

  /** 时长范围（秒，闭区间，Ark 兼容协议） */
  private static readonly DURATION_MIN = 4;
  private static readonly DURATION_MAX = 30;

  /** 提示词上限（Unicode code points） */
  private static readonly PROMPT_MAX_CHARS = 15000;

  /** 参考素材数量上限 */
  private static readonly REF_IMAGE_MAX = 10;
  private static readonly REF_VIDEO_MAX = 5;
  private static readonly REF_AUDIO_MAX = 5;

  /** 素材大小上限（字节，厂商文档口径：图片 <30MB / 视频 ≤200MB / 音频 ≤15MB） */
  private static readonly MEDIA_MAX_BYTES: Record<string, number> = {
    image: 30_000_000,
    video: 200_000_000,
    audio: 15_000_000,
  };

  private variantBaseUrlMap = new Map<string, string>();
  private variantSupportsMap = new Map<string, Record<string, any>>();

  protected createErrorParser(): SandErrorParser {
    return new SandErrorParser();
  }

  protected async doInitialize(): Promise<void> {
    // 尝试多个可能的路径（编译输出、源码目录），取 mtime 最新者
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
        'sand',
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
        'sand',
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
      this.logger.log(`[SandVideoAdapter] 加载模型配置: ${effectivePath}`);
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
        `[SandVideoAdapter] 已加载 ${variants.length} 个视频变体`,
      );
      this.config.apiKeyEnv =
        modelConfig.config?.apiKeyEnv || this.config.apiKeyEnv;
      const firstVariant = this.config.variants?.[0];
      this.config.apiDocUrl =
        firstVariant?.apiDocUrl ||
        modelConfig.apiDocUrl ||
        this.config.apiDocUrl;
    } else {
      this.logger.warn('[SandVideoAdapter] 未找到 model.json');
    }

    if (this.disableIfNoEnvApiKey()) {
      this.logger.warn('[SandVideoAdapter] API密钥未配置');
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    if (!this.config.enabled || !this.hasApiKeyForHealthCheck())
      return HealthStatus.UNHEALTHY;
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
      // 1. 同步构建请求体（媒体字段暂放原始 URL）
      const body = this.transformRequest(request);
      // 2. 参考素材上传 /v1/assets，替换为 asset://<id> 引用
      await this.uploadBodyAssets(body);
      this.logger.debug(
        `[SandVideoAdapter] submit body: ${JSON.stringify(body)}`,
      );
      const baseUrl =
        this.variantBaseUrlMap.get(modelId) || this.config.baseUrl!;

      const response = await this.fetchWithTimeout(
        `${baseUrl}${SandVideoAdapter.ARK_BASE_PATH}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(body),
          timeout: request.options?.timeout || 120000,
        },
      );

      if (!response.ok) {
        await this.handleHttpError(response);
      }

      const rawData = await response.json();
      this.handleBusinessError(rawData);

      const taskId = rawData?.id;
      if (!taskId) {
        this.logger.error(
          `[SandVideoAdapter] API 未返回任务 id, rawData: ${JSON.stringify(rawData)}`,
        );
        throw new ModelException(
          'Sand API 未返回任务 ID，请检查模型权限或请求参数',
          'NO_TASK_ID',
          500,
          true,
        );
      }

      this.logger.log(
        `[SandVideoAdapter] submit success, taskId: ${taskId}, model: ${body.model}`,
      );

      return this.buildSuccessResponse(
        {
          taskId: String(taskId),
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
          request.options?.timeout || 120000,
        );
      }
      if (error instanceof ModelException) throw error;
      throw new ModelException(
        `Sand 视频提交失败: ${sanitizeErrorMessage(error?.message || '未知错误')}`,
        'SAND_VIDEO_ERROR',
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
        `${baseUrl}${SandVideoAdapter.ARK_BASE_PATH}/${encodeURIComponent(taskId)}`,
        {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          timeout: 15000,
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
   * 统一请求 → Ark 兼容请求体（同步：参数映射与结构组装）
   * 媒体字段此处放原始 URL，由 submit 阶段的 uploadBodyAssets 上传后替换为 asset:// 引用
   */
  transformRequest(request: UnifiedModelRequest): any {
    const input = request.input;
    const params = request.parameters || {};
    const actualModel =
      request.modelId === 'sand-video'
        ? this.config.variants?.[0]?.id || 'magi-2'
        : request.modelId;

    const variantSupports = this.variantSupportsMap.get(actualModel);

    // 文本提示（最多一条非空白 text），清理前端残留的 HTML 标签（role/scene/portrait/img）
    const rawText = input.text || params.prompt;
    let prompt = '';
    if (rawText) {
      prompt = rawText
        .replace(/@<role\s+[^>]*>([^<]*)(?:<img[^>]*>)?<\/role>/gi, '$1')
        .replace(/#<scene\s+[^>]*>([^<]*)(?:<img[^>]*>)?<\/scene>/gi, '$1')
        .replace(
          /@<portrait\s+[^>]*>([^<]*)(?:<img[^>]*>)?<\/portrait>/gi,
          '$1',
        )
        .replace(/<img[^>]*>/gi, '')
        .replace(/<\/?[a-z][^>]*>/gi, '')
        .trim();

      const maxChars =
        variantSupports?.prompt_max_chars ?? SandVideoAdapter.PROMPT_MAX_CHARS;
      if (prompt.length > maxChars) {
        this.logger.warn(
          `[SandVideoAdapter] 提示词超长 model=${actualModel}, ${prompt.length}字符, 截断至${maxChars}字符`,
        );
        prompt = prompt.slice(0, maxChars);
      }
    }

    const content: any[] = [];

    if (prompt) {
      content.push({ type: 'text', text: prompt });
    }

    const hasFrameInput = !!(input.firstFrameUrl || input.lastFrameUrl);
    if (hasFrameInput) {
      // 首尾帧模式：厂商协议规定帧请求不得混入通用参考素材（图/视频/音频），
      // 存在时丢弃并记录告警（与 MiniMax r2va 混合语义不同，属厂商协议约束）
      const droppedRefs =
        (input.referenceImageUrls?.length || 0) +
        (input.referenceVideoUrls?.length || 0) +
        (input.referenceAudioUrls?.length || 0);
      if (droppedRefs > 0) {
        this.logger.warn(
          `[SandVideoAdapter] 帧请求不得混入通用参考素材, 已丢弃 ${droppedRefs} 项 model=${actualModel}`,
        );
      }
      if (input.firstFrameUrl) {
        content.push({
          type: 'image_url',
          role: 'first_frame',
          image_url: { url: input.firstFrameUrl },
        });
      }
      if (input.lastFrameUrl) {
        content.push({
          type: 'image_url',
          role: 'last_frame',
          image_url: { url: input.lastFrameUrl },
        });
      }
    } else {
      // 参考生成模式：参考图(≤10)/参考视频(≤5)/参考音频(≤5)
      const refImages = (input.referenceImageUrls || []).slice(
        0,
        variantSupports?.reference_image_max_count ??
          SandVideoAdapter.REF_IMAGE_MAX,
      );
      for (const url of refImages) {
        content.push({
          type: 'image_url',
          role: 'reference_image',
          image_url: { url },
        });
      }

      const refVideos = (input.referenceVideoUrls || []).slice(
        0,
        variantSupports?.reference_video_max_count ??
          SandVideoAdapter.REF_VIDEO_MAX,
      );
      for (const url of refVideos) {
        content.push({
          type: 'video_url',
          role: 'reference_video',
          video_url: { url },
        });
      }

      const refAudios = (input.referenceAudioUrls || []).slice(
        0,
        variantSupports?.reference_audio_max_count ??
          SandVideoAdapter.REF_AUDIO_MAX,
      );
      for (const url of refAudios) {
        content.push({
          type: 'audio_url',
          role: 'reference_audio',
          audio_url: { url },
        });
      }
    }

    const body: Record<string, any> = {
      model: actualModel,
      content,
    };

    // 时长：4~30 秒整数，越界收敛到范围内
    if (params.duration !== undefined && params.duration !== null) {
      const duration = Math.round(Number(params.duration));
      if (Number.isFinite(duration)) {
        body.duration = Math.min(
          SandVideoAdapter.DURATION_MAX,
          Math.max(SandVideoAdapter.DURATION_MIN, duration),
        );
      }
    }

    // 宽高比：枚举外的值收敛为 16:9
    const ratioRaw = (params.ratio as string) || '16:9';
    body.ratio = SandVideoAdapter.RATIOS.includes(ratioRaw)
      ? ratioRaw
      : '16:9';

    // 分辨率：当前仅支持 1080p
    body.resolution = '1080p';

    // seed：0~4294967295 固定种子；缺省/非法/-1 不传（厂商侧随机）
    const seedRaw = (params.seed ?? '').toString().trim();
    const seedNum = Number(seedRaw);
    if (
      seedRaw !== '' &&
      Number.isFinite(seedNum) &&
      seedNum >= 0 &&
      seedNum <= 4294967295
    ) {
      body.seed = Math.floor(seedNum);
    }

    // 音频轨道开关：frames 模式前端会传 generateAudio（boolean）；未传不下发（厂商默认 true）
    if (typeof params.generateAudio === 'boolean') {
      body.generate_audio = params.generateAudio;
    }

    this.logger.debug(
      `[SandVideoAdapter] transformRequest result: model=${actualModel}, content.length=${content.length}, hasFrame=${hasFrameInput}, ratio=${body.ratio}, duration=${body.duration ?? '缺省'}, seed=${body.seed ?? '随机'}, generate_audio=${body.generate_audio ?? '默认'}`,
    );
    return body;
  }

  transformResponse(
    rawResponse: any,
    metadata?: { modelId: string; processingTime: number },
  ): UnifiedModelResponse {
    const status = rawResponse?.status;
    const isSucceeded = status === 'succeeded';
    const isFailed =
      status === 'failed' || status === 'cancelled' || status === 'expired';

    const normalizedStatus = isSucceeded
      ? TaskStatus.COMPLETED
      : isFailed
        ? TaskStatus.FAILED
        : TaskStatus.RUNNING;

    const videoUrl = rawResponse?.content?.video_url;
    const errObj = rawResponse?.error;

    return this.buildSuccessResponse(
      {
        status: normalizedStatus,
        urls: isSucceeded && videoUrl ? [videoUrl] : undefined,
        taskId: rawResponse?.id,
        extra: {
          error:
            errObj?.code || errObj?.message
              ? `${errObj.code || 'UNKNOWN'}: ${errObj.message || '未知错误'}`
              : undefined,
        },
      },
      {
        modelId: metadata?.modelId || this.config.modelId,
        processingTime: metadata?.processingTime || 0,
        rawResponse,
      },
    );
  }

  // ---- 私有工具 ----

  /**
   * 遍历请求体 content，把媒体项的原始 URL 上传到 Sand /v1/assets
   * 并原地替换为 asset://<id> 引用
   */
  private async uploadBodyAssets(body: Record<string, any>): Promise<void> {
    const content = body?.content;
    if (!Array.isArray(content)) return;

    for (const item of content) {
      let kind: 'image' | 'video' | 'audio' | null = null;
      let mediaUrl = '';
      if (item.type === 'image_url') {
        kind = 'image';
        mediaUrl = item.image_url?.url || '';
      } else if (item.type === 'video_url') {
        kind = 'video';
        mediaUrl = item.video_url?.url || '';
      } else if (item.type === 'audio_url') {
        kind = 'audio';
        mediaUrl = item.audio_url?.url || '';
      }
      if (!kind || !mediaUrl || mediaUrl.startsWith('asset://')) continue;

      const refUrl = await this.uploadAssetToSand(
        mediaUrl,
        kind,
        item.role || kind,
      );
      if (item.type === 'image_url') item.image_url.url = refUrl;
      else if (item.type === 'video_url') item.video_url.url = refUrl;
      else item.audio_url.url = refUrl;
    }
  }

  /**
   * 下载素材并上传到 Sand /v1/assets，返回 asset://<id> 引用
   *
   * 为什么上传而不是直接传本站 URL：本站素材 URL（本地存储模式下的相对路径/
   * 内网地址）Sand 服务端无法访问；上传后以 asset:// 引用不依赖本站公网可达。
   * id 为 JSON number(int64)，直接 JSON.parse 可能丢精度——按文档要求以
   * 文本提取十进制数字串保真。
   */
  private async uploadAssetToSand(
    url: string,
    kind: 'image' | 'video' | 'audio',
    label: string,
  ): Promise<string> {
    const baseUrl = this.config.baseUrl!;
    const maxBytes = SandVideoAdapter.MEDIA_MAX_BYTES[kind];

    let buffer: Buffer;
    try {
      const ownBaseUrl = (process.env.UPLOAD_BASE_URL || '').trim();
      buffer = await fetchAssetBuffer(url, ownBaseUrl, {
        timeoutMs: 60000,
        maxSizeBytes: maxBytes,
      });
    } catch (error: any) {
      throw new ModelException(
        `参考素材(${label})获取失败: ${sanitizeErrorMessage(error?.message || '未知错误')}`,
        'SAND_ASSET_FETCH_FAILED',
        502,
        false,
      );
    }
    if (buffer.length > maxBytes) {
      throw new ModelException(
        `参考素材(${label})超过大小上限(${Math.round(maxBytes / 1024 / 1024)}MB)`,
        'SAND_ASSET_TOO_LARGE',
        400,
        false,
      );
    }

    const filename = `${label}${this.extensionFor(url, kind)}`;
    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(buffer)], {
        type: this.mimeFor(kind),
      }),
      filename,
    );

    const response = await this.fetchWithTimeout(`${baseUrl}/v1/assets`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: form,
      timeout: 120000,
    });

    if (!response.ok) {
      await this.handleHttpError(response);
    }

    // 无损提取 int64 id（十进制数字串）
    const bodyText = await response.text();
    const idMatch = bodyText.match(/"id"\s*:\s*(\d+)/);
    if (!idMatch) {
      this.logger.error(
        `[SandVideoAdapter] 素材上传未返回 id, label=${label}, body=${bodyText.slice(0, 400)}`,
      );
      throw new ModelException(
        'Sand 素材上传接口未返回资产 ID',
        'SAND_ASSET_NO_ID',
        500,
        true,
      );
    }
    const assetId = idMatch[1];
    this.logger.log(
      `[SandVideoAdapter] 素材上传成功 label=${label} assetId=${assetId} bytes=${buffer.length}`,
    );
    return `asset://${assetId}`;
  }

  /** 从 URL 路径推断文件扩展名（Sand 要求文件名带扩展名），缺省按素材类型兜底 */
  private extensionFor(url: string, kind: 'image' | 'video' | 'audio'): string {
    const defaults: Record<string, string> = {
      image: '.png',
      video: '.mp4',
      audio: '.mp3',
    };
    try {
      const pathname = new URL(url, 'https://placeholder.invalid').pathname;
      const m = pathname.match(
        /\.(jpe?g|png|webp|gif|bmp|tiff?|heic|heif|mp4|mov|wav|mp3)$/i,
      );
      if (m) return `.${m[1].toLowerCase()}`;
    } catch {
      // URL 解析失败走类型默认扩展名
    }
    return defaults[kind];
  }

  /** 素材类型的 MIME（Blob content-type，仅供上传表单标注） */
  private mimeFor(kind: 'image' | 'video' | 'audio'): string {
    switch (kind) {
      case 'image':
        return 'image/png';
      case 'video':
        return 'video/mp4';
      case 'audio':
        return 'audio/mpeg';
    }
  }
}
