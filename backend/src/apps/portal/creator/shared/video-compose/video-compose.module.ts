import { Module } from '@nestjs/common';
import { WorkspaceModule } from '@/modules/workspace/workspace.module';
import { AppConfigModule } from '@/shared/config/config.module';
import { VideoComposeService } from './video-compose.service';

/**
 * 视频拼接模块(ffmpeg concat)
 * 原属 multi-agent 模块,因 drama 分集视频拼接复用该能力,下沉为共享设施。
 */
@Module({
  imports: [WorkspaceModule, AppConfigModule],
  providers: [VideoComposeService],
  exports: [VideoComposeService],
})
export class VideoComposeModule {}
