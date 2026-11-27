import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppConfigModule } from '@/shared/config/config.module';
import { WorkspaceController } from './interfaces/controllers/workspace.controller';
import { WorkspaceService } from './application/services/workspace.service';
import { CloudStorageService } from './application/services/cloud-storage.service';
import { CloudUrlReplacerService } from './application/services/cloud-url-replacer.service';
import { AssetProcessorService } from './application/services/asset-processor.service';
import { AssetIoService } from './application/services/asset-io.service';
import { InstantAssetProcessorService } from './application/services/asset-processors/instant-asset-processor.service';
import { DramaAssetProcessorService } from './application/services/asset-processors/drama-asset-processor.service';
import { WorkflowExportService } from './application/services/workflow-export.service';
import { ExportTaskRegistry } from './application/services/export-task.registry';
import { CreatorDramaAssetEntity } from './project-sync/entities/creator-drama-asset.entity';

/**
 * Workspace 模块（开源版，由 oss-sync 整文件替换）
 * 仅注册 drama / instant 资产处理器，已剔除 mv2 / music（商业版创作形态）
 */
@Module({
  imports: [
    AppConfigModule,
    TypeOrmModule.forFeature([CreatorDramaAssetEntity]),
  ],
  controllers: [WorkspaceController],
  providers: [
    WorkspaceService,
    CloudStorageService,
    CloudUrlReplacerService,
    AssetIoService,
    InstantAssetProcessorService,
    DramaAssetProcessorService,
    AssetProcessorService,
    WorkflowExportService,
    ExportTaskRegistry,
  ],
  exports: [
    WorkspaceService,
    CloudStorageService,
    CloudUrlReplacerService,
    AssetProcessorService,
    WorkflowExportService,
    ExportTaskRegistry,
  ],
})
export class WorkspaceModule {}
