import { Body, Controller, Get, HttpCode, HttpStatus, Put } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { MemberEnvStoreService } from './member-env-store.service';
import { SaveMemberEnvSettingsDto } from './dto/member-env.dto';
import { MEMBER_ENV_KEYS } from './member-env.keys';
import { isSaasMode } from './member-env.context';

/**
 * 会员个人配置接口(SaaS 模式)
 *
 * - GET /api/creator/member-env/settings  读本人配置 + 白名单元信息(面板渲染依据)
 * - PUT /api/creator/member-env/settings  保存本人配置(全量替换,空串=删除该项)
 *
 * 按登录会员隔离(@CurrentUser('id'));SaaS 关闭时 GET 返回 saasMode:false
 * (前端据此隐藏设定按钮),PUT 直接 400。
 */
@Controller('api/creator/member-env')
@ApiTags('member-env')
export class MemberEnvController {
  constructor(private readonly store: MemberEnvStoreService) {}

  @Get('settings')
  @ApiOperation({ summary: '读当前会员的个人配置(SaaS 模式)' })
  async getSettings(@CurrentUser('id') memberId: number) {
    if (!isSaasMode()) {
      return { success: true, data: { saasMode: false, keys: [], values: {} } };
    }
    const values = await this.store.getValues(memberId);
    return {
      success: true,
      data: { saasMode: true, keys: MEMBER_ENV_KEYS, values },
    };
  }

  @Put('settings')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '保存当前会员的个人配置(SaaS 模式)' })
  async saveSettings(
    @CurrentUser('id') memberId: number,
    @Body() dto: SaveMemberEnvSettingsDto,
  ) {
    if (!isSaasMode()) {
      return { success: false, message: 'SaaS 模式未开启,无法保存个人配置' };
    }
    const values = await this.store.saveValues(memberId, dto.values || {});
    return { success: true, data: { values } };
  }
}
