import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ProjectSyncService } from './services/project-sync.service';
import { ProjectSyncController } from './controllers/project-sync.controller';
import { ProjectSyncCacheService } from './services/project-sync.cache.service';

// 领域 Service
import { ProjectService } from './services/project.service';
import { EpisodeService } from './services/episode.service';
import { DramaEpisodeService } from './services/drama-episode.service';
import { InstantProjectService } from './services/instant-project.service';
import { InstantSyncHelperService } from './services/instant-sync-helper.service';
import { SnapshotService } from './services/snapshot.service';
import { UserPreferenceService } from './services/user-preference.service';
import { EpisodeSyncHelperService } from './services/episode-sync-helper.service';

// 子 Controller
import { ProjectController } from './controllers/project.controller';
import { EpisodeController } from './controllers/episode.controller';
import { DramaEpisodeController } from './controllers/drama-episode.controller';
import { SnapshotController } from './controllers/snapshot.controller';
import { UserPreferenceController } from './controllers/user-preference.controller';
import { AgreementController } from './controllers/agreement.controller';
import { ProjectAssetsController } from './controllers/project-assets.controller';
import { ImageAssetController } from './controllers/image-asset.controller';
import { VideoFrameController } from './controllers/video-frame.controller';
import { VideoFrameService } from './services/video-frame.service';
import { VolcengineSeedanceAssetService } from '../../../shared/providers/volcengine/volcengine-seedance-asset.service';

import { CreatorProjectEntity } from './entities/creator-project.entity';
import { CreatorProjectDataEntity } from './entities/creator-project-data.entity';
import { CreatorEpisodeEntity } from './entities/creator-episode.entity';
import { CreatorEpisodeDataEntity } from './entities/creator-episode-data.entity';
import { CreatorProjectSnapshotEntity } from './entities/creator-project-snapshot.entity';
import { CreatorLlmTaskEntity } from '../../../shared/task-history/entities/creator-llm-task.entity';
import { CreatorUserPreferenceEntity } from './entities/creator-user-preference.entity';
import { CreatorDramaEpisodeEntity } from './entities/creator-drama-episode.entity';
import { CreatorDramaEpisodeDataEntity } from './entities/creator-drama-episode-data.entity';
import { CreatorDramaAssetEntity } from './entities/creator-drama-asset.entity';
import { CreatorInstantProjectEntity } from './entities/creator-instant-project.entity';
import { CreatorInstantProjectDataEntity } from './entities/creator-instant-project-data.entity';
import { CreatorInstantSegmentEntity } from './entities/creator-instant-segment.entity';
import { CreatorInstantSegmentDataEntity } from './entities/creator-instant-segment-data.entity';
import { CreatorInstantSceneEntity } from './entities/creator-instant-scene.entity';
import { CreatorInstantSceneDataEntity } from './entities/creator-instant-scene-data.entity';
import { CreatorInstantAssetEntity } from './entities/creator-instant-asset.entity';
import { CreatorAgreementEntity } from './entities/creator-agreement.entity';
import { CreatorProjectEditLockEntity } from './entities/creator-project-edit-lock.entity';
import { ProjectEditLockService } from './services/project-edit-lock.service';
import { ProjectEditLockController } from './controllers/project-edit-lock.controller';
import { ProjectEditLockGuard } from './guards/project-edit-lock.guard';

import { UploadModule } from '@/shared/upload/upload.module';

/**
 * ProjectSync 模块（开源版，由 oss-sync 整文件替换）
 * 仅保留 drama / instant 相关实体与服务，
 * 已剔除 music / mv2 / ad2（商业版创作形态）
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      CreatorProjectEntity,
      CreatorProjectDataEntity,
      CreatorEpisodeEntity,
      CreatorEpisodeDataEntity,
      CreatorProjectSnapshotEntity,
      CreatorLlmTaskEntity,
      CreatorUserPreferenceEntity,
      CreatorDramaEpisodeEntity,
      CreatorDramaEpisodeDataEntity,
      CreatorDramaAssetEntity,
      CreatorInstantProjectEntity,
      CreatorInstantProjectDataEntity,
      CreatorInstantSegmentEntity,
      CreatorInstantSegmentDataEntity,
      CreatorInstantSceneEntity,
      CreatorInstantSceneDataEntity,
      CreatorInstantAssetEntity,
      CreatorAgreementEntity,
      CreatorProjectEditLockEntity,
    ]),
    UploadModule,
  ],
  controllers: [
    ProjectSyncController,
    ProjectController,
    EpisodeController,
    DramaEpisodeController,
    SnapshotController,
    UserPreferenceController,
    AgreementController,
    ProjectAssetsController,
    ImageAssetController,
    VideoFrameController,
    ProjectEditLockController,
  ],
  providers: [
    ProjectEditLockService,
    ProjectEditLockGuard,
    // Facade
    ProjectSyncService,
    // 领域 Service
    ProjectService,
    EpisodeService,
    DramaEpisodeService,
    InstantProjectService,
    InstantSyncHelperService,
    SnapshotService,
    UserPreferenceService,
    // 缓存 Service
    ProjectSyncCacheService,
    EpisodeSyncHelperService,
    // 视频截帧 Service
    VideoFrameService,
    // 火山资产 API（视频入资产库，跨模块重复注册模式同 user-materials.module）
    VolcengineSeedanceAssetService,
  ],
  exports: [ProjectSyncService, ProjectSyncCacheService, ProjectEditLockService],
})
export class ProjectSyncModule {}
