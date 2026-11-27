import {
  Body,
  Get,
  HttpException,
  HttpStatus,
  Optional,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiResponse } from '@nestjs/swagger';
import { InjectQueue } from '@nestjs/bull';
import { InjectRepository } from '@nestjs/typeorm';
import type { Queue } from 'bull';
import { Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import type { Response } from 'express';
import { createReadStream } from 'fs';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { getMemberEnvValue } from '@/shared/member-env/member-env.context';
import { ImageProcessingService } from '@/shared/processing/image/image-processing.service';
import { VideoProcessingService } from '@/shared/processing/video/video-processing.service';
import { ModelMetadataService } from '@/shared/ai/application/model-metadata.service';
import { WorkspaceService } from '@/modules/workspace/application/services/workspace.service';
import { AiGenerationUtilsService } from '@/shared/application/services/ai-generation-utils.service';
import { PresetService } from '@/shared/application/services/preset.service';
import { AsyncTaskService } from '@/shared/application/services/async-task.service';

/**
 * AI 生成控制器基类
 * 封装广告/MV/短剧等场景共用的 AI 生成端点，消除 Controller 层重复代码
 */
export abstract class AiGenerationBaseController {
  protected readonly accessKeyId: string;
  protected readonly accessKeySecret: string;

  /**
   * 阿里语音识别 Key(SaaS 模式感知,getter 每次现取):
   * 有会员上下文时用该会员自备的 ALIYUN_NLS_APP_KEY(严格自备),无上下文回退 env。
   * controller 是单例,禁止构造函数缓存(并发请求会串凭据)。
   */
  protected get nlsAppKey(): string {
    return getMemberEnvValue('ALIYUN_NLS_APP_KEY');
  }

  constructor(
    protected readonly imageProcessingService: ImageProcessingService,
    protected readonly videoProcessingService: VideoProcessingService,
    protected readonly modelMetadataService: ModelMetadataService,
    protected readonly workspaceService: WorkspaceService,
    protected readonly utilsService: AiGenerationUtilsService,
    protected readonly presetService: PresetService,
    protected readonly asyncTaskService: AsyncTaskService,
    @Optional()
    @InjectQueue('creator-ai-generation')
    protected readonly aiQueue?: Queue,
  ) {
    this.accessKeyId = process.env.ALIYUN_NLS_ACCESS_KEY_ID || '';
    this.accessKeySecret = process.env.ALIYUN_NLS_ACCESS_KEY_SECRET || '';
  }

  /** 子类提供 PromptsService */
  protected abstract get promptsService(): any;
  /** 子类提供 ProcessingService */
  protected abstract get processingService(): any;
  /** 子类提供 category（advertisement / mv 等） */
  protected abstract get category(): string;
  /** 子类提供控制器名称（用于日志） */
  protected abstract get controllerName(): string;
  /** 头像生成使用的 prompt key */
  protected abstract getAvatarPromptKey(): string;
  /** 构建视频生成提示词（广告加 systemPrompt，MV 不加） */
  protected abstract buildVideoPrompt(videoPrompt: string): string;
  /** 获取预设合法类型列表 */
  protected abstract getPresetValidTypes(): string[];

  // ============ 委托给 utilsService 的快捷方法 ============

  protected maskApiKey(value: string): string {
    return this.utilsService.maskApiKey(value);
  }

  protected getDefaultImageModelId(): string {
    return this.utilsService.getDefaultImageModelId();
  }

  protected getDefaultVideoModelId(): string {
    return this.utilsService.getDefaultVideoModelId();
  }

  protected calcImageSize(aspectRatio: string): {
    width: number;
    height: number;
  } {
    return this.utilsService.calcImageSize(aspectRatio);
  }

  // ============ 首帧/尾帧生成接口 ============

  @Post(':segmentId/first-frame')
  @ApiOperation({
    summary: '生成首帧图片',
    description: '为指定片段生成首帧图片',
  })
  @ApiResponse({ status: 200, description: '成功生成首帧图片' })
  async generateFirstFrame(
    @Param('segmentId') segmentId: string,
    @Body()
    body: {
      prompt: string;
      model?: string;
      referenceImageUrls?: string[];
      aspectRatio?: string;
      preview?: boolean;
      async?: boolean;
      projectId?: string;
    },
    @CurrentUser('id') memberId: number,
  ) {
    console.log(
      `[API] POST /api/creator/${this.category}/${segmentId}/first-frame - 模型: ${body.model || '默认'}${body.async ? ' [async]' : ''}`,
    );

    const modelId = body.model || this.getDefaultImageModelId();
    const { width, height } = this.calcImageSize(body.aspectRatio || '16:9');
    const systemPrompt = this.promptsService.loadPrompt('FIRST_FRAME');
    const finalPrompt = `${systemPrompt}。${body.prompt}`;

    if (body.preview) {
      const preview = this.imageProcessingService.buildPreview(modelId, {
        prompt: finalPrompt,
        width,
        height,
        negativePrompt: '模糊, 低质量, 变形, 丑陋, 不合理的构图',
        numImages: 1,
        referenceImages: body.referenceImageUrls,
        parameters: {
          steps: 30,
          cfgScale: 7.5,
        },
      });
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: `/api/creator/${this.category}/:segmentId/first-frame`,
              body: {
                prompt: body.prompt,
                model: body.model,
                referenceImageUrls: body.referenceImageUrls,
                aspectRatio: body.aspectRatio,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      };
    }

    return this.asyncTaskService.execute({
      async: body.async,
      aiQueue: this.aiQueue,
      memberId,
      modelId,
      taskType: `${this.category}-first-frame`,
      jobType: `${this.category}-generate-first-frame`,
      jobPayload: {
        segmentId,
        prompt: body.prompt,
        model: body.model,
        referenceImageUrls: body.referenceImageUrls,
        aspectRatio: body.aspectRatio,
      },
      syncExecutor: () =>
        this.processingService.generateFirstFrame(
          segmentId,
          body,
          memberId,
          body.projectId,
        ),
      extractTaskId: (result: any) => result?.data?.taskId,
      fallbackTaskId: `${this.category}-first-frame-${Date.now()}`,
      projectType: this.category,
      projectId: body.projectId,
    });
  }

  @Post(':segmentId/last-frame')
  @ApiOperation({
    summary: '生成尾帧图片',
    description: '为指定片段生成尾帧图片',
  })
  @ApiResponse({ status: 200, description: '成功生成尾帧图片' })
  async generateLastFrame(
    @Param('segmentId') segmentId: string,
    @Body()
    body: {
      prompt: string;
      model?: string;
      referenceImageUrls?: string[];
      aspectRatio?: string;
      preview?: boolean;
      async?: boolean;
      projectId?: string;
    },
    @CurrentUser('id') memberId: number,
  ) {
    console.log(
      `[API] POST /api/creator/${this.category}/${segmentId}/last-frame - 模型: ${body.model || '默认'}${body.async ? ' [async]' : ''}`,
    );

    const modelId = body.model || this.getDefaultImageModelId();
    const { width, height } = this.calcImageSize(body.aspectRatio || '16:9');
    const systemPrompt = this.promptsService.loadPrompt('LAST_FRAME');
    const finalPrompt = `${systemPrompt}。${body.prompt}`;

    if (body.preview) {
      const preview = this.imageProcessingService.buildPreview(modelId, {
        prompt: finalPrompt,
        width,
        height,
        negativePrompt: '模糊, 低质量, 变形, 丑陋, 不合理的构图',
        numImages: 1,
        referenceImages: body.referenceImageUrls,
        parameters: {
          steps: 30,
          cfgScale: 7.5,
        },
      });
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: `/api/creator/${this.category}/:segmentId/last-frame`,
              body: {
                prompt: body.prompt,
                model: body.model,
                referenceImageUrls: body.referenceImageUrls,
                aspectRatio: body.aspectRatio,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      };
    }

    return this.asyncTaskService.execute({
      async: body.async,
      aiQueue: this.aiQueue,
      memberId,
      modelId,
      taskType: `${this.category}-last-frame`,
      jobType: `${this.category}-generate-last-frame`,
      jobPayload: {
        segmentId,
        prompt: body.prompt,
        model: body.model,
        referenceImageUrls: body.referenceImageUrls,
        aspectRatio: body.aspectRatio,
      },
      syncExecutor: () =>
        this.processingService.generateLastFrame(
          segmentId,
          body,
          memberId,
          body.projectId,
        ),
      extractTaskId: (result: any) => result?.data?.taskId,
      fallbackTaskId: `${this.category}-last-frame-${Date.now()}`,
      projectType: this.category,
      projectId: body.projectId,
    });
  }

  // ============ 头像/场景/形象照生成接口 ============

  @Post('singer-avatar')
  @ApiOperation({
    summary: '生成歌手头像',
    description: '为歌手生成头像图片',
  })
  @ApiResponse({ status: 200, description: '成功生成头像' })
  async generateSingerAvatar(
    @Body() body: any,
    @CurrentUser('id') memberId: number,
  ) {
    const defaultModelId = await this.getDefaultImageModelId();
    const modelId = body.model || defaultModelId;
    console.log(
      `[API] POST /api/creator/${this.category}/singer-avatar - 模型: ${modelId}${body.async ? ' [async]' : ''}`,
    );
    const avatarPrompt = body.avatarPrompt;
    const globalPrompt = body.globalPrompt || '';

    const systemPrompt = this.promptsService.loadPrompt(
      this.getAvatarPromptKey(),
    );
    const finalPrompt = globalPrompt
      ? `${globalPrompt}，${systemPrompt}，${avatarPrompt}`
      : `${systemPrompt}，${avatarPrompt}`;

    if (body.preview) {
      const preview = this.imageProcessingService.buildPreview(modelId, {
        prompt: finalPrompt,
        width: 2048,
        height: 2048,
        negativePrompt: this.promptsService.loadPrompt('SINGER_SCENE_NEGATIVE'),
        numImages: 1,
        parameters: {
          steps: 30,
          cfgScale: 7.5,
        },
      });
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: `/api/creator/${this.category}/singer-avatar`,
              body: {
                avatarPrompt: body.avatarPrompt,
                model: body.model,
                globalPrompt: body.globalPrompt,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      } as any;
    }

    return this.asyncTaskService.execute({
      async: body.async,
      aiQueue: this.aiQueue,
      memberId,
      modelId,
      taskType: `${this.category}-avatar`,
      jobType: `${this.category}-generate-avatar`,
      jobPayload: {
        avatarPrompt: body.avatarPrompt,
        model: body.model,
        globalPrompt: body.globalPrompt,
      },
      syncExecutor: () =>
        this.processingService.generateSingerAvatar(
          body,
          memberId,
          body.projectId,
        ) as Promise<any>,
      extractTaskId: (result: any) => result?.data?.taskId,
      fallbackTaskId: `${this.category}-avatar-${Date.now()}`,
      projectType: this.category,
      projectId: body.projectId,
    }) as any;
  }

  @Post('singer-scenes')
  @ApiOperation({
    summary: '生成场景氛围图',
    description: '生成纯环境场景氛围图，不含人物、动物等动态内容',
  })
  @ApiResponse({ status: 200, description: '成功生成场景图片' })
  async generateSingerScenes(
    @Body() body: any,
    @CurrentUser('id') memberId: number,
  ) {
    const defaultModelId = await this.getDefaultImageModelId();
    const modelId = body.model || defaultModelId;
    console.log(
      `[API] POST /api/creator/${this.category}/singer-scenes - 模型: ${modelId}${body.async ? ' [async]' : ''}`,
    );
    const scenePrompt = body.scenePrompt;
    const globalPrompt = body.globalPrompt || '';
    const count = 1;
    const aspectRatio = body.aspectRatio || '16:9';
    const { width, height } = this.calcImageSize(aspectRatio);

    const systemPrompt = this.promptsService.loadPrompt('SINGER_SCENE');
    const finalPrompt = globalPrompt
      ? `${globalPrompt}，${systemPrompt}，${scenePrompt}`
      : `${systemPrompt}，${scenePrompt}`;

    if (body.preview) {
      const preview = this.imageProcessingService.buildPreview(modelId, {
        prompt: finalPrompt,
        width,
        height,
        negativePrompt: this.promptsService.loadPrompt('SINGER_SCENE_NEGATIVE'),
        numImages: count,
        parameters: {
          steps: 30,
          cfgScale: 7.5,
        },
      });
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: `/api/creator/${this.category}/singer-scenes`,
              body: {
                avatarUrl: body.avatarUrl,
                scenePrompt: body.scenePrompt,
                model: body.model,
                count: body.count,
                aspectRatio: body.aspectRatio,
                globalPrompt: body.globalPrompt,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      } as any;
    }

    return this.asyncTaskService.execute({
      async: body.async,
      aiQueue: this.aiQueue,
      memberId,
      modelId,
      taskType: `${this.category}-scenes`,
      jobType: `${this.category}-generate-scenes`,
      jobPayload: {
        scenePrompt: body.scenePrompt,
        model: body.model,
        globalPrompt: body.globalPrompt,
        aspectRatio: body.aspectRatio,
      },
      syncExecutor: () =>
        this.processingService.generateSingerScenes(
          body,
          memberId,
          body.projectId,
        ) as Promise<any>,
      extractTaskId: (result: any) => result?.data?.taskId,
      fallbackTaskId: `${this.category}-scenes-${Date.now()}`,
      projectType: this.category,
      projectId: body.projectId,
    }) as any;
  }

  @Post('singer-portraits')
  @ApiOperation({
    summary: '生成歌手形象照',
    description: '基于歌手头像参考图生成白底形象照',
  })
  @ApiResponse({ status: 200, description: '成功生成形象照' })
  async generateSingerPortraits(
    @Body() body: any,
    @CurrentUser('id') memberId: number,
  ) {
    const defaultModelId = await this.getDefaultImageModelId();
    const modelId = body.model || defaultModelId;
    console.log(
      `[API] POST /api/creator/${this.category}/singer-portraits - 模型: ${modelId}${body.async ? ' [async]' : ''}`,
    );
    const portraitPrompt = body.portraitPrompt;
    const globalPrompt = body.globalPrompt || '';
    const avatarUrl = body.avatarUrl;
    const count = 1;
    const aspectRatio = body.aspectRatio || '3:4';
    const { width, height } = this.calcImageSize(aspectRatio);

    const systemPrompt = this.promptsService.loadPrompt('SINGER_PORTRAIT');
    const finalPrompt = globalPrompt
      ? `${globalPrompt}，${systemPrompt}，${portraitPrompt}`
      : `${systemPrompt}，${portraitPrompt}`;

    if (body.preview) {
      const preview = this.imageProcessingService.buildPreview(modelId, {
        prompt: finalPrompt,
        width,
        height,
        negativePrompt: this.promptsService.loadPrompt(
          'SINGER_PORTRAIT_NEGATIVE',
        ),
        numImages: count,
        referenceImage: avatarUrl,
        parameters: {
          steps: 30,
          cfgScale: 7.5,
        },
      });
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: `/api/creator/${this.category}/singer-portraits`,
              body: {
                avatarUrl: body.avatarUrl,
                portraitPrompt: body.portraitPrompt,
                model: body.model,
                count: body.count,
                aspectRatio: body.aspectRatio,
                globalPrompt: body.globalPrompt,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      } as any;
    }

    return this.asyncTaskService.execute({
      async: body.async,
      aiQueue: this.aiQueue,
      memberId,
      modelId,
      taskType: `${this.category}-portraits`,
      jobType: `${this.category}-generate-portraits`,
      jobPayload: {
        avatarUrl: body.avatarUrl,
        portraitPrompt: body.portraitPrompt,
        model: body.model,
        globalPrompt: body.globalPrompt,
        aspectRatio: body.aspectRatio,
      },
      syncExecutor: () =>
        this.processingService.generateSingerPortraits(
          body,
          memberId,
          body.projectId,
        ) as Promise<any>,
      extractTaskId: (result: any) => result?.data?.taskId,
      fallbackTaskId: `${this.category}-portraits-${Date.now()}`,
      projectType: this.category,
      projectId: body.projectId,
    }) as any;
  }

  // ============ 视频生成接口 ============

  @Post(':segmentId/multimodal-video')
  @ApiOperation({
    summary: '全能参考视频生成',
    description: '使用参考图片生成视频片段',
  })
  @ApiResponse({ status: 200, description: '成功生成视频' })
  @ApiResponse({ status: 400, description: '参数错误' })
  async generateMultimodalVideo(
    @Param('segmentId') segmentId: string,
    @Body() body: any,
    @CurrentUser('id') memberId: number,
  ) {
    console.log(
      `[API] POST /api/creator/${this.category}/${segmentId}/multimodal-video - 模型: ${body.model || 'default'}${body.async ? ' [async]' : ''}`,
    );

    const systemPrompt = this.promptsService.loadPrompt('MULTIMODAL_VIDEO');
    let finalPrompt = `${systemPrompt}\n\n用户描述：\n${body.videoPrompt}`;
    if (body.referenceAudioUrls && body.referenceAudioUrls.length > 0) {
      finalPrompt += '\n\n当前唱的歌曲是[音频1]';
    }
    const modelId = body.model || this.getDefaultVideoModelId();

    if (body.preview) {
      const preview = this.videoProcessingService.buildPreview(
        modelId,
        'references_to_video',
        {
          prompt: finalPrompt,
          referenceImageUrls: body.referenceImageUrls,
          referenceAudioUrls: body.referenceAudioUrls,
          ratio: body.ratio || '16:9',
          duration: body.duration || 12,
          generateAudio: true,
        },
      );
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: `/api/creator/${this.category}/:segmentId/multimodal-video`,
              body: {
                videoPrompt: body.videoPrompt,
                model: body.model,
                referenceImageUrls: body.referenceImageUrls,
                referenceAudioUrls: body.referenceAudioUrls,
                ratio: body.ratio,
                duration: body.duration,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      } as any;
    }

    return this.asyncTaskService.execute({
      async: body.async,
      aiQueue: this.aiQueue,
      memberId,
      modelId,
      taskType: `${this.category}-multimodal-video`,
      jobType: `${this.category}-generate-multimodal-video`,
      jobPayload: {
        segmentId,
        videoPrompt: body.videoPrompt,
        model: body.model,
        referenceImageUrls: body.referenceImageUrls,
        referenceAudioUrls: body.referenceAudioUrls,
        ratio: body.ratio,
        duration: body.duration,
      },
      syncExecutor: () =>
        this.processingService.generateMultimodalVideo(
          segmentId,
          body,
          memberId,
          body.projectId,
        ) as Promise<any>,
      extractTaskId: (result: any) => result?.data?.taskId,
      fallbackTaskId: `${this.category}-multimodal-video-${Date.now()}`,
      projectType: this.category,
      projectId: body.projectId,
    }) as any;
  }

  @Post(':segmentId/video')
  @ApiOperation({
    summary: '视频生成（纯提示词模式）',
    description: '使用纯提示词生成视频片段',
  })
  @ApiResponse({ status: 200, description: '成功生成视频' })
  @ApiResponse({ status: 400, description: '参数错误' })
  async generateVideo(
    @Param('segmentId') segmentId: string,
    @Body()
    body: {
      videoPrompt: string;
      model?: string;
      duration?: number;
      ratio?: string;
      preview?: boolean;
      async?: boolean;
      projectId?: string;
    },
    @CurrentUser('id') memberId: number,
  ) {
    console.log(
      `[API] POST /api/creator/${this.category}/${segmentId}/video - 模型: ${body.model || 'default'}${body.async ? ' [async]' : ''}`,
    );

    const modelId = body.model || this.getDefaultVideoModelId();
    const finalPrompt = this.buildVideoPrompt(body.videoPrompt);

    if (body.preview) {
      const preview = this.videoProcessingService.buildPreview(
        modelId,
        'text_to_video',
        {
          prompt: finalPrompt,
          ratio: body.ratio || '16:9',
          duration: body.duration || 12,
          generateAudio: true,
        },
      );
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: `/api/creator/${this.category}/:segmentId/video`,
              body: {
                videoPrompt: body.videoPrompt,
                model: body.model,
                duration: body.duration,
                ratio: body.ratio,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      };
    }

    return this.asyncTaskService.execute({
      async: body.async,
      aiQueue: this.aiQueue,
      memberId,
      modelId,
      taskType: `${this.category}-video`,
      jobType: `${this.category}-generate-video`,
      jobPayload: {
        segmentId,
        videoPrompt: body.videoPrompt,
        model: body.model,
        duration: body.duration,
        ratio: body.ratio,
      },
      syncExecutor: () =>
        this.processingService.generateVideo(
          segmentId,
          body,
          memberId,
          body.projectId,
        ),
      extractTaskId: (result: any) => result?.data?.taskId,
      fallbackTaskId: `${this.category}-video-${Date.now()}`,
      projectType: this.category,
      projectId: body.projectId,
    });
  }

  @Post(':segmentId/video-with-frames')
  @ApiOperation({
    summary: '视频生成（首尾帧模式）',
    description: '使用首帧和尾帧图片生成视频片段',
  })
  @ApiResponse({ status: 200, description: '成功生成视频' })
  @ApiResponse({ status: 400, description: '参数错误' })
  async generateVideoWithFrames(
    @Param('segmentId') segmentId: string,
    @Body()
    body: {
      videoPrompt: string;
      firstFrameUrl: string;
      lastFrameUrl?: string;
      model?: string;
      duration?: number;
      ratio?: string;
      preview?: boolean;
      async?: boolean;
      projectId?: string;
    },
    @CurrentUser('id') memberId: number,
  ) {
    console.log(
      `[API] POST /api/creator/${this.category}/${segmentId}/video-with-frames - 模型: ${body.model || 'default'}${body.async ? ' [async]' : ''}`,
    );

    const modelId = body.model || this.getDefaultVideoModelId();
    const finalPrompt = this.buildVideoPrompt(body.videoPrompt);

    if (body.preview) {
      const preview = this.videoProcessingService.buildPreview(
        modelId,
        'frames_to_video',
        {
          prompt: finalPrompt,
          firstFrameUrl: body.firstFrameUrl,
          lastFrameUrl: body.lastFrameUrl,
          ratio: body.ratio || '16:9',
          duration: body.duration || 12,
          generateAudio: true,
        },
      );
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: `/api/creator/${this.category}/:segmentId/video-with-frames`,
              body: {
                videoPrompt: body.videoPrompt,
                firstFrameUrl: body.firstFrameUrl,
                lastFrameUrl: body.lastFrameUrl,
                model: body.model,
                duration: body.duration,
                ratio: body.ratio,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      };
    }

    return this.asyncTaskService.execute({
      async: body.async,
      aiQueue: this.aiQueue,
      memberId,
      modelId,
      taskType: `${this.category}-video-with-frames`,
      jobType: `${this.category}-generate-video-with-frames`,
      jobPayload: {
        segmentId,
        videoPrompt: body.videoPrompt,
        firstFrameUrl: body.firstFrameUrl,
        lastFrameUrl: body.lastFrameUrl,
        model: body.model,
        duration: body.duration,
        ratio: body.ratio,
      },
      syncExecutor: () =>
        this.processingService.generateVideoWithFrames(
          segmentId,
          body,
          memberId,
          body.projectId,
        ),
      extractTaskId: (result: any) => result?.data?.taskId,
      fallbackTaskId: `${this.category}-video-with-frames-${Date.now()}`,
      projectType: this.category,
      projectId: body.projectId,
    });
  }

  // ============ 语音识别接口 ============

  @Post('speech-recognition')
  @ApiOperation({
    summary: '音乐语音识别',
    description: '上传音频文件，自动识别歌词文本（支持任意长度音频）',
  })
  @ApiResponse({ status: 200, description: '成功识别' })
  async speechRecognition(
    @Body() body: any,
    @CurrentUser('id') memberId: number,
  ) {
    console.log(
      `[API] POST /api/creator/${this.category}/speech-recognition${body.async ? ' [async]' : ''}`,
    );

    const audioData = body.audioBase64 || '';

    if (body.async) {
      if (!this.aiQueue) {
        return this.processingService.speechRecognition(body);
      }
      try {
        const job = await this.aiQueue.add(
          `${this.category}-speech-recognition`,
          {
            memberId,
            audioBase64: audioData,
            audioUrl: body.audioUrl,
            fileName: body.fileName,
          },
          { jobId: randomUUID() },
        );
        return {
          success: true,
          data: { jobId: job.id, status: 'queued' },
        } as any;
      } catch (error: any) {
        console.error('[SpeechRecognition] 队列投递失败:', error);
        return {
          success: false,
          data: { text: '' },
          message: error?.message || '任务投递失败',
        };
      }
    }

    try {
      if (!this.nlsAppKey) {
        throw new Error('ALIYUN_NLS_APP_KEY (DashScope API Key) 未配置');
      }

      if (!audioData) {
        throw new Error('音频数据为空');
      }

      if (body.preview) {
        return {
          success: true,
          data: {
            preview: {
              local: {
                endpoint: `/api/creator/${this.category}/speech-recognition`,
                body: {
                  audioBase64: '[audio-base64]',
                  fileName: body.fileName,
                },
              },
              remote: {
                baseUrl:
                  'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${this.maskApiKey(this.nlsAppKey)}`,
                },
                body: {
                  model: 'qwen3-asr-flash',
                  messages: [
                    {
                      role: 'user',
                      content: [
                        {
                          type: 'input_audio',
                          input_audio: {
                            data: '[audio-base64]',
                          },
                        },
                      ],
                    },
                  ],
                  stream: false,
                  asr_options: {
                    language: 'zh',
                    enable_itn: false,
                  },
                },
              },
            },
          },
        } as any;
      }

      console.log(
        `[SpeechRecognition] 调用 DashScope qwen3-asr-flash, 音频数据长度: ${audioData.length}`,
      );

      const response = await fetch(
        'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.nlsAppKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: 'qwen3-asr-flash',
            messages: [
              {
                role: 'user',
                content: [
                  {
                    type: 'input_audio',
                    input_audio: {
                      data: audioData,
                    },
                  },
                ],
              },
            ],
            stream: false,
            asr_options: {
              language: 'zh',
              enable_itn: false,
            },
          }),
        },
      );

      if (!response.ok) {
        const text = await response.text();
        throw new Error(`DashScope ASR 请求失败: ${response.status} ${text}`);
      }

      const result = await response.json();
      const text = result?.choices?.[0]?.message?.content || '';
      console.log(`[SpeechRecognition] 识别完成, 文本长度: ${text.length}`);

      return {
        success: true,
        data: { text },
      };
    } catch (error: any) {
      console.error('[SpeechRecognition] 识别失败:', error);
      return {
        success: false,
        data: { text: '' },
        message: error?.message || '语音识别失败',
      };
    }
  }

  // ============ 预设/模板/任务查询接口 ============

  @Get('presets/:type')
  @ApiOperation({
    summary: '获取预设选项',
    description: '获取头像或场景预设选项JSON',
  })
  @ApiResponse({ status: 200, description: '成功返回预设数据' })
  @ApiResponse({ status: 404, description: '预设类型不存在' })
  async getPresets(@Param('type') type: string) {
    const data = await this.presetService.getPresets(
      this.category,
      type,
      this.getPresetValidTypes(),
    );
    return { success: true, data };
  }

  @Get('prompt-templates')
  @ApiOperation({
    summary: '获取提示词模板',
    description: '获取常用提示词模板',
  })
  @ApiResponse({ status: 200, description: '成功返回提示词模板' })
  @ApiResponse({ status: 404, description: '模板文件不存在' })
  async getPromptTemplates() {
    const data = await this.presetService.getPromptTemplates(this.category);
    return { success: true, data };
  }

  @Get('video-task/:taskId')
  @ApiOperation({
    summary: '查询视频任务状态',
    description: '查询视频生成任务的状态',
  })
  @ApiResponse({ status: 200, description: '成功返回任务状态' })
  @ApiResponse({ status: 404, description: '任务不存在' })
  async queryVideoTaskStatus(
    @Param('taskId') taskId: string,
    @Query('modelId') modelId?: string,
  ) {
    console.log(
      `[API] GET /api/creator/${this.category}/video-task/${taskId} - 模型: ${modelId || '默认'}`,
    );

    try {
      const result = await this.videoProcessingService.queryTaskStatus(
        taskId,
        modelId,
      );
      return { success: true, data: result };
    } catch (error: any) {
      console.error(`[${this.controllerName}] 查询视频任务状态失败:`, error);
      return {
        success: false,
        data: {},
        message: error?.message || '查询任务状态失败',
      };
    }
  }


  // ============ 导出接口 ============

  @Post('export-zip/:projectId')
  @ApiOperation({
    summary: '导出为 zip',
    description: '下载包含 workflow.json 和所有资产图片的 zip 文件',
  })
  @ApiResponse({ status: 200, description: '返回 zip 文件流' })
  @ApiResponse({ status: 500, description: '导出失败' })
  async exportMvZip(
    @Param('projectId') projectId: string,
    @Body() body: { workflowData: Record<string, any> },
    @Res() res: Response,
    @CurrentUser('id') memberId: number,
  ) {
    try {
      const { workflowData } = body;
      const { zipPath, savedImages } =
        await this.workspaceService.exportWorkflowZip(
          projectId,
          workflowData,
          this.category,
          memberId,
        );

      const stat = await fs.stat(zipPath);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${projectId}.zip"`,
      );
      res.setHeader('Content-Length', stat.size);

      const stream = createReadStream(zipPath);
      stream.pipe(res);

      stream.on('close', async () => {
        try {
          await fs.unlink(zipPath);
        } catch (e) {
          console.warn('[exportMvZip] 清理 zip 文件失败:', e);
        }
      });

      stream.on('error', (err) => {
        console.error('[exportMvZip] 流读取错误:', err);
        if (!res.headersSent) {
          res
            .status(500)
            .json({ success: false, message: 'zip 文件流读取失败' });
        }
      });
    } catch (error) {
      console.error('[exportMvZip] 导出失败:', error);
      throw new HttpException(
        {
          success: false,
          message: `导出失败: ${error instanceof Error ? error.message : '未知错误'}`,
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }
}
