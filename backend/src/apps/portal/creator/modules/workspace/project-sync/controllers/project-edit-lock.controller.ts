import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { ProjectEditLockService } from '../services/project-edit-lock.service';
import { ProjectService } from '../services/project.service';

/**
 * 项目创作锁接口
 *
 * - GET  读取只读状态（网页/pilot 用，判断要不要把编辑区置只读）
 * - POST acquire / renew / release：仅 agent 票据(via=agent)可调用，网页票据不可自行加锁
 */
@Controller('api/creator')
@ApiTags('project-edit-lock')
export class ProjectEditLockController {
  constructor(
    private readonly locks: ProjectEditLockService,
    private readonly projects: ProjectService,
  ) {}

  private assertAgent(user: { id?: number; via?: string }): number {
    if (typeof user?.id !== 'number') throw new ForbiddenException('请先登录');
    if (user.via !== 'agent') {
      throw new ForbiddenException('创作锁仅支持 Skill（agent 授权）调用');
    }
    return user.id;
  }

  @Get('projects/:id/edit-lock')
  @ApiOperation({ summary: '读取项目创作锁状态（只读判定）' })
  async status(
    @CurrentUser() user: { id?: number },
    @Param('id') projectId: string,
  ) {
    if (typeof user?.id === 'number') {
      await this.projects.assertProjectOwned(user.id, projectId);
    }
    return { success: true, data: await this.locks.getStatus(projectId) };
  }

  @Post('projects/:id/edit-lock/acquire')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Skill 加锁项目' })
  async acquire(
    @CurrentUser() user: { id?: number; via?: string },
    @Param('id') projectId: string,
  ) {
    const memberId = this.assertAgent(user);
    await this.projects.assertProjectOwned(memberId, projectId);
    return { success: true, data: await this.locks.acquire(projectId, memberId) };
  }

  @Post('projects/:id/edit-lock/renew')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Skill 续期项目锁' })
  async renew(
    @CurrentUser() user: { id?: number; via?: string },
    @Param('id') projectId: string,
  ) {
    const memberId = this.assertAgent(user);
    await this.projects.assertProjectOwned(memberId, projectId);
    return { success: true, data: await this.locks.renew(projectId, memberId) };
  }

  @Post('projects/:id/edit-lock/release')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Skill 释放项目锁' })
  async release(
    @CurrentUser() user: { id?: number; via?: string },
    @Param('id') projectId: string,
  ) {
    const memberId = this.assertAgent(user);
    await this.projects.assertProjectOwned(memberId, projectId);
    return { success: true, data: await this.locks.release(projectId, memberId) };
  }
}
