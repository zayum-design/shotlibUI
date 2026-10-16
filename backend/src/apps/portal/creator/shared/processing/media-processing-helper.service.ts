import { Injectable } from '@nestjs/common';
import { ImageProcessingService } from './image/image-processing.service';
import { VideoProcessingService } from './video/video-processing.service';
import {
  ImageProcessingType,
  ImageGenerationRequest,
} from './dto/image-processing.dto';

/**
 * 媒体处理辅助服务
 * 封装广告/MV/短剧等场景共用的图片/视频生成底层调用
 */
@Injectable()
export class MediaProcessingHelperService {
  constructor(
    private readonly imageProcessingService: ImageProcessingService,
    private readonly videoProcessingService: VideoProcessingService,
  ) {}

  /**
   * 生成单张图片
   */
  async generateImage(options: {
    modelId: string;
    prompt: string;
    width: number;
    height: number;
    negativePrompt?: string;
    numImages?: number;
    referenceImages?: string[];
    referenceImage?: string;
    memberId?: number;
    projectType?: string;
    projectId?: string;
  }): Promise<string[]> {
    const request = {
      modelId: options.modelId,
      type: ImageProcessingType.GENERATION,
      data: {
        modelId: options.modelId,
        prompt: options.prompt,
        negativePrompt:
          options.negativePrompt || '模糊, 低质量, 变形, 丑陋, 不合理的构图',
        width: options.width,
        height: options.height,
        numImages: options.numImages || 1,
        referenceImages: options.referenceImages,
        referenceImage: options.referenceImage,
        parameters: {
          steps: 30,
          cfgScale: 7.5,
          seed: Math.floor(Math.random() * 1000000),
        },
      } as ImageGenerationRequest,
      memberId: options.memberId,
      projectType: options.projectType,
      projectId: options.projectId,
    };

    const result = await this.imageProcessingService.process(request);
    return result.images || [];
  }

  /**
   * 文本生成视频
   */
  async generateTextToVideo(options: {
    modelId: string;
    prompt: string;
    duration?: number;
    ratio?: string;
    generateAudio?: boolean;
    memberId?: number;
    projectType?: string;
    projectId?: string;
  }): Promise<{
    videoUrl?: string;
    taskId?: string;
    tokens?: Record<string, any>;
  }> {
    const result = await this.videoProcessingService.generate({
      modelId: options.modelId,
      mode: 'text_to_video',
      prompt: options.prompt,
      duration: options.duration || 12,
      ratio: options.ratio || '16:9',
      generateAudio: options.generateAudio ?? true,
      memberId: options.memberId,
      projectType: options.projectType,
      projectId: options.projectId,
    } as any);
    return {
      videoUrl: result.videoUrl,
      taskId: result.taskId,
      tokens: result.tokens,
    };
  }

  /**
   * 首尾帧生成视频
   */
  async generateVideoWithFrames(options: {
    modelId: string;
    prompt: string;
    firstFrameUrl: string;
    lastFrameUrl?: string;
    duration?: number;
    ratio?: string;
    generateAudio?: boolean;
    memberId?: number;
    projectType?: string;
    projectId?: string;
  }): Promise<{
    videoUrl?: string;
    taskId?: string;
    tokens?: Record<string, any>;
  }> {
    const result = await this.videoProcessingService.processWithFrames({
      modelId: options.modelId,
      firstFrameUrl: options.firstFrameUrl,
      lastFrameUrl: options.lastFrameUrl,
      prompt: options.prompt,
      ratio: options.ratio || '16:9',
      duration: options.duration || 12,
      generateAudio: options.generateAudio ?? true,
      memberId: options.memberId,
      projectType: options.projectType,
      projectId: options.projectId,
    } as any);
    return {
      videoUrl: result.videoUrl,
      taskId: result.taskId,
      tokens: result.tokens,
    };
  }

  /**
   * 多模态参考生成视频
   */
  async generateMultimodalVideo(options: {
    modelId: string;
    prompt: string;
    referenceImageUrls?: string[];
    referenceAudioUrls?: string[];
    referenceAudioMap?: Record<string, string>;
    duration?: number;
    ratio?: string;
    memberId?: number;
    projectType?: string;
    projectId?: string;
  }): Promise<{
    videoUrl?: string;
    taskId?: string;
    tokens?: Record<string, any>;
  }> {
    const result = await this.videoProcessingService.processWithReferences({
      modelId: options.modelId,
      referenceImageUrls: options.referenceImageUrls || [],
      referenceAudios: options.referenceAudioUrls || [],
      prompt: options.prompt,
      ratio: options.ratio || '16:9',
      duration: options.duration || 12,
      parameters: options.referenceAudioMap
        ? { referenceAudioMap: options.referenceAudioMap }
        : undefined,
      memberId: options.memberId,
      projectType: options.projectType,
      projectId: options.projectId,
    } as any);
    return {
      videoUrl: result.videoUrl,
      taskId: result.taskId,
      tokens: result.tokens,
    };
  }

  /**
   * 轮询视频任务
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
    return this.videoProcessingService.pollVideoTask(
      taskId,
      modelId,
      onProgress,
      memberId,
      projectType,
      projectId,
      jobId,
    );
  }
}
