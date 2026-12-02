import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  GenerateEpisodeRequest,
  GenerateEpisodeResponse,
  GenerateVideoRequest,
  GenerateVideoResponse,
  GenerateFrameImageRequest,
  GenerateFrameImageResponse,
  GenerateVideoWithFramesRequest,
  GenerateVideoWithFramesResponse,
  GenerateVideoWithReferencesRequest,
  GenerateVideoWithReferencesResponse,
  RegenerateEpisodeShotsRequest,
  GenerateEpisodeSynopsisRequest,
} from '../dto/episode.dto';
import { VideoProcessingService } from '@/shared/processing/video/video-processing.service';
import {
  VideoProcessingType,
  VideoProcessingRequest,
  VideoGenerationRequest,
} from '@/shared/processing/dto/video-processing.dto';
import { AIModelService } from '@/shared/ai/application/ai-model.service';
import { IMAGE_USER_PRIORITY_NOTE } from '@/shared/ai/application/model-sdk.service';
import { ImageProcessingService } from '@/shared/processing/image/image-processing.service';
import { ModelMetadataService } from '@/shared/ai/application/model-metadata.service';
import { PollingMode } from '@/shared/ai/domain/types/task-status.enum';
import {
  ImageProcessingType,
  ImageProcessingRequest,
  ImageGenerationRequest,
} from '@/shared/processing/dto/image-processing.dto';
import { CreatorDramaEpisodeEntity } from '../../../workspace/project-sync/entities/creator-drama-episode.entity';
import { CreatorDramaEpisodeDataEntity } from '../../../workspace/project-sync/entities/creator-drama-episode-data.entity';
import { StylePresetService } from '@/shared/application/services/style-preset.service';
import {
  buildDramaVideoAssetNaming,
  buildDramaVideoAssetNamingSafe,
} from './drama-video-naming.helper';

/**
 * Bull 队列处理器传入的重启防重参数（非 API 入参）：
 * - resumeTaskId：服务端重启导致 Bull job 被重新投递时，凭上一轮已提交的远端 taskId
 *   续轮询，绝不重复提交模型（防同片段双任务/重复计费）
 * - onTaskId：提交成功拿到 taskId 后立即回调，处理器持久化到 job.progress
 */
export interface VideoResumeHooks {
  resumeTaskId?: string;
  onTaskId?: (taskId: string) => void | Promise<void>;
}

@Injectable()
export class EpisodesService {
  /**
   * 【升级数据保护】片段生成后端兜底落库。
   *
   * 前端生成完成后依赖浏览器保存;一旦保存失败(409/网络/刷新)且无重试,
   * 片段即永久丢失(2026-10-05/06 连续三集事故 ep4/5/6 同模式)。
   * LLM 任务完成时在服务端直接把 episodes 写入该集 episode_data:
   * 任务响应本就在服务端,不依赖前端保存是否成功。
   * data 合并保留既有字段(活跃角色等),仅覆盖 episodes 与 currentStep。
   */
  async persistGeneratedEpisodesFallback(
    projectId: string,
    episodeNumber: number,
    memberId: number | undefined,
    episodes: Array<Record<string, any>>,
  ): Promise<boolean> {
    if (!projectId || !episodeNumber || !Array.isArray(episodes) || episodes.length === 0) {
      return false;
    }
    try {
      const episode = await this.dramaEpisodeRepo.findOne({
        where: { project_id: projectId, episode_number: episodeNumber },
      });
      if (!episode) {
        this.loggerWarn(`persistGeneratedEpisodesFallback: 分集不存在 ${projectId} ep${episodeNumber}`);
        return false;
      }

      const existing = await this.dramaEpisodeDataRepo.findOne({
        where: { episode_id: episode.id },
      });
      const baseData =
        existing?.data && typeof existing.data === 'object' ? { ...existing.data } : {};
      baseData.episodes = episodes;
      baseData.currentStep = Math.max(Number(baseData.currentStep) || 0, 4);

      if (existing) {
        await this.dramaEpisodeDataRepo.update(
          { id: existing.id, version: existing.version },
          {
            data: baseData,
            version: existing.version + 1,
            edit_count: existing.edit_count + 1,
            last_editor_id: memberId,
            data_size: JSON.stringify(baseData).length,
            updated_at: new Date(),
          },
        );
      } else {
        await this.dramaEpisodeDataRepo.save(
          this.dramaEpisodeDataRepo.create({
            episode_id: episode.id,
            project_id: projectId,
            member_id: memberId,
            data: baseData,
            version: 1,
            edit_count: 1,
            last_editor_id: memberId,
            data_size: JSON.stringify(baseData).length,
          }),
        );
      }
      this.loggerWarn(
        `persistGeneratedEpisodesFallback: 已兜底落库 ${projectId} ep${episodeNumber}, ${episodes.length} 片段`,
      );
      return true;
    } catch (e: any) {
      this.loggerWarn(`persistGeneratedEpisodesFallback 失败: ${e?.message}`);
      return false;
    }
  }

  private loggerWarn(msg: string) {
    console.warn(`[EpisodesService] ${msg}`);
  }

  constructor(
    private readonly videoProcessingService: VideoProcessingService,
    private readonly aiModelService: AIModelService,
    private readonly imageProcessingService: ImageProcessingService,
    private readonly modelMetadataService: ModelMetadataService,
    @InjectRepository(CreatorDramaEpisodeEntity)
    private readonly dramaEpisodeRepo: Repository<CreatorDramaEpisodeEntity>,
    @InjectRepository(CreatorDramaEpisodeDataEntity)
    private readonly dramaEpisodeDataRepo: Repository<CreatorDramaEpisodeDataEntity>,
    private readonly stylePreset: StylePresetService,
  ) {}

  private getDefaultImageModelId(): string {
    return this.modelMetadataService.getDefaultModelId('image') || '';
  }

  private getDefaultVideoModelId(): string {
    return this.modelMetadataService.getDefaultModelId('video') || '';
  }

  /**
   * 提取上一集结尾状态（连续性锚点）。
   * 从分集数据中取上一集最后一个片段的尾帧/末镜头描述，拼接为自然语言状态文本。
   * 任何异常都降级为空字符串，不阻断分镜生成。
   */
  /**
   * 连续性锚点公共入口（流式生成端点复用）
   */
  async getPreviousEndingState(
    memberId: number | undefined,
    projectId: string | undefined,
    episodeNumber: number | undefined,
  ): Promise<string> {
    return this.resolvePreviousEndingState(memberId, projectId, episodeNumber);
  }

  private async resolvePreviousEndingState(
    memberId: number | undefined,
    projectId: string | undefined,
    episodeNumber: number | undefined,
  ): Promise<string> {
    if (!memberId || !projectId || !episodeNumber || episodeNumber <= 1) {
      return '';
    }
    try {
      const prevEpisode = await this.dramaEpisodeRepo.findOne({
        where: {
          project_id: projectId,
          member_id: memberId,
          episode_number: episodeNumber - 1,
        },
      });
      if (!prevEpisode) return '';

      const prevData = await this.dramaEpisodeDataRepo.findOne({
        where: { episode_id: prevEpisode.id },
      });
      const fragments = prevData?.data?.episodes;
      if (!Array.isArray(fragments) || fragments.length === 0) return '';

      // 末片段可能是 scene 引用格式（无内联提示词），仅在内联数据可用时提取
      const last = fragments[fragments.length - 1];
      if (!last || typeof last !== 'object' || last.scene_id) return '';

      const parts: string[] = [];
      if (last.title) parts.push(`上集末片段「${last.title}」`);
      if (last.lastFramePrompt) {
        parts.push(`结尾定格画面：${last.lastFramePrompt}`);
      } else if (Array.isArray(last.shots) && last.shots.length > 0) {
        const lastShot = last.shots[last.shots.length - 1];
        if (lastShot?.prompt) parts.push(`结尾镜头：${lastShot.prompt}`);
      }
      if (parts.length === 0) return '';
      const state = parts.join('。');
      console.log(
        `[EpisodesService] 已注入第 ${episodeNumber - 1} 集结尾状态（${state.length} 字）`,
      );
      return state;
    } catch (error) {
      console.warn(
        `[EpisodesService] 提取上集结尾状态失败，降级为空: ${error instanceof Error ? error.message : error}`,
      );
      return '';
    }
  }

  async generateEpisode(
    body: GenerateEpisodeRequest,
    memberId?: number,
  ): Promise<GenerateEpisodeResponse> {
    console.log(
      `[API] POST /api/creator/episode/generate - 模型: ${body.model}`,
    );
    console.log(
      `[API] 角色数量: ${body.characters?.length || 0}, 场景数量: ${body.scenes?.length || 0}`,
    );

    const { script, characters, scenes, model } = body;

    // 连续性锚点（分批生成 2026-11-15，与流式端点同源）：
    //   批次 0（本集第一批）⇒ 注入「上一集结尾状态」（查分集数据，失败降级为空）
    //   批次 >0 ⇒ 注入「上一批末片段的收尾画面」，否则每个批次都去接上集结尾 ⇒ 批次边界画面断裂
    // ⚠️ 队列路径此前**丢掉了** batchIndex/prevBatchEnding（processor 手工挑字段），
    //    导致异步分批永远退化成「每批都接上集」——2026-11-15 已随 processor 一并补齐。
    const previousEndingState =
      (body.batchIndex ?? 0) > 0
        ? body.prevBatchEnding || ''
        : await this.resolvePreviousEndingState(
            memberId,
            body.projectId,
            body.episodeNumber,
          );

    const { episodes, truncated, repairStrategy } =
      await this.aiModelService.generateEpisodes(
        model || 'deepseek',
        {
          script,
          characters,
          scenes,
          props: body.props,
          previousEndingState,
          eventBuckets: body.episodeOutline || '',
          maxEpisodeDuration: body.maxEpisodeDuration,
          // 创作模式（项目级）：决定片段分解的模式叠加层（drama 默认）
          creationMode: body.creationMode,
          // 剧本类型（项目级）：决定片段分解的题材指引块（不同题材 → 不同分镜）
          genre: body.genre,
          // 视觉风格契约（step1 电影风格/子风格/画风 → styleGuide）
          styleGuide: this.stylePreset.resolveStyleGuide(
            body.agentType,
            body.subStyle,
            body.artStyle,
          ),
          // 项目画幅（2026-11-06 画幅镜头合同）：与视频提交用的 ratio 同源，
          // 保证「分镜怎么写」与「视频怎么出」一致；缺省 → 不注入
          aspectRatio: body.aspectRatio,
        },
      );

    console.log(`[API] 成功生成 ${episodes.length} 个片段`);
    console.log(
      `[API] 第一个片段字段:`,
      episodes[0] ? Object.keys(episodes[0]) : '无',
    );
    console.log(
      `[API] 第一个片段 shots 数量:`,
      episodes[0]?.shots?.length ?? 0,
    );
    // 截断决策链日志：修复管线丢弃性截断时 truncated=true（同步/异步队列路径透传给前端告警）
    if (truncated) {
      console.warn(
        `[API] 片段生成输出被截断(truncated=true, strategy=${repairStrategy}), 已裁到最后一个完整片段(${episodes.length} 个)`,
      );
    }

    if (!episodes || episodes.length === 0) {
      throw new Error('AI 未返回任何片段，请重试');
    }

    return {
      success: true,
      // truncated/repairStrategy：JSON 半截被修复管线裁到最后一个完整片段时标记，
      // 前端据此弹告警（与流式端点 done 事件同源），「静默不全」变可见
      data: { episodes, truncated, repairStrategy },
    };
  }

  /**
   * 单片段按新简介重新生成分镜提示词：
   * LLM 清单已由前端按当前分集 activeIds 过滤（角色/场景/道具）+形象照按分集过滤，
   * 此处仅组装风格契约并透传 enrich（衍生归属不重算——前端保留原 isDerivative/continuity，
   * 返回 episode 的 id/model 为占位值，不被采用）。
   */
  async regenerateEpisodeShots(
    body: RegenerateEpisodeShotsRequest,
    memberId?: number,
  ): Promise<{
    success: true;
    data: {
      episode: any;
      truncated?: boolean;
      repairStrategy?: string;
    };
  }> {
    console.log(
      `[API] POST /api/creator/episode/regenerate-shots - 模型: ${body.model}, 片段下标: ${body.episodeIndex}, 简介: ${(body.description || '').slice(0, 50)}…`,
    );

    const { episode, truncated, repairStrategy } =
      await this.aiModelService.regenerateEpisodeShots(body.model || 'deepseek', {
        title: body.title,
        description: body.description,
        episodeIndex: body.episodeIndex,
        characters: body.characters,
        scenes: body.scenes,
        props: body.props,
        eventBuckets: body.episodeOutline || '',
        anchorPrevious: body.anchorPrevious || '',
        anchorNext: body.anchorNext || '',
        maxEpisodeDuration: body.maxEpisodeDuration,
        creationMode: body.creationMode,
        // 剧本类型（项目级）：题材指引块，与整集生成同源
        genre: body.genre,
        // 视觉风格契约（step1 电影风格/子风格/画风 → styleGuide），与整集生成同源
        styleGuide: this.stylePreset.resolveStyleGuide(
          body.agentType,
          body.subStyle,
          body.artStyle,
        ),
        // 项目画幅（2026-11-06 画幅镜头合同），与整集生成同源
        aspectRatio: body.aspectRatio,
      });

    console.log(
      `[API] 按简介重新生成分镜完成: shots=${episode.shots?.length ?? 0}, truncated=${truncated ?? false}`,
    );
    return { success: true, data: { episode, truncated, repairStrategy } };
  }

  /**
   * 一句话故事描述 → 片段简介（Step4 片段卡片「生成简介」按钮）：
   * 同步轻量纯文本任务，清单由前端按当前分集 activeIds 过滤传入（仅名称+描述，
   * 简介不引用形象照）。产物由前端展示预览，用户确认后回填片段简介。
   */
  async generateEpisodeSynopsis(
    body: GenerateEpisodeSynopsisRequest,
  ): Promise<{ success: true; data: { synopsis: string } }> {
    console.log(
      `[API] POST /api/creator/episode/generate-synopsis - 模型: ${body.model || '(默认)'}, 描述: ${(body.idea || '').slice(0, 50)}…`,
    );
    const { synopsis } = await this.aiModelService.generateEpisodeSynopsis(
      body.model || 'deepseek',
      {
        idea: body.idea,
        characters: body.characters as any,
        scenes: body.scenes as any,
        // 创作模式（2026-11-29 三模式隔离）：story/mood 渲染各自模式的简介模板，缺省 drama
        creationMode: body.creationMode,
      },
    );
    return { success: true, data: { synopsis } };
  }

  /** 视频命名使用实际提交模型；参考模式仍沿用既有能力回退规则 */
  private resolveVideoModelId(
    body: { model?: string },
    referenceMode: boolean = false,
    defaultModelId?: string,
  ): string {
    let modelId = body.model || defaultModelId || this.getDefaultVideoModelId();
    if (referenceMode) {
      const supports = this.modelMetadataService.getVariantSupports(modelId);
      if (supports && supports.reference_image === false) {
        modelId = this.getDefaultVideoModelId();
      }
    }
    return modelId;
  }

  /** Bull 提交拍与轮询拍共用同一模板，避免完成转存时退回 ai_ 名称 */
  buildVideoAssetNaming(
    body: {
      episodeNumber?: number;
      episodeIndex?: number;
      model?: string;
      resolution?: string;
    },
    referenceMode: boolean = false,
    defaultModelId?: string,
    /**
     * 容错模式（**仅状态查询路径**用）：命名参数非法时不抛错，退回旧随机命名。
     * 命名只影响完成态转存的文件名；查询失败会让正在生成的任务被前端判成失败。
     */
    lenient: boolean = false,
  ) {
    const modelId = this.resolveVideoModelId(body, referenceMode, defaultModelId);
    const supports = this.modelMetadataService.getVariantSupports(modelId) as any;
    const resolution = body.resolution || supports?.resolutions?.[0] || '720p';
    const namingInput = {
      episodeNumber: body.episodeNumber,
      episodeIndex: body.episodeIndex,
      modelId,
      resolution,
    };
    const naming = lenient
      ? buildDramaVideoAssetNamingSafe(namingInput)
      : buildDramaVideoAssetNaming(namingInput);
    if (naming) {
      console.log(
        `[视频资产命名] E=${body.episodeNumber} index=${body.episodeIndex} model=${modelId} resolution=${resolution} base=${naming.subdirectory}/${naming.baseName}`,
      );
    }
    return naming;
  }

  async generateVideo(
    id: string,
    body: GenerateVideoRequest,
    memberId?: number,
    projectId?: string,
    /** Bull 处理器传入：重启防重（上一轮 taskId 续跑）+ taskId 持久化回调 */
    resume?: VideoResumeHooks,
  ): Promise<GenerateVideoResponse> {
    console.log(
      `[API] POST /api/creator/episode/${id}/video - 模型: ${body.model || 'SVD'}, 片段ID: ${id}`,
    );

    const modelId = body.model || 'SVD';

    try {
      const request: VideoProcessingRequest = {
        modelId,
        type: VideoProcessingType.GENERATION,
        data: {
          modelId,
          prompt: body.videoPrompt,
          duration: body.duration || 5,
          ratio: body.ratio, // 透传项目比例，避免模型使用默认值
          resolution: body.resolution, // 透传分辨率（480p/720p/1080p），避免模型默认 720p
          fps: 24,
          // 片段ID:ComfyUI 适配器据此读写 minimaxh3_prompt_cache 专用表(H3 Context-IR)
          episodeId: id,
          // 注意：不要在此硬编码 width/height——尺寸统一由适配器按
          // ratio + resolution 经 resolveSize 解析，显式宽高会永久覆盖画幅
          parameters: {
            steps: 50,
            cfgScale: 7.0,
            seed: Math.floor(Math.random() * 1000000),
          },
        } as VideoGenerationRequest,
        memberId,
        projectType: 'drama',
        projectId,
        assetNaming: this.buildVideoAssetNaming(body, false, 'SVD'),
        resumeTaskId: resume?.resumeTaskId,
        onTaskId: resume?.onTaskId,
      };

      const result = await this.videoProcessingService.process(request);

      return {
        success: true,
        data: {
          videoUrl: result.videoUrl,
          videoUrls: result.videoUrls,
          taskId: (result as any).taskId,
        } as any,
      };
    } catch (error: any) {
      console.error(`[EpisodesService] 生成视频失败:`, error);
      // 非可重试错误(配置类:缺节点/未配 baseUrl/缺参数等)透出真实原因——
      // 统一掩码成「系统繁忙」会让配置问题看起来像瞬态故障,反复重试无意义
      const surfacingMessage =
        error?.retryable === false && error?.message
          ? error.message
          : '系统繁忙，请稍后再试';
      return {
        success: false,
        message: surfacingMessage,
        data: {
          videoUrl: '',
          taskId: error?.taskId || '',
        },
      };
    }
  }

  async generateFirstFrame(
    id: string,
    body: GenerateFrameImageRequest,
    memberId?: number,
    projectId?: string,
  ): Promise<GenerateFrameImageResponse> {
    console.log(
      `[API] POST /api/creator/episode/${id}/first-frame - 模型: ${body.model || 'SDXL'}, 片段ID: ${id}`,
    );

    const modelId = body.model || this.getDefaultImageModelId();
    const prompt = body.prompt;
    const globalPrompt = body.globalPrompt || '';
    const referenceImageUrl = body.referenceImageUrl;
    const referenceImageUrls = body.referenceImageUrls;

    try {
      const finalPrompt = globalPrompt ? `${globalPrompt}，${prompt}${IMAGE_USER_PRIORITY_NOTE}` : prompt;
      console.log(`[EpisodesService] 首帧图片生成提示词: ${finalPrompt}`);
      if (referenceImageUrls && referenceImageUrls.length > 0) {
        console.log(
          `[EpisodesService] 首帧使用参考图片: ${referenceImageUrls.join(', ')}`,
        );
      } else if (referenceImageUrl) {
        console.log(`[EpisodesService] 首帧使用参考图片: ${referenceImageUrl}`);
      }

      const request: ImageProcessingRequest = {
        modelId,
        type: ImageProcessingType.GENERATION,
        data: {
          modelId,
          prompt: finalPrompt,
          negativePrompt: '模糊, 低质量, 变形, 丑陋, 不合理的构图',
          aspectRatio: body.aspectRatio,
          numImages: 1,
          referenceImage: referenceImageUrl,
          referenceImages: referenceImageUrls,
          parameters: {
            steps: 30,
            cfgScale: 7.5,
            seed: Math.floor(Math.random() * 1000000),
          },
        } as ImageGenerationRequest,
        memberId,
        projectType: 'drama',
        projectId,
        assetType: 'frame_image',
        episodeNumber: body.episodeNumber,
      };

      const result = await this.imageProcessingService.process(request);

      if (result.images && result.images.length > 0) {
        return {
          success: true,
          data: {
            imageUrl: result.images[0],
            imageAssetId: result.assetIds?.[0],
            // 完整生成参数（process 已产生），作为图片元数据回传前端，落盘到 asset.data.metadata
            metadata: {
              prompt: result.prompt,
              type: result.type,
              modelId: result.modelId,
              ...result.metadata,
            },
          },
        };
      } else {
        throw new Error('图片生成失败，未返回图片');
      }
    } catch (error) {
      console.error(`[EpisodesService] 生成首帧图片失败:`, error);
      return {
        success: false,
        data: {
          imageUrl: '',
        },
      };
    }
  }

  async generateLastFrame(
    id: string,
    body: GenerateFrameImageRequest,
    memberId?: number,
    projectId?: string,
  ): Promise<GenerateFrameImageResponse> {
    console.log(
      `[API] POST /api/creator/episode/${id}/last-frame - 模型: ${body.model || 'SDXL'}, 片段ID: ${id}`,
    );

    const modelId = body.model || this.getDefaultImageModelId();
    const prompt = body.prompt;
    const globalPrompt = body.globalPrompt || '';
    const referenceImageUrl = body.referenceImageUrl;
    const referenceImageUrls = body.referenceImageUrls;

    try {
      const finalPrompt = globalPrompt ? `${globalPrompt}，${prompt}${IMAGE_USER_PRIORITY_NOTE}` : prompt;
      console.log(`[EpisodesService] 尾帧图片生成提示词: ${finalPrompt}`);
      if (referenceImageUrls && referenceImageUrls.length > 0) {
        console.log(
          `[EpisodesService] 尾帧使用参考图片: ${referenceImageUrls.join(', ')}`,
        );
      } else if (referenceImageUrl) {
        console.log(`[EpisodesService] 尾帧使用参考图片: ${referenceImageUrl}`);
      }

      const request: ImageProcessingRequest = {
        modelId,
        type: ImageProcessingType.GENERATION,
        data: {
          modelId,
          prompt: finalPrompt,
          negativePrompt: '模糊, 低质量, 变形, 丑陋, 不合理的构图',
          aspectRatio: body.aspectRatio,
          numImages: 1,
          referenceImage: referenceImageUrl,
          referenceImages: referenceImageUrls,
          parameters: {
            steps: 30,
            cfgScale: 7.5,
            seed: Math.floor(Math.random() * 1000000),
          },
        } as ImageGenerationRequest,
        memberId,
        projectType: 'drama',
        projectId,
        assetType: 'frame_image',
        episodeNumber: body.episodeNumber,
      };

      const result = await this.imageProcessingService.process(request);

      if (result.images && result.images.length > 0) {
        return {
          success: true,
          data: {
            imageUrl: result.images[0],
            imageAssetId: result.assetIds?.[0],
            // 完整生成参数（process 已产生），作为图片元数据回传前端，落盘到 asset.data.metadata
            metadata: {
              prompt: result.prompt,
              type: result.type,
              modelId: result.modelId,
              ...result.metadata,
            },
          },
        };
      } else {
        throw new Error('图片生成失败，未返回图片');
      }
    } catch (error) {
      console.error(`[EpisodesService] 生成尾帧图片失败:`, error);
      return {
        success: false,
        data: {
          imageUrl: '',
        },
      };
    }
  }

  async generateVideoWithFrames(
    id: string,
    body: GenerateVideoWithFramesRequest,
    memberId?: number,
    projectId?: string,
    /** 轮询模式：不传默认 SERVER_SIDE（队列处理器用）；无队列同步回退传 CLIENT_SIDE 立即返回 taskId */
    pollingMode?: PollingMode,
    /** Bull 处理器传入：重启防重（上一轮 taskId 续跑）+ taskId 持久化回调 */
    resume?: VideoResumeHooks,
  ): Promise<GenerateVideoWithFramesResponse> {
    console.log(
      `[API] POST /api/creator/episode/${id}/video-with-frames - 模型: ${body.model || this.getDefaultVideoModelId()}, 片段ID: ${id}`,
    );

    const modelId = this.resolveVideoModelId(body);

    try {
      const result = await this.videoProcessingService.processWithFrames({
        modelId,
        firstFrameUrl: body.firstFrameUrl,
        lastFrameUrl: body.lastFrameUrl,
        prompt: body.videoPrompt,
        generateAudio: body.generateAudio ?? true,
        ratio: body.ratio || 'adaptive',
        duration: body.duration || 5,
        resolution: body.resolution,
        frames: body.frames,
        seed: body.seed,
        cameraFixed: body.cameraFixed,
        serviceTier: body.serviceTier,
        executionExpiresAfter: body.executionExpiresAfter,
        returnLastFrame: body.returnLastFrame,
        callbackUrl: body.callbackUrl,
        safetyIdentifier: body.safetyIdentifier,
        draft: body.draft,
        draftTaskId: body.draftTaskId,
        tools: body.tools,
        referenceVideos: body.referenceVideos,
        referenceAudios: body.referenceAudios,
        // 片段ID:ComfyUI 适配器据此读写 minimaxh3_prompt_cache 专用表(H3 Context-IR)
        episodeId: id,
        memberId,
        projectType: 'drama',
        projectId,
        assetNaming: this.buildVideoAssetNaming(body),
        pollingMode,
        resumeTaskId: resume?.resumeTaskId,
        onTaskId: resume?.onTaskId,
      } as any);

      return {
        success: true,
        data: {
          videoUrl: result.videoUrl,
          taskId: result.taskId,
          tokens: result.tokens,
        },
      };
    } catch (error: any) {
      console.error(`[EpisodesService] 使用首尾帧生成视频失败:`, error);
      // 非可重试错误(配置类)透出真实原因,同 generateVideoWithReferences
      const surfacingMessage =
        error?.retryable === false && error?.message
          ? error.message
          : '系统繁忙，请稍后再试';
      return {
        success: false,
        message: surfacingMessage,
        data: {
          videoUrl: '',
          taskId: error?.taskId || '',
        },
      };
    }
  }

  async generateVideoWithReferences(
    id: string,
    body: GenerateVideoWithReferencesRequest,
    memberId?: number,
    projectId?: string,
    /** 轮询模式：不传默认 SERVER_SIDE（队列处理器用）；无队列同步回退传 CLIENT_SIDE 立即返回 taskId */
    pollingMode?: PollingMode,
    /** Bull 处理器传入：重启防重（上一轮 taskId 续跑）+ taskId 持久化回调 */
    resume?: VideoResumeHooks,
  ): Promise<GenerateVideoWithReferencesResponse> {
    let modelId = body.model || this.getDefaultVideoModelId();
    // 全能参考模式（references_to_video）要求模型支持 reference_image 能力。
    // 通过 model.json 的 supports 能力标志判断，禁止用硬编码模型 ID 列表（CLAUDE.md 约束 #9）。
    // 若指定模型不支持参考图，回退到默认视频模型。
    const modelSupports = this.modelMetadataService.getVariantSupports(modelId);
    if (modelSupports && modelSupports.reference_image === false) {
      console.log(
        `[EpisodesService] 模型 ${modelId} 不支持全能参考(reference_image)，回退到默认视频模型`,
      );
      modelId = this.getDefaultVideoModelId();
    }
    console.log(
      `[API] POST /api/creator/episode/${id}/video-with-references - 模型: ${modelId}, 片段ID: ${id}`,
    );
    console.log(
      `[EpisodesService] videoPrompt(first 200):`,
      (body.videoPrompt || '').substring(0, 200),
    );
    console.log(
      `[EpisodesService] referenceImageUrls(${body.referenceImageUrls?.length ?? 0}):`,
      body.referenceImageUrls,
    );
    console.log(
      `[EpisodesService] ratio=${body.ratio || '16:9'}, duration=${body.duration || 15}`,
    );

    try {
      // 排查日志:提交入口关键参数(与后续错误日志用 episodeId/modelId 关联)
      console.log(
        `[提交诊断] video-with-references 入口 episodeId=${id} modelId=${modelId} ratio=${body.ratio || '16:9'} duration=${body.duration || 15} resolution=${body.resolution || '(未传)'} refImages=${body.referenceImageUrls?.length ?? 0} refVideos=${body.referenceVideos?.length ?? 0} promptLen=${(body.videoPrompt || '').length}`,
      );
      const result = await this.videoProcessingService.processWithReferences({
        modelId,
        referenceImageUrls: body.referenceImageUrls,
        prompt: body.videoPrompt,
        ratio: body.ratio || '16:9',
        duration: body.duration || 15,
        resolution: body.resolution,
        frames: body.frames,
        seed: body.seed,
        cameraFixed: body.cameraFixed,
        serviceTier: body.serviceTier,
        executionExpiresAfter: body.executionExpiresAfter,
        returnLastFrame: body.returnLastFrame,
        callbackUrl: body.callbackUrl,
        safetyIdentifier: body.safetyIdentifier,
        draft: body.draft,
        memberId,
        projectType: 'drama',
        projectId,
        assetNaming: this.buildVideoAssetNaming(body, true),
        draftTaskId: body.draftTaskId,
        tools: body.tools,
        referenceVideos: body.referenceVideos,
        referenceAudios: body.referenceAudios,
        firstFrameUrl: body.firstFrameUrl,
        lastFrameUrl: body.lastFrameUrl,
        // 衍生尾帧后置拼接(H3 Context-IR 新契约):缺省=旧格式(尾帧在 referenceImageUrls 内)
        derivativeFirstFrames: body.derivativeFirstFrames,
        // 片段ID:ComfyUI 适配器据此读写 minimaxh3_prompt_cache 专用表(H3 Context-IR)
        episodeId: id,
        parameters: {
          referenceAudioMap: body.referenceAudioMap,
        },
        pollingMode,
        resumeTaskId: resume?.resumeTaskId,
        onTaskId: resume?.onTaskId,
      });
      console.log(
        `[EpisodesService] processWithReferences OK, videoUrl=${result.videoUrl ? 'YES' : 'NO'}, taskId=${result.taskId || '(none)'}`,
      );

      return {
        success: true,
        data: {
          videoUrl: result.videoUrl,
          taskId: result.taskId,
          tokens: result.tokens,
        },
      };
    } catch (error: any) {
      console.error(
        `[EpisodesService] 使用全能参考生成视频失败 episodeId=${id} modelId=${modelId}`,
      );
      console.error(`[EpisodesService] error message:`, error?.message);
      console.error(`[EpisodesService] error stack:`, error?.stack);
      // 排查日志:Error 之外的抛出(字符串/对象)message/stack 都为空,必须序列化原样
      console.error(
        `[EpisodesService] error serialized:`,
        (() => { try { return JSON.stringify(error)?.slice(0, 1000); } catch { return String(error); } })(),
      );
      console.error(
        `[EpisodesService] error response:`,
        error?.response?.data || error?.response || '(no axios response)',
      );
      // Bull 路径必须保留原始 code/details/retryable;同步 controller 仍走原响应契约
      if (resume) throw error;
      // 非可重试错误(配置类)透出真实原因,同 generateVideoWithReferences
      const surfacingMessage =
        error?.retryable === false && error?.message
          ? error.message
          : '系统繁忙，请稍后再试';
      return {
        success: false,
        message: surfacingMessage,
        data: {
          videoUrl: '',
          taskId: error?.taskId || '',
        },
      };
    }
  }

  /**
   * 取消视频生成任务:尽力而为地通知厂商(ComfyUI /interrupt + 删 history),
   * 失败不阻塞——前端已停止轮询,远端结果会被丢弃
   */
  async cancelVideoTask(
    taskId: string,
    modelId?: string,
  ): Promise<{ cancelled: boolean }> {
    const cancelled = await this.videoProcessingService.cancelVideoTask(
      taskId,
      modelId,
    );
    return { cancelled };
  }

  async queryVideoTaskStatus(
    id: string,
    taskId: string,
    modelId?: string,
    memberId?: number,
    projectId?: string,
    episodeNumber?: number,
    episodeIndex?: number,
    resolution?: string,
    referenceMode: boolean = false,
  ): Promise<any> {
    console.log(
      `[API] GET /api/creator/episode/${id}/video-task/${taskId} - 片段ID: ${id}, 任务ID: ${taskId}, 模型ID: ${modelId || '默认'}`,
    );

    try {
      // 透传 memberId/projectType/projectId，确保视频转存到正确的 OSS 目录
      // （缺失会导致路径回退为 unknown/unknown/unknown）
      //
      // 命名参数非法时**不让状态查询失败**（2026-11-07 修复）：
      // 命名只影响「完成态转存」的文件名，而查询失败会让前端把**正在生成**的任务
      // 直接判成失败（实测：页面刷新后 store 未加载完 → episodeIndex=-1 →
      // 后端严格校验抛错 → 任务立刻变成「错误:视频资产命名要求 episodeIndex 为大于等于 0 的整数」）。
      // 这里退回旧随机命名（文件名不带 E05/ep_N 前缀），任务继续正常轮询；
      // 提交路径仍保持严格校验（buildDramaVideoAssetNaming 直接抛错 → 提交前拦截）。
      const assetNaming = this.buildVideoAssetNaming(
        {
          episodeNumber,
          episodeIndex,
          model: modelId,
          resolution,
        },
        referenceMode,
        undefined,
        true,
      );

      const result = await this.videoProcessingService.queryTaskStatus(
        taskId,
        modelId,
        memberId,
        'drama',
        projectId,
        assetNaming,
      );

      return {
        success: true,
        data: {
          videoUrl: result.videoUrl || '',
          videoUrls: result.videoUrls,
          taskId: taskId,
          lastFrameUrl: result.lastFrameUrl,
          status: result.status,
          error: result.error,
          // 厂商原始返回全量 JSON，前端「查看详情」弹窗展示（fixes-20261021-06）
          errorDetail: result.errorDetail,
          createdAt: result.createdAt,
          updatedAt: result.updatedAt,
          seed: result.seed,
          resolution: result.resolution,
          ratio: result.ratio,
          duration: result.duration,
          frames: result.frames,
          framesPerSecond: result.framesPerSecond,
          generateAudio: result.generateAudio,
          draft: result.draft,
          draftTaskId: result.draftTaskId,
          serviceTier: result.serviceTier,
          executionExpiresAfter: result.executionExpiresAfter,
          usage: result.usage,
        },
      };
    } catch (error: any) {
      console.error(`[EpisodesService] 查询任务状态失败:`, error);
      // 任务真实失败（厂商返回 success:false / 抛错，含 ComfyUI 执行失败）时，
      // 必须把失败状态与错误透传给前端轮询，否则前端拿到笼统"系统繁忙"会当作
      // 可重试瞬态错误无限轮询直至超时（开源版 ComfyUI 失败任务卡轮询的根因）。
      // 仅当厂商连失败信息都无法给出（error 为空）时才按可重试瞬态处理。
      const failedMessage = error?.message || '';
      const isRealFailure =
        !!failedMessage &&
        failedMessage !== '系统繁忙，请稍后再试' &&
        !/超时|timeout|timed out/i.test(failedMessage);
      return {
        success: false,
        message: isRealFailure ? failedMessage : '系统繁忙，请稍后再试',
        data: {
          videoUrl: '',
          taskId: taskId,
          status: isRealFailure ? 'failed' : undefined,
          error: isRealFailure ? { message: failedMessage } : undefined,
        },
      };
    }
  }
}
