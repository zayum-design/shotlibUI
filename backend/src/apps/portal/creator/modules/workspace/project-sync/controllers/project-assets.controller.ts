import {
  Controller,
  Get,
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
import {
  BulkSaveProjectAssetsDto,
  ListProjectAssetsQueryDto,
} from '../dto/project-assets.dto';

@ApiTags('project-assets')
@ApiBearerAuth()
@Controller('api/creator')
@UseGuards(ProjectEditLockGuard)
export class ProjectAssetsController {
  constructor(private readonly projectSyncService: ProjectSyncService) {}

  @Get('projects/:id/assets')
  @ApiOperation({ summary: '获取项目资产数据' })
  async getProjectAssets(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Query('category') category?: string,
    @Query('episode_number') episode_number?: string,
  ) {
    const epNum =
      episode_number === undefined || episode_number === ''
        ? undefined
        : Number(episode_number);
    const assets = await this.projectSyncService.getProjectAssets(
      memberId,
      projectId,
      category,
      Number.isNaN(epNum as number) ? undefined : epNum,
    );
    return { success: true, data: assets };
  }

  @Put('projects/:id/assets')
  @ApiOperation({ summary: '保存项目资产数据' })
  async saveProjectAssets(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Body()
    dto: {
      category: string;
      data: Record<string, any>;
      episode_number?: number;
    },
  ) {
    const assets = await this.projectSyncService.saveProjectAssets(
      memberId,
      projectId,
      dto,
    );
    return { success: true, data: assets };
  }

  @Get('projects/:id/assets/list')
  @ApiOperation({ summary: '批量查询项目资产（支持多分类）' })
  async listProjectAssets(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Query() query: ListProjectAssetsQueryDto,
  ) {
    const assets = await this.projectSyncService.listProjectAssets(
      memberId,
      projectId,
      query.categories,
      query.episode_number,
    );
    return { success: true, data: assets };
  }

  @Put('projects/:id/assets/bulk')
  @ApiOperation({ summary: '批量保存项目资产（character/scene 等按行存储）' })
  async bulkSaveProjectAssets(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Body() dto: BulkSaveProjectAssetsDto,
  ) {
    const assets = await this.projectSyncService.bulkSaveProjectAssets(
      memberId,
      projectId,
      dto,
    );
    return { success: true, data: assets };
  }

  @Delete('projects/:id/assets/item')
  @ApiOperation({ summary: '删除单条项目资产' })
  async deleteProjectAsset(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Query('category') category: string,
    @Query('asset_key') asset_key: string,
    @Query('episode_number') episode_number?: string,
  ) {
    const epNum =
      episode_number === undefined || episode_number === ''
        ? undefined
        : Number(episode_number);
    await this.projectSyncService.deleteProjectAsset(
      memberId,
      projectId,
      category,
      asset_key,
      Number.isNaN(epNum as number) ? undefined : epNum,
    );
    return { success: true, message: '资产已删除' };
  }

  @Delete('projects/:id/assets')
  @ApiOperation({ summary: '删除项目资产数据' })
  async deleteProjectAssets(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Query('category') category?: string,
    @Query('episode_number') episode_number?: string,
  ) {
    const epNum =
      episode_number === undefined || episode_number === ''
        ? undefined
        : Number(episode_number);
    await this.projectSyncService.deleteProjectAssets(
      memberId,
      projectId,
      category,
      Number.isNaN(epNum as number) ? undefined : epNum,
    );
    return { success: true, message: '资产已删除' };
  }

  @Delete('projects/:id/clear-data')
  @ApiOperation({ summary: '清空项目所有业务数据（导入前清空，高危）' })
  async clearProjectData(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
  ) {
    await this.projectSyncService.clearProjectData(memberId, projectId);
    return { success: true, message: '项目数据已清空' };
  }
}
