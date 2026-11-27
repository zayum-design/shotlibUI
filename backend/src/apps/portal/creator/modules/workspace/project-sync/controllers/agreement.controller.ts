import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { ProjectSyncService } from '../services/project-sync.service';

@ApiTags('agreements')
@ApiBearerAuth()
@Controller('api/creator')
export class AgreementController {
  constructor(private readonly projectSyncService: ProjectSyncService) {}

  @Get('agreements')
  @ApiOperation({ summary: '获取协议列表' })
  async listAgreements(@Query('type') type?: string) {
    const agreements = await this.projectSyncService.listAgreements(type);
    return { success: true, data: agreements };
  }

  @Get('agreements/:type')
  @ApiOperation({ summary: '获取指定类型的最新协议' })
  async getAgreementByType(@Param('type') type: string) {
    const agreement = await this.projectSyncService.getAgreement(type);
    if (!agreement) return { success: false, message: '协议不存在' };
    return { success: true, data: agreement };
  }

  @Get('agreements/:type/:version')
  @ApiOperation({ summary: '获取指定版本协议' })
  async getAgreementByVersion(
    @Param('type') type: string,
    @Param('version') version: string,
  ) {
    const agreement = await this.projectSyncService.getAgreement(type, version);
    if (!agreement) return { success: false, message: '协议不存在' };
    return { success: true, data: agreement };
  }

  // 安全修复：协议（用户协议/隐私政策）为平台级法律文本，普通创作者不可增删改。
  // 以下写接口已下线（410），内容管理请走 admin 后台配置或数据库维护。
  @Post('agreements')
  @ApiOperation({ summary: '创建协议（已下线）' })
  async createAgreement() {
    throw new HttpException('协议管理接口已下线', HttpStatus.GONE);
  }

  @Put('agreements/:id')
  @ApiOperation({ summary: '更新协议（已下线）' })
  async updateAgreement() {
    throw new HttpException('协议管理接口已下线', HttpStatus.GONE);
  }

  @Delete('agreements/:id')
  @ApiOperation({ summary: '删除协议（已下线）' })
  async deleteAgreement() {
    throw new HttpException('协议管理接口已下线', HttpStatus.GONE);
  }

  @Get('agreements/status/me')
  @ApiOperation({ summary: '获取当前用户协议签署状态' })
  async getUserAgreementStatus(
    @CurrentUser('id') memberId: number,
    @Query('type') type: string,
  ) {
    const status = await this.projectSyncService.getUserAgreementStatus(
      memberId,
      type,
    );
    return { success: true, data: status };
  }
}
