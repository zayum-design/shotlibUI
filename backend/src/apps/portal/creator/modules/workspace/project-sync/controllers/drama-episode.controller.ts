import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { ProjectEditLockGuard } from '../guards/project-edit-lock.guard';
import { ProjectSyncService } from '../services/project-sync.service';

@ApiTags('drama-episodes')
@ApiBearerAuth()
@Controller('api/creator')
@UseGuards(ProjectEditLockGuard)
export class DramaEpisodeController {
  constructor(private readonly projectSyncService: ProjectSyncService) {}

  @Get('drama/episodes')
  @ApiOperation({ summary: '获取项目的分集列表' })
  async getDramaEpisodes(
    @CurrentUser('id') memberId: number,
    @Query('project_id') projectId: string,
  ) {
    const episodes = await this.projectSyncService.getDramaEpisodes(
      memberId,
      projectId,
    );
    return { success: true, data: episodes };
  }

  @Get('drama/episodes/:id')
  @ApiOperation({ summary: '获取分集详情（含片段列表）' })
  async getDramaEpisode(
    @CurrentUser('id') memberId: number,
    @Param('id') episodeId: string,
  ) {
    const data = await this.projectSyncService.getDramaEpisode(
      memberId,
      episodeId,
    );
    return { success: true, data };
  }

  @Post('drama/episodes')
  @ApiOperation({ summary: '创建分集' })
  async createDramaEpisode(
    @CurrentUser('id') memberId: number,
    @Body()
    dto: {
      project_id: string;
      episode_number: number;
      title?: string;
      // 注：script 已迁移到 creator_drama_project_assets(category='script')，
      // 不再通过此接口接收剧本字段
      duration?: number;
      cover_url?: string;
    },
  ) {
    const episode = await this.projectSyncService.createDramaEpisode(
      memberId,
      dto.project_id,
      dto,
    );
    return { success: true, data: episode };
  }

  @Put('drama/episodes/:id')
  @ApiOperation({ summary: '更新分集元数据' })
  async updateDramaEpisode(
    @CurrentUser('id') memberId: number,
    @Param('id') episodeId: string,
    @Body()
    dto: Partial<{
      title: string;
      // 注：script 已迁移到 creator_drama_project_assets(category='script')，
      // 不再通过此接口更新剧本字段
      duration: number;
      cover_url: string;
      status: string;
    }>,
  ) {
    const episode = await this.projectSyncService.updateDramaEpisode(
      memberId,
      episodeId,
      dto,
    );
    return { success: true, data: episode };
  }

  @Delete('drama/episodes/:id')
  @ApiOperation({ summary: '删除分集' })
  async deleteDramaEpisode(
    @CurrentUser('id') memberId: number,
    @Param('id') episodeId: string,
  ) {
    await this.projectSyncService.deleteDramaEpisode(memberId, episodeId);
    return { success: true, message: '分集已删除' };
  }

  @Put('drama/episodes/:id/data')
  @ApiOperation({ summary: '保存分集创作数据' })
  async saveDramaEpisodeData(
    @CurrentUser('id') memberId: number,
    @Param('id') episodeId: string,
    @Body() dto: { data: Record<string, any>; expectedVersion?: number },
  ) {
    const data = await this.projectSyncService.saveDramaEpisodeData(
      memberId,
      episodeId,
      dto,
    );
    return { success: true, data };
  }

  @Post('drama/episodes/reorder')
  @ApiOperation({ summary: '分集重排序' })
  async reorderDramaEpisodes(
    @CurrentUser('id') memberId: number,
    @Body() dto: { project_id: string; episode_ids: string[] },
  ) {
    await this.projectSyncService.reorderDramaEpisodes(
      memberId,
      dto.project_id,
      dto,
    );
    return { success: true, message: '分集排序已更新' };
  }

  @Post('drama/episodes/:id/assign-scenes')
  @ApiOperation({ summary: '将片段分配到分集' })
  async assignScenesToEpisode(
    @CurrentUser('id') memberId: number,
    @Param('id') episodeId: string,
    @Body() dto: { scene_ids: string[] },
  ) {
    await this.projectSyncService.assignScenesToEpisode(
      memberId,
      episodeId,
      dto.scene_ids,
    );
    return { success: true, message: '片段已分配' };
  }
}
