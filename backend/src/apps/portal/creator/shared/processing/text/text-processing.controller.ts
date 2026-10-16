import {
  Controller,
  Post,
  Body,
  HttpCode,
  HttpStatus,
  Optional,
  BadRequestException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBody } from '@nestjs/swagger';
import type { Queue } from 'bull';
import { InjectQueue } from '@nestjs/bull';
import {
  TextProcessingRequest,
  TextProcessingResponse,
  BatchTextProcessingRequest,
  BatchTextProcessingResponse,
} from '@/shared/processing/dto/text-processing.dto';
import { TextProcessingService } from './text-processing.service';
import { ModelMetadataService } from '@/shared/ai/application/model-metadata.service';
import { CostPolicy } from '@/shared/billing/cost-policy';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { randomUUID } from 'crypto';

@Controller('api/creator/text-processing')
@ApiTags('文本处理')
export class TextProcessingController {
  constructor(
    private readonly textProcessingService: TextProcessingService,
    private readonly modelMetadataService: ModelMetadataService,
    private readonly costPolicy: CostPolicy,
    private readonly modelConfigService: ModelConfigService,
    @Optional()
    @InjectQueue('creator-ai-generation')
    private readonly aiQueue?: Queue,
  ) {}

  /** 文本处理积分扣减（幂等）：积分不足抛 400，模型未配置 credit_price 时扣 0 */
  private async deductTextCredits(
    memberId: number | undefined,
    modelId: string,
    taskId: string,
    taskType: string,
    quantity?: number,
  ): Promise<void> {
    if (!memberId || !modelId) return;
    const provider =
      this.modelConfigService.findProviderByVariantId(modelId) || 'volcengine';
    await this.costPolicy.deduct({
      userId: memberId,
      provider,
      variantId: modelId,
      taskId,
      taskType,
      extra: quantity ? { quantity } : undefined,
    });
  }

  @Post('process')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: '文本处理',
    description: '使用指定的AI模型进行文本处理（生成、总结、翻译等）',
  })
  @ApiBody({ type: TextProcessingRequest })
  @ApiResponse({
    status: 200,
    description: '处理成功',
    type: TextProcessingResponse,
  })
  @ApiResponse({ status: 400, description: '请求参数错误' })
  @ApiResponse({ status: 500, description: '服务器内部错误' })
  async processText(
    @CurrentUser('id') memberId: number,
    @Body() request: TextProcessingRequest,
  ): Promise<TextProcessingResponse> {
    if ((request as any).preview) {
      const remotePreview = this.textProcessingService.buildPreview(
        request.modelId,
        {
          input: request.input,
          systemPrompt: request.systemPrompt,
          promptType: request.promptType,
          parameters: request.parameters,
        },
      );

      return {
        success: true,
        data: {
          preview: {
            local: {
              endpoint: '/api/creator/text-processing/process',
              body: {
                modelId: request.modelId,
                type: request.type,
                input: request.input,
                parameters: request.parameters,
                systemPrompt: request.systemPrompt,
                promptType: request.promptType,
              },
            },
            remote: remotePreview,
            apiDocUrl: this.modelMetadataService.getApiDocUrl(request.modelId),
          },
        },
      } as any;
    }

    // 异步模式：将任务放入队列，返回 jobId
    if ((request as any).async) {
      if (!this.aiQueue) {
        const startTime = Date.now();
        const result = await this.textProcessingService.process(request);
        const processingTime = Date.now() - startTime;
        // Redis 未启用回退同步：成功后扣费（积分不足时处理已完成，扣费失败抛 400）
        await this.deductTextCredits(
          memberId,
          request.modelId,
          `tp-${randomUUID()}`,
          'text-processing',
        );
        return {
          ...result,
          processingTime,
        };
      }

      const job = await this.aiQueue.add(
        'generate-scene-shots',
        {
          memberId,
          credits: {
            provider:
              this.modelConfigService.findProviderByVariantId(request.modelId) ||
              'volcengine',
            variantId: request.modelId,
            taskType: 'text-processing',
          },
          modelId: request.modelId,
          type: request.type,
          input: request.input,
          parameters: request.parameters,
          systemPrompt: request.systemPrompt,
          promptType: request.promptType,
        },
        { jobId: randomUUID() },
      );

      // 入队后立即扣费（幂等 taskId=job.id）；积分不足移除任务并拒绝。
      // job.data 带 memberId+credits：processor 失败时 refundOnJobFailure 自动退还
      try {
        await this.deductTextCredits(
          memberId,
          request.modelId,
          String(job.id),
          'text-processing',
        );
      } catch (error: any) {
        await job.remove().catch(() => {});
        throw new BadRequestException(
          error?.message || '积分不足，无法提交文本处理任务',
        );
      }

      return {
        success: true,
        data: {
          jobId: job.id,
          status: 'queued',
        },
      } as any;
    }

    const startTime = Date.now();
    const result = await this.textProcessingService.process(request);
    const processingTime = Date.now() - startTime;

    // 同步路径：处理成功后扣费（积分不足抛 400）
    await this.deductTextCredits(
      memberId,
      request.modelId,
      `tp-${randomUUID()}`,
      'text-processing',
    );

    return {
      ...result,
      processingTime,
    };
  }

  @Post('batch-process')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '批量文本处理', description: '批量处理多个文本' })
  @ApiBody({ type: BatchTextProcessingRequest })
  @ApiResponse({
    status: 200,
    description: '处理成功',
    type: BatchTextProcessingResponse,
  })
  @ApiResponse({ status: 400, description: '请求参数错误' })
  @ApiResponse({ status: 500, description: '服务器内部错误' })
  async batchProcessText(
    @CurrentUser('id') memberId: number,
    @Body() request: BatchTextProcessingRequest,
  ): Promise<BatchTextProcessingResponse> {
    const startTime = Date.now();
    const results = await this.textProcessingService.batchProcess(request);
    const totalProcessingTime = Date.now() - startTime;

    // 按实际处理条数扣费（quantity 计价）
    await this.deductTextCredits(
      memberId,
      request.modelId,
      `tp-batch-${randomUUID()}`,
      'text-processing-batch',
      results?.length || 1,
    );

    return {
      results,
      totalProcessingTime,
    };
  }

  @Post('models')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: '获取可用的文本模型',
    description: '获取当前可用的文本处理模型列表',
  })
  @ApiResponse({ status: 200, description: '获取成功' })
  async getAvailableModels() {
    const models = await this.textProcessingService.getAvailableModels();
    return {
      success: true,
      data: { models },
    };
  }
}
