import {
  Controller,
  Get,
  Post,
  Param,
  Query,
  Body,
  ParseIntPipe,
  DefaultValuePipe,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { ProjectEditLockGuard } from '../guards/project-edit-lock.guard';
import { ProjectSyncService } from '../services/project-sync.service';
import { CreateSnapshotDto } from '../dto/snapshot.dto';

@ApiTags('snapshots')
@ApiBearerAuth()
@Controller('api/creator')
@UseGuards(ProjectEditLockGuard)
export class SnapshotController {
  constructor(private readonly projectSyncService: ProjectSyncService) {}

  @Get('projects/:id/snapshots')
  @ApiOperation({ summary: '获取项目快照列表' })
  async getSnapshots(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Query('scope') scope?: string,
    @Query('episode_id') episodeId?: string,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit?: number,
  ) {
    const snapshots = await this.projectSyncService.getSnapshots(
      memberId,
      projectId,
      {
        scope,
        episode_id: episodeId,
        limit,
      },
    );
    return { success: true, data: snapshots };
  }

  @Post('projects/:id/snapshots')
  @ApiOperation({ summary: '创建快照' })
  async createSnapshot(
    @CurrentUser('id') memberId: number,
    @Param('id') projectId: string,
    @Body() dto: CreateSnapshotDto,
  ) {
    const snapshot = await this.projectSyncService.createSnapshot(
      memberId,
      projectId,
      dto,
    );
    return { success: true, data: snapshot };
  }

  @Post('snapshots/:id/restore')
  @ApiOperation({ summary: '恢复快照' })
  async restoreSnapshot(
    @CurrentUser('id') memberId: number,
    @Param('id') snapshotId: string,
  ) {
    const result = await this.projectSyncService.restoreSnapshot(
      memberId,
      snapshotId,
    );
    return { success: true, data: result };
  }
}
