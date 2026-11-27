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
import {
  CreateProjectDto,
  UpdateProjectDto,
  SaveProjectDataDto,
  GetProjectsQueryDto,
} from '../dto/project-sync.dto';

@ApiTags('projects')
@ApiBearerAuth()
@Controller('api/creator')
@UseGuards(ProjectEditLockGuard)
export class ProjectController {
  constructor(private readonly projectSyncService: ProjectSyncService) {}

  @Get('projects')
  @ApiOperation({ summary: '获取当前用户的项目列表（支持分页）' })
  async getProjects(
    @CurrentUser('id') memberId: number,
    @Query() query: GetProjectsQueryDto,
  ) {
    const result = await this.projectSyncService.getProjects(memberId, query);
    return { success: true, data: result };
  }

  @Get('projects/stats')
  @ApiOperation({ summary: '批量获取项目资产统计（角色/场景/片段/音频数量）' })
  async getProjectStats(
    @CurrentUser('id') memberId: number,
    @Query('ids') ids?: string,
  ) {
    const idList = (ids || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 100);
    const stats = await this.projectSyncService.getProjectStats(
      memberId,
      idList,
    );
    return { success: true, data: stats };
  }

  @Post('projects')
  @ApiOperation({ summary: '创建新项目' })
  async createProject(
    @CurrentUser('id') memberId: number,
    @Body() dto: CreateProjectDto,
  ) {
    const project = await this.projectSyncService.createProject(memberId, dto);
    return { success: true, data: project };
  }

  @Put('projects/:id')
  @ApiOperation({ summary: '更新项目元数据' })
  async updateProject(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Body() dto: UpdateProjectDto,
  ) {
    const project = await this.projectSyncService.updateProject(
      memberId,
      projectId,
      dto,
    );
    return { success: true, data: project };
  }

  @Delete('projects/:id')
  @ApiOperation({ summary: '删除项目（软删除）' })
  async deleteProject(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
  ) {
    await this.projectSyncService.deleteProject(memberId, projectId);
    return { success: true, message: '项目已删除' };
  }

  @Post('projects/:id/restore')
  @ApiOperation({ summary: '恢复项目' })
  async restoreProject(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
  ) {
    const project = await this.projectSyncService.restoreProject(
      memberId,
      projectId,
    );
    return { success: true, data: project };
  }

  @Delete('projects/:id/purge')
  @ApiOperation({ summary: '永久删除项目（硬删除，不可恢复）' })
  async purgeProject(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
  ) {
    await this.projectSyncService.purgeProject(memberId, projectId);
    return { success: true, message: '项目已永久删除' };
  }

  @Get('projects/:id/data')
  @ApiOperation({ summary: '获取项目全局数据' })
  async getProjectData(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Query('category') category?: string,
  ) {
    const result = await this.projectSyncService.getProjectData(
      memberId,
      projectId,
      category,
    );
    return { success: true, data: result };
  }

  @Put('projects/:id/data')
  @ApiOperation({ summary: '保存项目全局数据' })
  async saveProjectData(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Body() dto: SaveProjectDataDto,
  ) {
    const result = await this.projectSyncService.saveProjectData(
      memberId,
      projectId,
      dto,
    );
    return { success: true, data: result };
  }
}
