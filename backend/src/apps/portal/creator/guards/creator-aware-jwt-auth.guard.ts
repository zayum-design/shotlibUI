import { Injectable, CanActivate, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '@core/common/decorators/public.decorator';

/**
 * 开源版认证 Guard（由 oss-sync 整文件替换）
 *
 * 开源版完全无登录：所有请求视为固定本地用户（OSS_LOCAL_MEMBER_ID，默认 1），
 * 仅尊重 @Public() 装饰器（与商业版语义一致）。
 */
@Injectable()
export class CreatorAwareJwtAuthGuard implements CanActivate {
  private reflector = new Reflector();

  canActivate(context: ExecutionContext) {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const memberId = parseInt(process.env.OSS_LOCAL_MEMBER_ID || '1', 10);
    // 与商业版 member-jwt validate 返回结构保持一致（controller 用 @CurrentUser('id')）
    request.user = { id: memberId, sub: memberId, userType: 'member' };
    return true;
  }
}
