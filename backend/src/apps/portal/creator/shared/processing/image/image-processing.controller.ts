import {
  Controller,
  Post,
  Body,
  HttpCode,
  HttpStatus,
  HttpException,
  Optional,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBody } from '@nestjs/swagger';
import type { Queue } from 'bull';
import { InjectQueue } from '@nestjs/bull';
import { randomUUID } from 'crypto';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import {
  ImageProcessingRequest,
  ImageProcessingResponse,
} from '@/shared/processing/dto/image-processing.dto';
import { ImageProcessingService } from './image-processing.service';
import { ModelMetadataService } from '@/shared/ai/application/model-metadata.service';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import { CostPolicy } from '@/shared/billing/cost-policy';

@Controller('api/creator/image-processing')
@ApiTags('图片处理')
export class ImageProcessingController {
  constructor(
    private readonly imageProcessingService: ImageProcessingService,
    private readonly modelMetadataService: ModelMetadataService,
    private readonly modelConfigService: ModelConfigService,
    private readonly costPolicy: CostPolicy,
    @Optional()
    @InjectQueue('creator-ai-generation')
    private readonly aiQueue?: Queue,
  ) {}

  @Post('process')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: '图片处理',
    description: '使用指定的AI模型进行图片处理（生成、编辑、变体等）',
  })
  @ApiBody({ type: ImageProcessingRequest })
  @ApiResponse({
    status: 200,
    description: '处理成功',
    type: ImageProcessingResponse,
  })
  @ApiResponse({ status: 400, description: '请求参数错误' })
  @ApiResponse({ status: 500, description: '服务器内部错误' })
  async processImage(
    @Body() request: ImageProcessingRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<ImageProcessingResponse> {
    const startTime = Date.now();
    (request as any).memberId = memberId;
    const result = await this.imageProcessingService.process(request);
    const processingTime = Date.now() - startTime;

    return {
      ...result,
      processingTime,
    };
  }

  @Post('generate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '图片生成', description: '根据提示词生成图片' })
  @ApiBody({ type: ImageProcessingRequest })
  @ApiResponse({
    status: 200,
    description: '生成成功',
    type: ImageProcessingResponse,
  })
  async generateImage(
    @Body() request: ImageProcessingRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<ImageProcessingResponse> {
    const modelId =
      request.modelId ||
      this.modelMetadataService.getDefaultModelId('image') ||
      '';
    const numImages = (request.data as any)?.numImages || 1;

    if (request.preview) {
      const data = request.data as any;
      const preview = this.imageProcessingService.buildPreview(modelId, {
        prompt: data?.prompt || '',
        aspectRatio: data?.aspectRatio,
        width: data?.width,
        height: data?.height,
        numImages: numImages,
        referenceImages: data?.referenceImages,
      });
      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: '/api/creator/image-processing/generate',
              body: {
                modelId: request.modelId,
                type: request.type,
                data: request.data,
                parameters: request.parameters,
                projectId: request.projectId,
                projectType: request.projectType,
              },
            },
            remote: preview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(modelId),
          },
        },
      } as any;
    }

    // 1. 先检查积分余额（避免生成成功后无法扣费）
    const provider = this.resolveModelProvider(modelId);
    const creditPrice = this.costPolicy.getCreditPrice(
      provider,
      modelId,
    );
    const totalPrice = creditPrice * numImages;
    if (memberId && totalPrice > 0) {
      const currentScore =
        await this.costPolicy.getUserScore(memberId);
      if (currentScore < totalPrice) {
        throw new HttpException(
          `积分不足，当前积分: ${currentScore}，需要扣除: ${totalPrice}`,
          HttpStatus.BAD_REQUEST,
        );
      }
    }

    // 2. 异步模式（队列可用时）：入队即返 jobId,生成在队列执行。
    // 前端凭 jobId 轮询(对齐角色/视频链路),根治同步 HTTP 180s 超时把长任务判死
    // (ComfyUI 单张 1-2 分钟,前端超时≠任务停止,服务器端仍在跑)。
    // 队列不可用时回落下方同步路径。
    if (request.async && this.aiQueue) {
      const job = await this.aiQueue.add(
        'generate-image',
        {
          request: { ...request, memberId },
          credits: { provider, variantId: modelId, taskType: 'image-generate' },
        },
        { jobId: randomUUID() },
      );
      if (memberId && totalPrice > 0) {
        try {
          await this.costPolicy.deduct({
            userId: memberId,
            provider,
            variantId: modelId,
            taskId: String(job.id),
            taskType: 'image-generate',
            extra: numImages > 1 ? { quantity: numImages } : undefined,
          });
        } catch (error: any) {
          // 扣分失败回滚 job,避免白跑任务
          await job.remove().catch(() => {});
          throw new HttpException(
            `积分扣减失败: ${error?.message || '未知错误'}`,
            HttpStatus.BAD_REQUEST,
          );
        }
      }
      return {
        success: true,
        data: { jobId: job.id, status: 'queued' },
      } as any;
    }

    const startTime = Date.now();
    (request as any).memberId = memberId;
    const result = await this.imageProcessingService.process(request);
    const processingTime = Date.now() - startTime;

    // 2. 成功后扣减积分（按生成数量计费）
    const taskId = `image-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    await this.deductImageCredits(
      memberId,
      modelId,
      taskId,
      'image-generate',
      numImages,
    );

    return {
      ...result,
      processingTime,
    };
  }

  /**
   * 根据模型ID解析提供商ID
   */
  private resolveModelProvider(modelId: string): string {
    return (
      this.modelConfigService.findProviderByVariantId(modelId) || 'volcengine'
    );
  }

  /**
   * 图片生成积分扣减辅助方法
   * @param quantity 生成数量（多视角生成时大于1）
   */
  private async deductImageCredits(
    memberId: number | undefined,
    modelId: string,
    taskId: string,
    taskType: string,
    quantity: number = 1,
  ): Promise<void> {
    if (!memberId) return;
    const provider = this.resolveModelProvider(modelId);
    await this.costPolicy.deduct({
      userId: memberId,
      provider,
      variantId: modelId,
      taskId,
      taskType,
      extra: quantity > 1 ? { quantity } : undefined,
    });
  }

  @Post('models')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: '获取可用的图片模型',
    description: '获取当前可用的图片处理模型列表',
  })
  @ApiResponse({ status: 200, description: '获取成功' })
  async getAvailableModels() {
    const models = await this.imageProcessingService.getAvailableModels();
    return {
      success: true,
      data: { models },
    };
  }
}
