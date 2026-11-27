import { Controller, Get, Put, Body } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { ProjectSyncService } from '../services/project-sync.service';
import { SaveUserPreferenceDto } from '../dto/project-sync.dto';

@ApiTags('user-preferences')
@ApiBearerAuth()
@Controller('api/creator')
export class UserPreferenceController {
  constructor(private readonly projectSyncService: ProjectSyncService) {}

  @Get('projects/preferences/me')
  @ApiOperation({ summary: '获取当前用户偏好设置' })
  async getUserPreference(@CurrentUser('id') memberId: number) {
    const preference =
      await this.projectSyncService.getUserPreference(memberId);
    return { success: true, data: preference };
  }

  @Put('projects/preferences/me')
  @ApiOperation({ summary: '保存当前用户偏好设置' })
  async saveUserPreference(
    @CurrentUser('id') memberId: number,
    @Body() dto: SaveUserPreferenceDto,
  ) {
    const preference = await this.projectSyncService.saveUserPreference(
      memberId,
      dto,
    );
    return { success: true, data: preference };
  }
}
