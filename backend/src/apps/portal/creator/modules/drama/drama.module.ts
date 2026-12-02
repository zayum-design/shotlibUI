import { Module } from '@nestjs/common';
import { ImageProcessingModule } from '@/shared/processing/image/image-processing.module';
import { VideoProcessingModule } from '@/shared/processing/video/video-processing.module';
import { TextProcessingModule } from '@/shared/processing/text/text-processing.module';
import { AiProvidersModule } from '@/shared/providers/ai-providers.module';
import { CommonModule } from '@/shared/common/common.module';
import { AliyunVideoMockModule } from '@mock/aliyun/video-mock.module';
import { VideoMockModule } from '@mock/volcengine/video-mock.module';
import { BillingModule } from '@/shared/billing/billing.module';
import { MusicProcessingModule } from '@/shared/processing/music/music-processing.module';
import { VideoComposeModule } from '@/shared/video-compose/video-compose.module';
import { AiGenerationUtilsService } from '@/shared/application/services/ai-generation-utils.service';
import { PresetService } from '@/shared/application/services/preset.service';
import { StylePresetService } from '@/shared/application/services/style-preset.service';
import { CharactersController } from './interfaces/controllers/characters.controller';
import { CharactersService } from './application/services/characters.service';
import { EpisodesController } from './interfaces/controllers/episodes.controller';
import { EpisodesService } from './application/services/episodes.service';
import { ScriptsController } from './interfaces/controllers/scripts.controller';
import { ScenePresetsController } from './interfaces/controllers/scene-presets.controller';
import { JianYingExportController } from './interfaces/controllers/jianying-export.controller';
import { JianYingExportService } from './application/services/jianying-export.service';
import { VolcengineAigcComplianceController } from './interfaces/controllers/volcengine-aigc-compliance.controller';
import { VolcengineSeedanceAssetService } from '@/shared/providers/volcengine/volcengine-seedance-asset.service';
import { AiJobProcessor } from '@/shared/ai/processors/ai-job.processor';
import { CreatorAiQueueModule } from '@/shared/ai/creator-ai-queue.module';
import { VoiceProcessingModule } from '@/shared/processing/voice/voice-processing.module';
import { TTSProcessingModule } from '@/shared/processing/tts/tts-processing.module';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CreatorDramaEpisodeEntity } from '../workspace/project-sync/entities/creator-drama-episode.entity';
import { CreatorDramaEpisodeDataEntity } from '../workspace/project-sync/entities/creator-drama-episode-data.entity';
import { CreatorLlmTaskModule } from '@/shared/task-history/creator-llm-task.module';
import { MinimaxH3IrModule } from '@/shared/providers/comfyui/minimaxh3-ir.module';

const redisEnabled = process.env.REDIS_ENABLED !== 'false';

@Module({
  imports: [
    ImageProcessingModule,
    VideoProcessingModule,
    TextProcessingModule,
    AiProvidersModule,
    CommonModule,
    BillingModule,
    MusicProcessingModule,
    VideoComposeModule,
    VoiceProcessingModule,
    TTSProcessingModule,
    AliyunVideoMockModule,
    VideoMockModule,
    CreatorAiQueueModule,
    CreatorLlmTaskModule,
    MinimaxH3IrModule,
    TypeOrmModule.forFeature([
      CreatorDramaEpisodeEntity,
      CreatorDramaEpisodeDataEntity,
    ]),
  ],
  controllers: [
    CharactersController,
    EpisodesController,
    ScriptsController,
    ScenePresetsController,
    JianYingExportController,
    VolcengineAigcComplianceController,
  ],
  providers: [
    CharactersService,
    EpisodesService,
    JianYingExportService,
    AiGenerationUtilsService,
    PresetService,
    StylePresetService,
    // 火山 AIGC 送审（合规 dialog / pilot 自动送审共用；服务无状态，可独立实例）
    VolcengineSeedanceAssetService,
    ...(redisEnabled ? [AiJobProcessor] : []),
  ],
  exports: [CharactersService, EpisodesService],
})
export class DramaModule {}
