import { Module } from '@nestjs/common';
import { WorkspaceModule } from '@/modules/workspace/workspace.module';
import { AppConfigModule } from '@/shared/config/config.module';
import { AiSdkModule } from '@/shared/ai/ai.module';
import { AiProvidersModule } from '@/shared/providers/ai-providers.module';
import { MusicProcessingService } from './music-processing.service';

/**
 * 音乐处理模块
 * 原属 music 创作模块,因 AI 任务队列处理器(ai-job.processor)需消费
 * generate-music 任务,下沉为共享处理设施,供 drama/music 等模块复用。
 */
@Module({
  imports: [
    WorkspaceModule,
    AppConfigModule,
    AiSdkModule,
    AiProvidersModule,
  ],
  providers: [MusicProcessingService],
  exports: [MusicProcessingService],
})
export class MusicProcessingModule {}
