import { ConfigService } from '@nestjs/config';

/**
 * JWT 配置统一出口（开源版会员体系）
 *
 * 会员登录票据（scope=member）与手机扫码免登票据（scope=mobile-view）共用同一把
 * 密钥，因此这里提供单一解析函数，任何模块注册 JwtModule 时都必须走它，
 * 避免两处各写一份 fallback 导致密钥不一致（签发的 token 验不过）。
 */
export const DEFAULT_JWT_SECRET = 'shotlib-oss-dev-secret-change-in-production';

/** 默认有效期：7 天（与登录 cookie maxAge 对齐） */
export const DEFAULT_JWT_EXPIRES_IN = '7d';

/** 解析 JWT 密钥：优先环境变量 JWT_SECRET，其次固定开发默认值 */
export function resolveJwtSecret(configService: ConfigService): string {
  return configService.get<string>('JWT_SECRET') || DEFAULT_JWT_SECRET;
}

/**
 * 解析 JWT 有效期（秒）。
 *
 * 统一换算成「秒数」而不是 '7d' 这类字符串：
 * @nestjs/jwt 的 expiresIn 类型是 number | StringValue（模板字符串类型），
 * 运行时字符串没问题但类型上不兼容动态 string，这里直接给数字最稳。
 */
export function resolveJwtExpiresInSeconds(configService: ConfigService): number {
  const raw =
    configService.get<string>('JWT_EXPIRES_IN') || DEFAULT_JWT_EXPIRES_IN;
  return parseDurationToSeconds(raw);
}

/** 把 '7d' / '12h' / '30m' / '3600' 换算成秒数 */
export function parseDurationToSeconds(raw: string): number {
  const text = String(raw || '').trim();
  const match = /^(\d+)\s*([smhd])?$/i.exec(text);
  if (!match) return 7 * 24 * 60 * 60;
  const value = parseInt(match[1], 10);
  const unit = (match[2] || 's').toLowerCase();
  const multiplier =
    unit === 'd' ? 86400 : unit === 'h' ? 3600 : unit === 'm' ? 60 : 1;
  return value * multiplier;
}

/** 秒数换算成毫秒（用于前端展示到期时间） */
export function secondsToMs(seconds: number): number {
  return seconds * 1000;
}
