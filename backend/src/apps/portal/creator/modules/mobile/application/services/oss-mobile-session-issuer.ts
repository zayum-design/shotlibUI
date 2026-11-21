import { Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import {
  MobileSessionIssueResult,
  MobileSessionIssuer,
} from './mobile-session-issuer';
import {
  AUTH_COOKIE_NAME,
  buildAuthCookieOptions,
  resolveRequestSecure,
} from '@core/auth/auth-cookie.util';
import {
  resolveJwtExpiresInSeconds,
} from '@core/auth/jwt.config';

/**
 * 开源版手机扫码会话签发实现
 *
 * 商业版通过 mobile-bridge 注入真实实现；开源版此前用 Noop（票据兑换成功但不种登录态）。
 * 但开源版现已启用全站强制登录：若仍用 Noop，手机扫码后所有 creator 接口都会 401，
 * 扫码只读页直接失效。因此这里签发与 PC 端同款的会员票据（scope=member），
 * 并写入 member_token cookie，手机浏览器后续请求即可带上登录态。
 *
 * cookie 域决策见 resolveAuthCookieDomain：
 * 页面源不属于配置的 COOKIE_DOMAIN 时降级为 host-only cookie（局域网 IP 访问开发环境的典型场景）。
 */
@Injectable()
export class OssMobileSessionIssuer implements MobileSessionIssuer {
  private readonly logger = new Logger(OssMobileSessionIssuer.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
  ) {}

  async issueSession(
    memberId: number,
    res: Response,
    origin?: string,
  ): Promise<MobileSessionIssueResult> {
    try {
      const expiresIn = resolveJwtExpiresInSeconds(this.configService);
      const token = await this.jwtService.signAsync(
        { sub: memberId, scope: 'member' },
        { expiresIn },
      );
      res.cookie(
        AUTH_COOKIE_NAME,
        token,
        buildAuthCookieOptions(this.configService, {
          origin,
          // 按实际请求协议决定是否带 Secure（手机走局域网 IP 明文访问时必须不带）
          secure: resolveRequestSecure(res),
        }),
      );
      this.logger.log(`[MobileSession] 已为 uid=${memberId} 签发手机端登录态`);
      return { ok: true };
    } catch (error) {
      this.logger.error(
        `[MobileSession] 签发手机端登录态失败：${(error as Error)?.message}`,
      );
      return { ok: false };
    }
  }
}
