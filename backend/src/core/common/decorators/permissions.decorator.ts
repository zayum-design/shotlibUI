import { SetMetadata } from '@nestjs/common';

export const PERMISSIONS_KEY = 'permissions';

/**
 * 权限装饰器
 * 用于标记需要特定权限码才能访问的接口
 * @example
 * @Permissions('system:admin:create')
 * @Permissions('system:database', 'system:code-generator')
 */
export const Permissions = (...permissions: string[]) =>
  SetMetadata(PERMISSIONS_KEY, permissions);
