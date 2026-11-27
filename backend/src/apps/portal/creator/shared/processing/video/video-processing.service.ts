import { Injectable, Logger } from '@nestjs/common';
import {
  VideoProcessingRequest,
  VideoProcessingResponse,
} from '@/shared/processing/dto/video-processing.dto';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import { ModelSDKService } from '@/shared/ai/application/model-sdk.service';
import { ModelMetadataService } from '@/shared/ai/application/model-metadata.service';
import { AiAssetProxyService } from '@/shared/upload/ai-asset-proxy.service';
import type { AiAssetNamingTemplate } from '@/shared/upload/ai-asset-naming.type';
import { CostPolicy } from '@/shared/billing/cost-policy';
import { PromptLoaderService } from '@/shared/ai/application/services/prompt-loader.service';
import { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';
import { UnifiedModelResponse } from '@/shared/ai/domain/types/unified-response.type';
import { PollingMode } from '@/shared/ai/domain/types/task-status.enum';

export type VideoGenerationMode =
  | 'text_to_video'
  | 'image_to_video'
  | 'frames_to_video'
  | 'references_to_video';

/**
 * 视频任务服务端轮询配置（submit SERVER_SIDE 与重启续跑 resumeTaskId 共用）
 * 超时上限必须覆盖「ComfyUI 单并发槽下的排队等待 + 生成本身」——实测批量场景
 * 排队 30 分钟 + 生成 30 分钟（fixes-20261021-01：曾因 30 分钟上限误杀，远端完成后无人收集）。
 * 取消/丢失任务不受此时长影响：厂商标记不可重试时 polling-manager 会立即终止。
 */
const VIDEO_POLLING_CONFIG = {
  interval: 10000, // 10秒轮询间隔
  maxAttempts: 720, // 最多720次（×10s = 2小时，与 timeout 对齐取先到者）
  timeout: 7200000, // 2小时总超时
};

/** 重启恢复/任务ID 回调（Bull 处理器传参，非 API 入参） */
interface ResumeHooks {
  /** 上一轮已提交的远端 taskId：设置后跳过提交，直接续轮询（防重启重复提交模型） */
  resumeTaskId?: string;
  /** 提交成功拿到 taskId 后立即回调（处理器持久化到 job.progress 用） */
  onTaskId?: (taskId: string) => void | Promise<void>;
}

export interface UnifiedVideoRequest extends ResumeHooks {
  modelId: string;
  mode: VideoGenerationMode;
  prompt: string;
  firstFrameUrl?: string;
  lastFrameUrl?: string;
  referenceImageUrls?: string[];
  referenceVideoUrls?: string[];
  referenceAudioUrls?: string[];
  /** 衍生尾帧后置拼接(H3 Context-IR 新契约):不进 IR 输入,由厂商适配器生成前拼接;缺省=旧格式 */
  derivativeFirstFrames?: Array<{ shotIndex: number; imageUrl: string }>;
  duration?: number;
  ratio?: string;
  resolution?: string;
  seed?: number;
  generateAudio?: boolean;
  parameters?: Record<string, any>;
  /** 可选确定性资产命名模板；taskId 在提交/查询后补为幂等键 */
  assetNaming?: AiAssetNamingTemplate;
  /** 轮询模式：SERVER_SIDE（默认，submit 同步等待完成）/ CLIENT_SIDE（立即返回 taskId，前端轮询） */
  pollingMode?: PollingMode;
}

export interface VideoWithFramesRequest extends ResumeHooks {
  modelId: string;
  firstFrameUrl: string;
  lastFrameUrl?: string;
  prompt: string;
  generateAudio?: boolean;
  ratio?: string;
  duration?: number;
  resolution?: string;
  frames?: number;
  seed?: number;
  cameraFixed?: boolean;
  serviceTier?: string;
  executionExpiresAfter?: number;
  returnLastFrame?: boolean;
  callbackUrl?: string;
  safetyIdentifier?: string;
  draft?: boolean;
  draftTaskId?: string;
  tools?: Array<{ type: string; [key: string]: any }>;
  referenceVideos?: string[];
  referenceAudios?: string[];
  /** 片段ID:ComfyUI 适配器据此读写 minimaxh3_prompt_cache 专用表(H3 Context-IR) */
  episodeId?: string;
  memberId?: number;
  projectType?: string;
  projectId?: string;
  assetNaming?: AiAssetNamingTemplate;
  /** 轮询模式：默认 SERVER_SIDE（submit 同步等待）；无队列环境的同步回退入口传 CLIENT_SIDE 立即返回 taskId */
  pollingMode?: PollingMode;
}

export interface VideoWithReferencesRequest extends ResumeHooks {
  modelId: string;
  referenceImageUrls: string[];
  prompt: string;
  ratio?: string;
  duration?: number;
  resolution?: string;
  frames?: number;
  seed?: number;
  cameraFixed?: boolean;
  serviceTier?: string;
  executionExpiresAfter?: number;
  returnLastFrame?: boolean;
  callbackUrl?: string;
  safetyIdentifier?: string;
  draft?: boolean;
  draftTaskId?: string;
  tools?: Array<{ type: string; [key: string]: any }>;
  referenceVideos?: string[];
  referenceAudios?: string[];
  firstFrameUrl?: string;
  lastFrameUrl?: string;
  /** 衍生尾帧后置拼接(H3 Context-IR 新契约):不进 IR 输入,由适配器生成前拼接;缺省=旧格式 */
  derivativeFirstFrames?: Array<{ shotIndex: number; imageUrl: string }>;
  parameters?: Record<string, any>;
  /** 片段ID:ComfyUI 适配器据此读写 minimaxh3_prompt_cache 专用表(H3 Context-IR) */
  episodeId?: string;
  memberId?: number;
  projectType?: string;
  projectId?: string;
  assetNaming?: AiAssetNamingTemplate;
  /** 轮询模式：默认 SERVER_SIDE（submit 同步等待）；MV2 等同步入口传 CLIENT_SIDE 立即返回 taskId */
  pollingMode?: PollingMode;
}

@Injectable()
export class VideoProcessingService {
  private readonly logger = new Logger(VideoProcessingService.name);

  constructor(
    private readonly modelConfigService: ModelConfigService,
    private readonly modelSDK: ModelSDKService,
    private readonly modelMetadataService: ModelMetadataService,
    private readonly aiAssetProxyService: AiAssetProxyService,
    private readonly costPolicy: CostPolicy,
    private readonly promptLoaderService: PromptLoaderService,
  ) {}

  /** queryTaskStatus 专用单例 Logger：避免每次查询新建 Logger（轮询高频路径） */
  private readonly queryLogger = new Logger('VideoProcessingService');

  /**
   * 轮询预算(按变体声明,默认全局 2 小时)
   *
   * 变体可在 model.json 声明 polling_timeout_ms 覆盖。慢速变体(高分辨率/高步数/长时长)
   * 单条生成时间可能超过默认上限——超时会被判失败,而远端仍在生成、结果无人收集
   * (=白耗 GPU,正是 VIDEO_POLLING_CONFIG 注释里「曾因 30 分钟上限误杀」的同类故障)。
   *
   * 公共层只读取声明值,**不含任何厂商特判**;具体数值由各厂商写在自家 model.json 里。
   */
  private pollingConfigFor(modelId: string): {
    interval: number;
    maxAttempts: number;
    timeout: number;
  } {
    const variant = this.modelConfigService?.findVariant?.(modelId) as
      | { polling_timeout_ms?: number }
      | undefined;
    const declared = Number(variant?.polling_timeout_ms);
    const timeout =
      Number.isFinite(declared) && declared > 0
        ? declared
        : VIDEO_POLLING_CONFIG.timeout;
    return {
      ...VIDEO_POLLING_CONFIG,
      timeout,
      // 次数上限随 timeout 同步放宽(取先到者),否则 timeout 放宽后次数先到、白白截断
      maxAttempts: Math.max(
        VIDEO_POLLING_CONFIG.maxAttempts,
        Math.ceil(timeout / VIDEO_POLLING_CONFIG.interval),
      ),
    };
  }

  /** 反 AI 味指令缓存：undefined=未加载，''=加载失败（优雅降级不追加） */
  private antiAiDirective?: string;
  /** 视频禁止项缓存：undefined=未加载，''=加载失败（优雅降级不追加） */
  private videoNegatives?: string;
  /** 视频音频业务口径缓存：undefined=未加载，''=加载失败（优雅降级不追加） */
  private videoAudioDirective?: string;

  /**
   * 加载视频生成禁止项（drama/workflow/VIDEO_NEGATIVES.md），
   * 剥离 Markdown 标题/加粗记号后得到可直接追加的纯文本约束。
   */
  private loadVideoNegatives(): string {
    return this.stripPromptAsset(
      this.promptLoaderService.loadPromptTemplate('', 'drama/video-negatives'),
    );
  }

  /**
   * 加载视频音频业务口径（drama/workflow/VIDEO_AUDIO_DIRECTIVE.md）。
   *
   * 该口径**只用于 H3 Context-IR 的出口**（IR 改写会把源提示词整体替换掉，
   * 源提示词里的中文音频约束随之丢失）；不进通用禁令块、不进 IR 输入 ——
   * 放进 VIDEO_NEGATIVES 会让 IR 输入快照变化 → 全部缓存行失效一次，
   * 而前端 VIDEO_PROMPT_SUFFIX 里同一句本来就在 IR 输入里 → 纯浪费一次全量冲刷。
   */
  private loadVideoAudioDirective(): string {
    return this.stripPromptAsset(
      this.promptLoaderService.loadPromptTemplate('', 'drama/video-audio-directive'),
    );
  }

  /** 剥离 Markdown 标题/分隔线/加粗记号，得到可直接追加的纯文本约束 */
  private stripPromptAsset(raw: string): string {
    if (!raw) return '';
    return raw
      .trim()
      .split('\n')
      .map((line) => line.trim())
      .filter(
        (line) =>
          line &&
          !line.startsWith('#') && // 去掉 Markdown 标题
          !/^-{3,}$/.test(line), // 去掉分隔线
      )
      .map((line) => line.replace(/\*\*/g, '')) // 去掉加粗记号
      .join('\n');
  }

  /**
   * 公开出口：追加视频音频业务口径（禁背景音乐、环境音必须有）。
   *
   * **仅供 H3 Context-IR 出口调用**（minimaxh3-ir.service 的 spliceSupplementaryBlocks），
   * 指纹幂等（指令前 20 字防重），重复调用不会叠加。
   */
  appendVideoAudioDirective(prompt: string): string {
    if (!prompt) return prompt;
    if (this.videoAudioDirective === undefined) {
      this.videoAudioDirective = this.loadVideoAudioDirective();
    }
    const directive = this.videoAudioDirective;
    if (!directive) return prompt;
    const marker = directive.slice(0, 20);
    if (prompt.includes(marker)) return prompt;
    return `${prompt}\n${directive}`;
  }

  /**
   * 为视频生成 prompt 追加反 AI 味系统指令与视频禁止项（全局统一出口统一追加）。
   * 反 AI 味指令见 src/assets/prompts/video/ANTI_AI_SUFFIX.md；
   * 禁止项见 src/assets/prompts/drama/workflow/VIDEO_NEGATIVES.md；
   * 各以指令前 20 字为指纹防重复追加（preview 已追加/重试/上游已拼接时不叠加）。
   */
  private withAntiAiDirective(prompt: string): string {
    if (!prompt) return prompt;
    if (this.antiAiDirective === undefined) {
      this.antiAiDirective = this.promptLoaderService
        .loadPromptTemplate('', 'video/anti-ai-suffix')
        .trim();
    }
    if (this.videoNegatives === undefined) {
      this.videoNegatives = this.loadVideoNegatives();
    }
    let result = prompt;
    if (this.antiAiDirective) {
      const marker = this.antiAiDirective.slice(0, 20);
      if (!result.includes(marker)) {
        result = `${result}\n${this.antiAiDirective}`;
      }
    }
    if (this.videoNegatives) {
      const marker = this.videoNegatives.slice(0, 20);
      if (!result.includes(marker)) {
        result = `${result}\n${this.videoNegatives}`;
      }
    }
    return result;
  }

  /**
   * 公开出口:为提示词追加反 AI 味指令与视频禁止项(实现见 withAntiAiDirective)。
   * 供 MinimaxH3IrService 构造与视频提交完全一致的 IR 入参提示词,
   * 保证专用表快照与 adapter 侧现算值一致(指纹防重,幂等)。
   */
  appendVideoPromptDirectives(prompt: string): string {
    return this.withAntiAiDirective(prompt);
  }

  async generate(
    request: UnifiedVideoRequest,
  ): Promise<VideoProcessingResponse & { taskId?: string }> {
    const { modelId, mode } = request;
    // 全局统一追加反 AI 味指令（覆盖 4 种 mode 与 processWithFrames/processWithReferences）
    request.prompt = this.withAntiAiDirective(request.prompt);

    let sdkRequest: UnifiedModelRequest;

    switch (mode) {
      case 'frames_to_video':
        sdkRequest = {
          modelId,
          taskType: 'video',
          operation: 'frames_to_video',
          input: {
            text: request.prompt,
            firstFrameUrl: request.firstFrameUrl,
            lastFrameUrl: request.lastFrameUrl,
            referenceAudioUrls: request.referenceAudioUrls,
          },
          parameters: {
            duration: request.duration,
            ratio: request.ratio,
            resolution: request.resolution,
            seed: request.seed,
            generateAudio: request.generateAudio,
            ...request.parameters,
          },
          options: {
            pollingMode: request.pollingMode || PollingMode.SERVER_SIDE,
            pollingConfig: this.pollingConfigFor(modelId),
            onTaskId: request.onTaskId,
          },
        };
        break;

      case 'references_to_video':
        sdkRequest = {
          modelId,
          taskType: 'video',
          operation: 'references_to_video',
          input: {
            text: request.prompt,
            referenceImageUrls: request.referenceImageUrls,
            referenceVideoUrls: request.referenceVideoUrls,
            referenceAudioUrls: request.referenceAudioUrls,
            firstFrameUrl: request.firstFrameUrl,
            lastFrameUrl: request.lastFrameUrl,
            // 衍生尾帧后置拼接(H3 Context-IR 新契约):不进 IR 输入,由厂商适配器生成前拼接
            derivativeFirstFrames: request.derivativeFirstFrames,
          },
          parameters: {
            duration: request.duration,
            ratio: request.ratio,
            resolution: request.resolution,
            seed: request.seed,
            ...request.parameters,
          },
          options: {
            pollingMode: request.pollingMode || PollingMode.SERVER_SIDE,
            pollingConfig: this.pollingConfigFor(modelId),
            onTaskId: request.onTaskId,
          },
        };
        break;

      case 'image_to_video':
        sdkRequest = {
          modelId,
          taskType: 'video',
          operation: 'image_to_video',
          input: {
            text: request.prompt,
            firstFrameUrl:
              request.firstFrameUrl || request.referenceImageUrls?.[0],
          },
          parameters: {
            duration: request.duration,
            ...request.parameters,
          },
          options: { pollingMode: PollingMode.CLIENT_SIDE, onTaskId: request.onTaskId },
        };
        break;

      case 'text_to_video':
      default:
        sdkRequest = {
          modelId,
          taskType: 'video',
          operation: 'text_to_video',
          input: { text: request.prompt },
          parameters: {
            duration: request.duration,
            ratio: request.ratio,
            resolution: request.resolution,
            ...request.parameters,
          },
          options: { pollingMode: PollingMode.CLIENT_SIDE, onTaskId: request.onTaskId },
        };
        break;
    }

    const response = await this.submitOrResume(request, sdkRequest, modelId, 'generate');

    if (!response.success) {
      // 排查日志:适配器/路由层的真实失败原因(success:false 时 error 结构全量打出)
      this.logger.error(
        `[generate] 提交失败 model=${modelId} mode=${mode}: ${JSON.stringify(response.error)?.slice(0, 800)}`,
      );
      // 保留 taskId，便于前端在视频实际生成中时继续轮询
      const failedTaskId = (response as any)?.data?.taskId;
      const err: any = new Error(response.error?.message || '视频生成失败');
      err.taskId = failedTaskId;
      // retryable 必须透传:episodes.service 靠它区分「配置类失败透真实原因」与
      // 「瞬态失败掩码系统繁忙」——丢失后 IR 404/缺节点等配置问题全被掩成
      // 「系统繁忙」,看起来像瞬态故障,排障被严重误导(2026-10-20 排障实录)
      err.retryable = response.error?.retryable;
      // 通用结构化错误透传:公共层只携带字段,不识别任何厂商错误码
      err.code = response.error?.code;
      err.details = response.error?.details;
      throw err;
    }

    const allUrls = response.data.urls || [];
    const projectId = (request as any).projectId;
    const projectType = (request as any).projectType;
    const memberId = (request as any).memberId;
    const proxiedUrls = await this.aiAssetProxyService.proxyUrls(
      allUrls,
      'video',
      memberId,
      projectType,
      projectId,
      request.assetNaming
        ? {
            ...request.assetNaming,
            idempotencyKey: response.data.taskId || allUrls[0] || 'empty-result',
          }
        : undefined,
    );
    return {
      videoUrl: proxiedUrls[0] || '',
      videoUrls: proxiedUrls.length > 1 ? proxiedUrls : undefined,
      taskId: response.data.taskId,
      modelId: response.metadata.modelId,
      type: 'generation',
      processingTime: response.metadata.processingTime,
      tokens: response.metadata?.tokens,
      metadata: {
        ...request.parameters,
        rawResponse: response.metadata.rawResponse,
      },
    };
  }

  async process(
    request: VideoProcessingRequest,
  ): Promise<VideoProcessingResponse> {
    const modelId = request.modelId;
    const requestData = (request.data || {}) as {
      prompt?: string;
      inputImage?: string;
      inputVideo?: string;
      ratio?: string;
      duration?: number;
      resolution?: string;
      episodeId?: string;
    };
    const parameters = {
      ...request.parameters,
      // 片段ID(存在时):ComfyUI 适配器据此读写 minimaxh3_prompt_cache 专用表
      episodeId: requestData.episodeId,
      // 透传 ratio/duration/resolution 到模型 SDK（火山引擎需要显式指定比例与分辨率）
      ratio: requestData.ratio,
      duration: requestData.duration,
      resolution: requestData.resolution,
    };
    const sdkRequest: UnifiedModelRequest = {
      modelId,
      taskType: 'video',
      operation: 'generate',
      input: {
        text: this.withAntiAiDirective(requestData.prompt || ''),
        imageUrl: requestData.inputImage,
        videoUrl: requestData.inputVideo,
      },
      parameters,
      options: {
        pollingMode: PollingMode.CLIENT_SIDE,
        onTaskId: (request as unknown as ResumeHooks).onTaskId,
      },
    };

    const response = await this.submitOrResume(
      request as unknown as ResumeHooks,
      sdkRequest,
      modelId,
      'process',
    );

    if (!response.success) {
      // 保留 taskId，便于前端在视频实际生成中时继续轮询
      const failedTaskId = (response as any)?.data?.taskId;
      const err: any = new Error(response.error?.message || '视频处理失败');
      err.taskId = failedTaskId;
      throw err;
    }

    const allUrls = response.data.urls || [];
    const projectId = (request as any).projectId;
    const projectType = (request as any).projectType;
    const memberId = (request as any).memberId;
    const proxiedUrls = await this.aiAssetProxyService.proxyUrls(
      allUrls,
      'video',
      memberId,
      projectType,
      projectId,
      request.assetNaming
        ? {
            ...request.assetNaming,
            idempotencyKey: response.data.taskId || allUrls[0] || 'empty-result',
          }
        : undefined,
    );
    return {
      videoUrl: proxiedUrls[0] || '',
      videoUrls: proxiedUrls.length > 1 ? proxiedUrls : undefined,
      taskId: response.data.taskId, // 透传 taskId，供客户端继续轮询
      modelId: response.metadata.modelId,
      type: request.type,
      processingTime: response.metadata.processingTime,
      metadata: request.parameters,
    };
  }

  async processWithFrames(
    request: VideoWithFramesRequest,
  ): Promise<VideoProcessingResponse & { taskId?: string }> {
    return this.generate({
      modelId: request.modelId,
      mode: 'frames_to_video',
      prompt: request.prompt,
      firstFrameUrl: request.firstFrameUrl,
      lastFrameUrl: request.lastFrameUrl,
      generateAudio: request.generateAudio,
      ratio: request.ratio,
      duration: request.duration,
      resolution: request.resolution,
      seed: request.seed,
      parameters: {
        referenceVideos: request.referenceVideos,
        referenceAudios: request.referenceAudios,
        // 片段ID:ComfyUI 适配器据此读写 minimaxh3_prompt_cache 专用表
        episodeId: request.episodeId,
      },
      memberId: request.memberId,
      projectType: request.projectType,
      projectId: request.projectId,
      assetNaming: request.assetNaming,
      pollingMode: request.pollingMode,
      resumeTaskId: request.resumeTaskId,
      onTaskId: request.onTaskId,
    } as any);
  }

  async processWithReferences(
    request: VideoWithReferencesRequest,
  ): Promise<VideoProcessingResponse & { taskId?: string }> {
    return this.generate({
      modelId: request.modelId,
      mode: 'references_to_video',
      prompt: request.prompt,
      referenceImageUrls: request.referenceImageUrls,
      referenceVideoUrls: request.referenceVideos,
      referenceAudioUrls: request.referenceAudios,
      firstFrameUrl: request.firstFrameUrl,
      lastFrameUrl: request.lastFrameUrl,
      derivativeFirstFrames: request.derivativeFirstFrames,
      ratio: request.ratio,
      duration: request.duration,
      resolution: request.resolution,
      seed: request.seed,
      parameters: {
        ...request.parameters,
        // 片段ID:ComfyUI 适配器据此读写 minimaxh3_prompt_cache 专用表
        episodeId: request.episodeId,
      },
      memberId: request.memberId,
      projectType: request.projectType,
      projectId: request.projectId,
      assetNaming: request.assetNaming,
      pollingMode: request.pollingMode,
      resumeTaskId: request.resumeTaskId,
      onTaskId: request.onTaskId,
    } as any);
  }

  /**
   * 提交或重启续跑：
   * - 正常路径：modelSDK.submit（提交模型 + 按 pollingMode 轮询）
   * - resumeTaskId 存在（Bull 处理器在 job.progress 里持久化了上一轮提交的远端 taskId，
   *   即服务端重启导致 job 被重新投递）：跳过提交，直接续轮询同一远端任务——
   *   绝不重复提交模型（防同片段双任务、重复计费、双视频写回）
   */
  private async submitOrResume(
    hooks: ResumeHooks,
    sdkRequest: UnifiedModelRequest,
    modelId: string,
    logPrefix: string,
  ): Promise<UnifiedModelResponse> {
    if (!hooks.resumeTaskId) {
      return this.modelSDK.submit(sdkRequest);
    }
    this.logger.log(
      `[${logPrefix}] 重启恢复: 凭既有 taskId=${hooks.resumeTaskId} 续轮询，跳过重复提交`,
    );
    try {
      return await this.modelSDK.waitForCompletion(hooks.resumeTaskId, modelId, {
        ...this.pollingConfigFor(modelId),
      });
    } catch (err: any) {
      // 续轮询失败仍保留 taskId，与提交失败路径一致，前端可凭 taskId 继续轮询
      const resumeErr: any = new Error(err?.message || '视频生成续轮询失败');
      resumeErr.taskId = hooks.resumeTaskId;
      throw resumeErr;
    }
  }

  /**
   * 取消视频生成任务(尽力而为):
   * 透传给适配器(如 ComfyUI 的 /interrupt + 删 history),失败不抛出——
   * 远端任务可能已完成或已不存在,前端停止轮询后结果自然被丢弃
   */
  async cancelVideoTask(taskId: string, modelId?: string): Promise<boolean> {
    const actualModelId =
      modelId || this.modelMetadataService.getDefaultModelId('video') || '';
    if (!actualModelId || !taskId) return false;
    try {
      return await this.modelSDK.cancel(taskId, actualModelId);
    } catch (error: any) {
      this.queryLogger.warn(
        `[cancelVideoTask] 取消任务失败(按已取消处理): ${error?.message}`,
      );
      return false;
    }
  }

  /**
   * 完成态转存结果缓存:taskId → 转存后的 URL 列表。
   * 前端轮询有 15s 客户端超时,超时后同 taskId 会再次查询——ComfyUI history 未被清理前
   * 每次查询都会把同一产物重新下载转存成新的 OSS URL(哈希不同),前端两次写回同一任务
   * 会把第一个 URL 当「历史视频」归档,衍生片段占位出现 2 个视频(实测根因)。
   * 完成态结果 immutable,缓存后同 taskId 直接返回同一组 URL,转存与写回均幂等。
   */
  private completedProxyCache = new Map<
    string,
    { videoUrl?: string; videoUrls?: string[]; lastFrameUrl?: string }
  >();

  async queryTaskStatus(
    taskId: string,
    modelId?: string,
    memberId?: number,
    projectType?: string,
    projectId?: string,
    assetNaming?: AiAssetNamingTemplate,
  ): Promise<any> {
    // 上限保护:防止长期运行内存膨胀(缓存仅在完成态写入,正常体量很小)
    if (this.completedProxyCache.size > 500) this.completedProxyCache.clear();
    const cached = this.completedProxyCache.get(taskId);
    if (cached) {
      this.queryLogger.log(`[queryTaskStatus] taskId=${taskId} 命中完成态转存缓存,直接返回已转存 URL`);
      return {
        videoUrl: cached.videoUrl,
        videoUrls: cached.videoUrls,
        lastFrameUrl: cached.lastFrameUrl,
        status: 'completed',
      };
    }
    const actualModelId =
      modelId || this.modelMetadataService.getDefaultModelId('video') || '';
    const response = await this.modelSDK.query(taskId, actualModelId);
    const allUrls = response.data.urls || [];
    const [proxiedUrls, lastFrameUrl] = await Promise.all([
      this.aiAssetProxyService.proxyUrls(
        allUrls,
        'video',
        memberId,
        projectType,
        projectId,
        assetNaming ? { ...assetNaming, idempotencyKey: taskId } : undefined,
      ),
      response.data.extra?.lastFrameUrl
        ? this.aiAssetProxyService.proxyUrl(
            response.data.extra.lastFrameUrl,
            'image',
            memberId,
            projectType,
            projectId,
          )
        : Promise.resolve(undefined),
    ]);
    const rawError = response.data.extra?.error;
    if (rawError) {
      // 保留原始错误日志便于排查；对前端统一返回笼统提示，不暴露厂商细节
      this.queryLogger.warn(
        `[queryTaskStatus] 任务失败原始错误: ${typeof rawError === 'string' ? rawError : rawError?.message || JSON.stringify(rawError)}`,
      );
    }
    // 仅完成态入缓存:失败/运行中状态可能随后变化,不可缓存
    if (response.data.status === 'completed' && proxiedUrls.length > 0) {
      this.completedProxyCache.set(taskId, {
        videoUrl: proxiedUrls[0],
        videoUrls: proxiedUrls.length > 1 ? proxiedUrls : undefined,
        lastFrameUrl,
      });
    }
    return {
      videoUrl: proxiedUrls[0],
      videoUrls: proxiedUrls.length > 1 ? proxiedUrls : undefined,
      lastFrameUrl,
      status: response.data.status,
      tokens: response.metadata?.tokens,
      ...response.data.extra,
      // errorDetail 规范化透传（fixes-20261021-06）：厂商原始返回的全量 JSON（如
      // ComfyUI 执行事件流），前端「查看详情」弹窗展示；error.message 保持短状态摘要
      errorDetail:
        response.data.extra?.errorDetail != null
          ? typeof response.data.extra.errorDetail === 'string'
            ? response.data.extra.errorDetail
            : JSON.stringify(response.data.extra.errorDetail, null, 2)
          : undefined,
      // 透传厂商真实失败原因（fixes-20261021-05）：任务终态失败时笼统的「系统繁忙」
      // 会让前端/用户无法区分瞬态与终态——前端按文案关键词猜可恢复性，把真实失败
      // 当瞬态无限重试（轮询假跑 2 小时），用户看不到可操作的真实错误。任务属用户
      // 本人，厂商错误文本可直接展示；原始日志仍在上方的 queryLogger.warn 保留。
      error: rawError
        ? {
            message:
              typeof rawError === 'string'
                ? rawError
                : rawError?.message || '任务失败',
          }
        : undefined,
    };
  }

  buildPreview(
    modelId: string,
    mode: VideoGenerationMode,
    params: Record<string, any>,
  ): any {
    // 预览同步体现反 AI 味指令，保证 preview 返回的 remote body 与真实提交一致
    params = { ...params, prompt: this.withAntiAiDirective(params.prompt) };
    const adapter = this.modelSDK['modelRouter']?.getAdapter?.(modelId);
    if (adapter?.buildPreviewBody) {
      const paramsWithModelId = {
        ...params,
        modelId,
      };
      const body = adapter.buildPreviewBody(mode, paramsWithModelId);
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
    return this.buildPreviewFallback(modelId, mode, params);
  }

  async getAvailableModels() {
    const enabledVariants = this.modelConfigService.getEnabledVariants();
    return enabledVariants.filter((variant: any) => variant.type === 'video');
  }

  private buildPreviewFallback(
    modelId: string,
    mode: string,
    params: Record<string, any>,
  ): any {
    return {
      baseUrl: this.modelMetadataService.getBaseUrl(modelId),
      method: 'POST',
      headers: this.buildDefaultHeaders(modelId),
      body: params,
      apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
    };
  }

  private buildDefaultHeaders(modelId: string): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.modelMetadataService.getMaskedApiKey(modelId)}`,
    };
  }

  /**
   * 轮询视频生成任务状态，直到视频完成或失败
   */
  async pollVideoTask(
    taskId: string,
    modelId?: string,
    onProgress?: (attempt: number, status: string) => void,
    memberId?: number,
    projectType?: string,
    projectId?: string,
    jobId?: string,
  ): Promise<string> {
    const maxAttempts = 120;
    const interval = 5000;
    const actualModelId =
      modelId || this.modelMetadataService.getDefaultModelId('video') || '';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, interval));

      let status;
      try {
        status = await this.queryTaskStatus(
          taskId,
          actualModelId,
          memberId,
          projectType,
          projectId,
        );
      } catch (error: any) {
        this.logger.warn(
          `[pollVideoTask] attempt ${attempt} query error: ${error.message}`,
        );
        continue;
      }

      onProgress?.(attempt, status.status);
      this.logger.log(
        `[pollVideoTask] attempt ${attempt}/${maxAttempts}: status=${status.status}`,
      );

      if (status.videoUrl) {
        if (jobId && status.tokens) {
          await this.recordTokenUsage(jobId, actualModelId, status.tokens);
        }
        return status.videoUrl;
      }

      if (status.status === 'failed' || status.error) {
        const errorMessage =
          typeof status.error === 'string'
            ? status.error
            : status.error?.message;
        throw new Error(errorMessage || '视频生成失败');
      }
    }

    throw new Error('视频生成轮询超时');
  }

  /**
   * 记录任务实际消耗的 tokens
   * 委托计费策略记录，由实现决定是否落库
   */
  private async recordTokenUsage(
    jobId: string,
    modelId: string,
    tokens: any,
  ): Promise<void> {
    try {
      await this.costPolicy.recordTokenUsage(jobId, modelId, tokens);
    } catch (error: any) {
      this.logger.warn(
        `[pollVideoTask] 记录任务 ${jobId} tokens 失败: ${error.message}`,
      );
    }
  }
}
