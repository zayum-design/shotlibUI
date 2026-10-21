import { Controller, Post, Body, BadRequestException } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { VideoFrameService } from '../services/video-frame.service';

@ApiTags('video-frame')
@ApiBearerAuth()
@Controller('api/creator')
export class VideoFrameController {
  constructor(private readonly videoFrameService: VideoFrameService) {}

  @Post('video/capture-last-frame')
  @ApiOperation({ summary: '截取视频最后一帧并上传素材库，返回 assetId + url' })
  async captureLastFrame(
    @CurrentUser('id') memberId: number,
    @Body() body: { videoUrl?: string; projectId?: string },
  ) {
    if (!body?.videoUrl || !body?.projectId) {
      throw new BadRequestException('videoUrl 和 projectId 不能为空');
    }
    try {
      const result = await this.videoFrameService.captureLastFrame(
        memberId,
        body.projectId,
        body.videoUrl,
      );
      return { success: true, data: result };
    } catch (e: any) {
      // 返回具体错误信息，便于前端提示与排查（不抛 500 笼统错误）
      return { success: false, message: e?.message || '截取视频尾帧失败' };
    }
  }

  @Post('video/capture-frame')
  @ApiOperation({ summary: '截取视频指定时间点（秒）的一帧并上传素材库，返回 assetId + url' })
  async captureFrame(
    @CurrentUser('id') memberId: number,
    @Body() body: { videoUrl?: string; projectId?: string; timestamp?: number },
  ) {
    if (!body?.videoUrl || !body?.projectId || body?.timestamp == null) {
      throw new BadRequestException('videoUrl、projectId 和 timestamp 不能为空');
    }
    try {
      const result = await this.videoFrameService.captureFrameAt(
        memberId,
        body.projectId,
        body.videoUrl,
        Number(body.timestamp),
      );
      return { success: true, data: result };
    } catch (e: any) {
      // 返回具体错误信息，便于前端提示与排查（不抛 500 笼统错误）
      return { success: false, message: e?.message || '截取视频帧失败' };
    }
  }
}
