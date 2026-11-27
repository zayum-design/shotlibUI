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
import { resolveTargetCount } from './image-processing.constants';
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
    // 目标张数：与服务层产出**同源**（resolveTargetCount）
    //   —— 覆盖语义（overwriteAssetId）只出 1 张，扣费也必须是 1 张，
    //      否则「请求 4 张、覆盖只出 1 张」会按 4 张扣费（4 倍超扣）。
    const targetCount = this.resolveNumImages(request);

    if (request.preview) {
      const data = request.data as any;
      // 厂商参数：与真实提交**同一个构造函数**（service.buildPreviewVendorParameters）
      //   ⇒ 数量恒为 1（真实提交也只发 1 张）、不含 data.parameters 的
      //   steps/cfgScale/seed（真实提交根本不进模型请求）
      const vendorParams =
        this.imageProcessingService.buildPreviewVendorParameters(request);
      const preview = this.imageProcessingService.buildPreview(modelId, {
        prompt: data?.prompt || '',
        // 参考图：与真实提交同口径（多张列表优先，空列表回退单张）
        referenceImages:
          data?.referenceImages && data.referenceImages.length > 0
            ? data.referenceImages
            : data?.referenceImage
              ? [data.referenceImage]
              : undefined,
        referenceImage: data?.referenceImage,
        ...vendorParams,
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
                // 覆盖目标也要回显：预览 local 必须等于真实提交体，
                // 否则用户看到的请求体比真实提交少一个会改写资产行的字段
                overwriteAssetId: request.overwriteAssetId,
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
    const totalPrice = creditPrice * targetCount;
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
            extra: targetCount > 1 ? { quantity: targetCount } : undefined,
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

    // 2. 成功后扣减积分：**按实际产出张数计费**（2026-11-23 复审修复）
    //   服务层支持部分成功（补齐被限流/撞 deadline/厂商返回空图会提前 break），
    //   并在 response.metadata.actualCount 里如实回传实际张数。
    //   此前按**请求张数**扣费 ⇒ 请求 4 张、只补齐出 2 张也要按 4 张收费（超扣）。
    const taskId = `image-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    await this.deductImageCredits(
      memberId,
      modelId,
      taskId,
      'image-generate',
      this.resolveBilledCount(result, targetCount),
    );

    return {
      ...result,
      processingTime,
    };
  }

  /**
   * 解析本次请求的目标张数（扣费与产出必须同口径）
   *
   * 与服务层共用 resolveTargetCount（image-processing.constants）：
   *   ① 上限与生产出上限同源 ⇒ 不会出现「按 numImages=100 扣 100 张、
   *      实际只产出上限 8 张」的账单漂移；
   *   ② 覆盖语义（overwriteAssetId）= 一图替一图 ⇒ 目标 1 张。
   */
  private resolveNumImages(request: ImageProcessingRequest): number {
    return resolveTargetCount(request);
  }

  /**
   * 同步路径的计费张数 = **实际产出张数**（服务层支持部分成功）
   *
   * @param result 服务层响应（metadata.actualCount 为实际产出张数）
   * @param targetCount 本次目标张数（计费上限，绝不超过它）
   */
  private resolveBilledCount(
    result: ImageProcessingResponse,
    targetCount: number,
  ): number {
    const raw = result?.metadata?.actualCount;
    // 拿不到实际张数（旧链路无该字段）⇒ 回落目标张数，保持原有行为
    if (raw === undefined || raw === null || !Number.isFinite(Number(raw))) {
      return targetCount;
    }
    const actual = Math.trunc(Number(raw));
    // 计费最小单位是 1 张；实际张数也不可能超过目标张数
    return Math.min(Math.max(1, actual), targetCount);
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
