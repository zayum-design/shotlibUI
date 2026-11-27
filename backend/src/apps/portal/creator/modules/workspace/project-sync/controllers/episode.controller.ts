import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { ProjectEditLockGuard } from '../guards/project-edit-lock.guard';
import { ProjectSyncService } from '../services/project-sync.service';
import {
  CreateEpisodeDto,
  UpdateEpisodeDto,
  SaveEpisodeDataDto,
  BulkSaveEpisodesDto,
  ReorderEpisodesDto,
} from '../dto/episode.dto';

@ApiTags('episodes')
@ApiBearerAuth()
@Controller('api/creator')
@UseGuards(ProjectEditLockGuard)
export class EpisodeController {
  constructor(private readonly projectSyncService: ProjectSyncService) {}

  @Get('episodes/:id')
  @ApiOperation({ summary: '获取分集详细数据' })
  async getEpisodeData(
    @CurrentUser('id') memberId: number,
    @Param('id') episodeId: string,
  ) {
    const data = await this.projectSyncService.getEpisodeData(
      memberId,
      episodeId,
    );
    return { success: true, data };
  }

  @Post('projects/:id/episodes')
  @ApiOperation({ summary: '创建分集' })
  async createEpisode(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Body() dto: CreateEpisodeDto,
  ) {
    const episode = await this.projectSyncService.createEpisode(
      memberId,
      projectId,
      dto,
    );
    return { success: true, data: episode };
  }

  @Put('episodes/:id')
  @ApiOperation({ summary: '更新分集元数据' })
  async updateEpisode(
    @CurrentUser('id') memberId: number,
    @Param('id') episodeId: string,
    @Body() dto: UpdateEpisodeDto,
  ) {
    const episode = await this.projectSyncService.updateEpisode(
      memberId,
      episodeId,
      dto,
    );
    return { success: true, data: episode };
  }

  @Put('episodes/:id/data')
  @ApiOperation({ summary: '保存分集创作数据' })
  async saveEpisodeData(
    @CurrentUser('id') memberId: number,
    @Param('id') episodeId: string,
    @Body() dto: SaveEpisodeDataDto,
  ) {
    const data = await this.projectSyncService.saveEpisodeData(
      memberId,
      episodeId,
      dto,
    );
    return { success: true, data };
  }

  @Post('projects/:id/episodes/bulk')
  @ApiOperation({ summary: '批量保存分集数据' })
  async bulkSaveEpisodes(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Body() dto: BulkSaveEpisodesDto,
  ) {
    const result = await this.projectSyncService.bulkSaveEpisodes(
      memberId,
      projectId,
      dto,
    );
    return { success: true, data: result };
  }

  @Post('projects/:id/episodes/reorder')
  @ApiOperation({ summary: '分集重排序' })
  async reorderEpisodes(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Body() dto: ReorderEpisodesDto,
  ) {
    await this.projectSyncService.reorderEpisodes(memberId, projectId, dto);
    return { success: true, message: '分集排序已更新' };
  }

  @Delete('episodes/:id')
  @ApiOperation({ summary: '删除分集' })
  async deleteEpisode(
    @CurrentUser('id') memberId: number,
    @Param('id') episodeId: string,
  ) {
    await this.projectSyncService.deleteEpisode(memberId, episodeId);
    return { success: true, message: '分集已删除' };
  }
}
