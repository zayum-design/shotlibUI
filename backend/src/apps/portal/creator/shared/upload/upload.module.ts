import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppConfigModule } from '@/shared/config/config.module';
import { WorkspaceModule } from '../../modules/workspace/workspace.module';
import { UploadController } from './upload.controller';
import { UploadService } from './upload.service';
import { AiAssetProxyService } from './ai-asset-proxy.service';
import { ImageAssetService } from './image-asset.service';
import { OrphanAssetCleanupService } from './orphan-asset-cleanup.service';
import { CreatorDramaAssetEntity } from '../../modules/workspace/project-sync/entities/creator-drama-asset.entity';
import { CreatorProjectEntity } from '../../modules/workspace/project-sync/entities/creator-project.entity';
import { CreatorInstantAssetEntity } from '../../modules/workspace/project-sync/entities/creator-instant-asset.entity';
import { CreatorInstantProjectEntity } from '../../modules/workspace/project-sync/entities/creator-instant-project.entity';
import { CreatorDramaEpisodeDataEntity } from '../../modules/workspace/project-sync/entities/creator-drama-episode-data.entity';
import { CreatorProjectDataEntity } from '../../modules/workspace/project-sync/entities/creator-project-data.entity';
import { CreatorEpisodeDataEntity } from '../../modules/workspace/project-sync/entities/creator-episode-data.entity';
import { CreatorEpisodeEntity } from '../../modules/workspace/project-sync/entities/creator-episode.entity';
import { CreatorDramaEpisodeEntity } from '../../modules/workspace/project-sync/entities/creator-drama-episode.entity';
import { CreatorProjectSnapshotEntity } from '../../modules/workspace/project-sync/entities/creator-project-snapshot.entity';
import { CreatorLlmTaskEntity } from '../task-history/entities/creator-llm-task.entity';
import { AiAssetNameAllocationEntity } from './ai-asset-name-allocation.entity';

@Module({
  imports: [
    AppConfigModule,
    WorkspaceModule,
    TypeOrmModule.forFeature([
      CreatorDramaAssetEntity,
      CreatorProjectEntity,
      CreatorInstantAssetEntity,
      CreatorInstantProjectEntity,
      // 孤儿资产清理：扫这些表算出「仍被引用」的存活集合
      CreatorDramaEpisodeDataEntity,
      CreatorProjectDataEntity,
      CreatorEpisodeDataEntity,
      CreatorEpisodeEntity,
      CreatorDramaEpisodeEntity,
      CreatorProjectSnapshotEntity,
      // 孤儿资产清理：AI 生成任务的请求/响应里也可能带参考图 URL
      CreatorLlmTaskEntity,
      AiAssetNameAllocationEntity,
    ]),
  ],
  controllers: [UploadController],
  providers: [
    UploadService,
    AiAssetProxyService,
    ImageAssetService,
    OrphanAssetCleanupService,
  ],
  exports: [
    UploadService,
    AiAssetProxyService,
    ImageAssetService,
    OrphanAssetCleanupService,
  ],
})
export class UploadModule {}
