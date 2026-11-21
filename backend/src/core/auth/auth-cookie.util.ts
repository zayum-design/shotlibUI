import { ConfigService } from '@nestjs/config';
import type { CookieOptions } from 'express';

/**
 * 登录态 Cookie 工具（开源版会员体系）
 *
 * Cookie 名统一为 member_token：
 * - 前端 shared/config/api.ts 的 getMemberTokenFromCookie 按此名读取，
 *   读出后以 Authorization: Bearer <token> 头发送（跨端口代理场景下 cookie 未必透传，头一定到）
 * - 后端守卫同时支持 Authorization 头与 cookie 两种来源
 */

/** 登录态 cookie 名 */
export const AUTH_COOKIE_NAME = 'member_token';

/** 登录态 cookie 有效期：7 天 */
export const AUTH_COOKIE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

export interface AuthCookieOptions {
  /**
   * 页面源（Origin）。手机扫码免登时来自手机浏览器，与 PC 端不同源：
   * 只有当来源属于配置的 COOKIE_DOMAIN 时才允许带 domain（跨子域 SSO），
   * 否则必须降级为 host-only cookie，否则浏览器直接拒收（局域网 IP 访问开发环境典型场景）。
   */
  origin?: string;
  /**
   * 本次请求是否走 HTTPS（决定 cookie 是否带 Secure 标记）。
   * ⚠️ 必须按**实际请求协议**判定，不能按 NODE_ENV：
   * 生产模式（NODE_ENV=production）下的局域网明文访问（如 http://192.168.x.x:5177）
   * 会让浏览器直接丢弃带 Secure 的 cookie ⇒ 登录态存不住 ⇒ 所有接口 401。
   */
  secure?: boolean;
}

/**
 * 解析最终生效的 cookie domain：
 * - 未配置 COOKIE_DOMAIN → undefined（host-only，最安全）
 * - 配置了 COOKIE_DOMAIN 且当前页面源属于该域 → 使用该 domain（跨子域 SSO）
 * - 配置了 COOKIE_DOMAIN 但当前页面源不属于该域 → undefined（降级 host-only）
 */
export function resolveAuthCookieDomain(
  configService: ConfigService,
  origin?: string,
): string | undefined {
  const domain = configService.get<string>('COOKIE_DOMAIN');
  if (!domain) return undefined;
  if (!origin) return domain;
  try {
    const host = new URL(origin).hostname;
    const target = domain.replace(/^\./, '');
    return host === target || host.endsWith(`.${target}`) ? domain : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 判定本次请求是否走 HTTPS：
 * - 直连 TLS → req.secure
 * - 反向代理（nginx）→ X-Forwarded-Proto（main.ts 已 set('trust proxy','loopback')）
 * 两者都取不到 ⇒ 明文 ⇒ 不加 Secure
 */
export function resolveRequestSecure(res: {
  req?: {
    secure?: boolean;
    headers?: Record<string, string | string[] | undefined>;
  };
}): boolean {
  const req = res?.req;
  if (req?.secure) return true;
  const raw = req?.headers?.['x-forwarded-proto'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (typeof first === 'string') {
    return first.split(',')[0].trim().toLowerCase() === 'https';
  }
  return false;
}

/** 构造登录态 cookie 选项（登录、扫码免登共用） */
export function buildAuthCookieOptions(
  configService: ConfigService,
  options: AuthCookieOptions = {},
): CookieOptions {
  const domain = resolveAuthCookieDomain(configService, options.origin);
  return {
    // 前端需要用 JS 读取 cookie 再塞进 Authorization 头，故不能 httpOnly
    httpOnly: false,
    // 按实际请求协议判定（不是 NODE_ENV）：明文局域网访问必须不带 Secure，
    // 否则浏览器直接丢弃 cookie ⇒ 登录态丢失 ⇒ 全站 401
    secure: !!options.secure,
    sameSite: 'lax',
    maxAge: AUTH_COOKIE_MAX_AGE,
    path: '/',
    ...(domain ? { domain } : {}),
  };
}

/** 清除登录态 cookie（参数需与设置时一致，否则浏览器不会删除） */
export function buildClearAuthCookieOptions(
  configService: ConfigService,
  options: AuthCookieOptions = {},
): CookieOptions {
  const domain = resolveAuthCookieDomain(configService, options.origin);
  return {
    path: '/',
    ...(domain ? { domain } : {}),
  };
}
