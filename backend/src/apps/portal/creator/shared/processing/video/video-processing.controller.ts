import { Controller, Post, Body, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBody } from '@nestjs/swagger';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import {
  VideoProcessingRequest,
  VideoProcessingResponse,
} from '@/shared/processing/dto/video-processing.dto';
import { VideoProcessingService } from './video-processing.service';

@Controller('api/video-processing')
@ApiTags('视频处理')
export class VideoProcessingController {
  constructor(
    private readonly videoProcessingService: VideoProcessingService,
  ) {}

  @Post('process')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: '视频处理',
    description: '使用指定的AI模型进行视频处理（生成、编辑、插帧等）',
  })
  @ApiBody({ type: VideoProcessingRequest })
  @ApiResponse({
    status: 200,
    description: '处理成功',
    type: VideoProcessingResponse,
  })
  @ApiResponse({ status: 400, description: '请求参数错误' })
  @ApiResponse({ status: 500, description: '服务器内部错误' })
  async processVideo(
    @Body() request: VideoProcessingRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<VideoProcessingResponse> {
    const startTime = Date.now();
    (request as any).memberId = memberId;
    const result = await this.videoProcessingService.process(request);
    const processingTime = Date.now() - startTime;

    return {
      ...result,
      processingTime,
    };
  }

  @Post('generate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: '视频生成',
    description: '根据提示词或图片生成视频',
  })
  @ApiBody({ type: VideoProcessingRequest })
  @ApiResponse({
    status: 200,
    description: '生成成功',
    type: VideoProcessingResponse,
  })
  async generateVideo(
    @Body() request: VideoProcessingRequest,
    @CurrentUser('id') memberId: number,
  ): Promise<VideoProcessingResponse> {
    const startTime = Date.now();
    (request as any).memberId = memberId;
    const result = await this.videoProcessingService.process(request);
    const processingTime = Date.now() - startTime;

    return {
      ...result,
      processingTime,
    };
  }

  @Post('models')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: '获取可用的视频模型',
    description: '获取当前可用的视频处理模型列表',
  })
  @ApiResponse({ status: 200, description: '获取成功' })
  async getAvailableModels() {
    const models = await this.videoProcessingService.getAvailableModels();
    return {
      success: true,
      data: { models },
    };
  }
}
