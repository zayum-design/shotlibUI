import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppConfigModule } from '@/shared/config/config.module';
import { WorkspaceModule } from '../../modules/workspace/workspace.module';
import { UploadController } from './upload.controller';
import { UploadService } from './upload.service';
import { AiAssetProxyService } from './ai-asset-proxy.service';
import { ImageAssetService } from './image-asset.service';
import { CreatorDramaAssetEntity } from '../../modules/workspace/project-sync/entities/creator-drama-asset.entity';
import { CreatorProjectEntity } from '../../modules/workspace/project-sync/entities/creator-project.entity';
import { CreatorInstantAssetEntity } from '../../modules/workspace/project-sync/entities/creator-instant-asset.entity';
import { CreatorInstantProjectEntity } from '../../modules/workspace/project-sync/entities/creator-instant-project.entity';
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
      AiAssetNameAllocationEntity,
    ]),
  ],
  controllers: [UploadController],
  providers: [UploadService, AiAssetProxyService, ImageAssetService],
  exports: [UploadService, AiAssetProxyService, ImageAssetService],
})
export class UploadModule {}
