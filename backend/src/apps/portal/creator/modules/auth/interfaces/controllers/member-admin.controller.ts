import {
  Controller,
  Get,
  Post,
  Body,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '@core/common/decorators/roles.decorator';
import { AuthService } from '../../application/services/auth.service';
import { CreateMemberDto } from '../../application/dto/auth.dto';

/**
 * 会员管理接口（仅超级管理员，uid=1）
 *
 * - GET  /api/admin/members  会员列表
 * - POST /api/admin/members  添加会员（用户名 + 初始密码）
 */
@Controller('api/admin/members')
@ApiTags('admin-members')
@Roles('super_admin')
export class MemberAdminController {
  constructor(private readonly authService: AuthService) {}

  @Get()
  @ApiOperation({ summary: '会员列表（超级管理员）' })
  async list() {
    const members = await this.authService.listMembers();
    return { success: true, data: members };
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '添加会员（超级管理员）' })
  async create(@Body() dto: CreateMemberDto) {
    const member = await this.authService.createMember(dto);
    return { success: true, data: member };
  }
}
