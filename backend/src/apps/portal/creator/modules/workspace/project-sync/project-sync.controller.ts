import { Controller } from '@nestjs/common';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';

/**
 * @deprecated 路由已迁移至各领域 Controller，保留空类用于向后兼容
 * - ProjectController: /api/creator/projects
 * - EpisodeController: /api/creator/episodes
 * - DramaEpisodeController: /api/creator/drama/episodes
 * - MusicProjectController: /api/creator/music/projects
 * - SnapshotController: /api/creator/projects/:id/snapshots
 * - UserPreferenceController: /api/creator/projects/preferences
 * - AgreementController: /api/creator/agreements
 * - ProjectAssetsController: /api/creator/projects/:id/assets
 */
@ApiTags('project-sync')
@ApiBearerAuth()
@Controller('api/creator')
export class ProjectSyncController {
  // 所有端点已拆分到 controllers/ 目录下的各领域 Controller
}
