import { Injectable, CanActivate, ExecutionContext } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '@core/common/decorators/public.decorator';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  private adminGuard = new (AuthGuard('admin-jwt') as any)();
  private memberGuard = new (AuthGuard('member-jwt') as any)();

  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext) {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) {
      return true;
    }

    // 安全修复：移除 @CliPublic 的 header/UA 旁路（x-cli-request 头可被任意伪造，
    // 等同于匿名后门）。CLI 场景请携带正常会员 token 访问。

    const request = context.switchToHttp().getRequest();
    const path = request.path || request.route?.path || request.url || '';

    // 根据请求路径选择对应的认证策略
    if (path.startsWith('/api/member')) {
      return this.memberGuard.canActivate(context);
    }
    return this.adminGuard.canActivate(context);
  }
}
