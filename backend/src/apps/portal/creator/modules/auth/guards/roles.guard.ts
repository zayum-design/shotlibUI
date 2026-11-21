import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ROLES_KEY } from '@core/common/decorators/roles.decorator';

/**
 * 角色守卫（开源版会员体系，全局生效）
 *
 * 与 MemberJwtGuard 的执行顺序：MemberJwtGuard 先跑（写入 request.user.roles），
 * 本守卫再校验 @Roles(...) 声明的角色；未声明角色则放行。
 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<string[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!required || required.length === 0) return true;

    const user = context.switchToHttp().getRequest()?.user;
    const roles: string[] = Array.isArray(user?.roles) ? user.roles : [];

    if (required.some((role) => roles.includes(role))) return true;

    throw new ForbiddenException('没有权限执行该操作');
  }
}
