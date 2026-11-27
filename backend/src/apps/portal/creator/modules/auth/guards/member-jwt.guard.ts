import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { IS_PUBLIC_KEY } from '@core/common/decorators/public.decorator';
import { AUTH_COOKIE_NAME } from '@core/auth/auth-cookie.util';
import { AuthService } from '../application/services/auth.service';

/**
 * 会员鉴权守卫（开源版会员体系，全局生效）
 *
 * 规则：
 * - 标注 @Public() 的接口放行（登录接口、扫码票据兑换、TTS 等）
 * - 其余接口必须携带有效会员 token：
 *   Authorization: Bearer <token>（前端主路径，跨端口代理也一定到）
 *   或 cookie member_token=（手机扫码免登路径，浏览器自动带）
 * - token 有效则写入 request.user = { id, username, isSuperAdmin, roles }
 *   其中 id 即 uid，下游 @CurrentUser('id') 拿到的就是项目表 member_id 的过滤依据
 */
@Injectable()
export class MemberJwtGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly authService: AuthService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<Request>();
    const token = extractToken(request);

    if (!token) {
      throw new UnauthorizedException('请先登录');
    }

    const session = await this.authService.validateToken(token);
    if (!session) {
      throw new UnauthorizedException('登录状态已失效，请重新登录');
    }

    (request as any).user = {
      id: session.id,
      sub: session.id,
      username: session.username,
      userType: 'member',
      isSuperAdmin: session.isSuperAdmin,
      via: session.via,
      roles: session.isSuperAdmin ? ['super_admin', 'member'] : ['member'],
    };

    return true;
  }
}

/** 从请求中提取会员 token：优先 Authorization 头，其次 cookie */
function extractToken(request: Request): string | null {
  const authHeader = request.headers?.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }

  const cookies = (request as any).cookies;
  const fromParsedCookie = cookies?.[AUTH_COOKIE_NAME];
  if (typeof fromParsedCookie === 'string' && fromParsedCookie) {
    return fromParsedCookie;
  }

  // 未挂 cookie-parser 时的兜底：直接解析 Cookie 头
  const rawCookie = request.headers?.cookie;
  if (typeof rawCookie === 'string' && rawCookie) {
    for (const part of rawCookie.split(';')) {
      const [key, ...rest] = part.trim().split('=');
      if (key === AUTH_COOKIE_NAME) {
        const value = decodeURIComponent(rest.join('='));
        if (value) return value;
      }
    }
  }

  return null;
}
