import {
  Controller,
  Get,
  Post,
  Body,
  HttpCode,
  HttpStatus,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from '@core/common/decorators/public.decorator';
import { CurrentUser } from '@core/common/decorators/current-user.decorator';
import { ConfigService } from '@nestjs/config';
import { AuthService } from '../../application/services/auth.service';
import { ChangePasswordDto, LoginDto } from '../../application/dto/auth.dto';
import {
  AUTH_COOKIE_NAME,
  buildAuthCookieOptions,
  buildClearAuthCookieOptions,
  resolveRequestSecure,
} from '@core/auth/auth-cookie.util';

/**
 * 会员登录态接口（开源版）
 *
 * - POST /api/auth/login   登录（无需登录态，返回 token 并种 member_token cookie）
 * - GET  /api/auth/me      取当前登录会员资料
 * - POST /api/auth/logout  退出登录（清 cookie）
 * - POST /api/auth/change-password  当前会员修改自己的密码
 *
 * 无注册接口：账号只能由超级管理员在「添加会员」中创建。
 */
@Controller('api/auth')
@ApiTags('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly configService: ConfigService,
  ) {}

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({ summary: '会员登录（用户名 + 密码）' })
  async login(
    @Body() dto: LoginDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.authService.login(dto);
    res.cookie(
      AUTH_COOKIE_NAME,
      result.token,
      buildAuthCookieOptions(this.configService, {
        secure: resolveRequestSecure(res),
      }),
    );
    return {
      success: true,
      data: {
        token: result.token,
        expiresAt: result.expiresAt,
        member: result.member,
      },
    };
  }

  @Get('me')
  @ApiOperation({ summary: '取当前登录会员资料' })
  async me(@CurrentUser('id') memberId: number) {
    const member = await this.authService.getProfile(memberId);
    return { success: true, data: member };
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '退出登录（清除登录态 cookie）' })
  async logout(@Res({ passthrough: true }) res: Response) {
    res.clearCookie(
      AUTH_COOKIE_NAME,
      buildClearAuthCookieOptions(this.configService),
    );
    return { success: true, message: '已退出登录' };
  }

  @Post('change-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: '当前会员修改自己的密码' })
  async changePassword(
    @CurrentUser('id') memberId: number,
    @Body() dto: ChangePasswordDto,
  ) {
    await this.authService.changePassword(memberId, dto);
    return { success: true, message: '密码修改成功' };
  }
}
