import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  ParseIntPipe,
  Body,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn } from 'class-validator';
import { Roles } from '@core/common/decorators/roles.decorator';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { AuthService } from '../../application/services/auth.service';
import { CreateMemberDto } from '../../application/dto/auth.dto';

/** 禁用/启用请求体（白名单校验:全局 ValidationPipe forbidNonWhitelisted） */
class SetMemberStatusDto {
  @IsIn(['active', 'disabled'], { message: 'status 仅支持 active / disabled' })
  status: 'active' | 'disabled';
}

/**
 * 会员管理接口（仅超级管理员，uid=1）
 *
 * - GET    /api/admin/members           会员列表
 * - POST   /api/admin/members           添加会员（用户名 + 初始密码）
 * - PUT    /api/admin/members/:id/status 禁用/启用会员
 * - DELETE /api/admin/members/:id       删除会员及其名下全部项目与关联数据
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

  @Put(':id/status')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '禁用/启用会员（超级管理员;不能操作自己与其他超管）' })
  async setStatus(
    @CurrentUser('id') operatorId: number,
    @Param('id', ParseIntPipe) memberId: number,
    @Body() dto: SetMemberStatusDto,
  ) {
    const member = await this.authService.setMemberStatus(
      operatorId,
      memberId,
      dto.status,
    );
    return { success: true, data: member };
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: '删除会员及其名下全部项目与关联数据（超级管理员;不可恢复）',
  })
  async remove(
    @CurrentUser('id') operatorId: number,
    @Param('id', ParseIntPipe) memberId: number,
  ) {
    await this.authService.deleteMember(operatorId, memberId);
    return { success: true };
  }
}
