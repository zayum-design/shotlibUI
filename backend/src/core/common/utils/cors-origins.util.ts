/**
 * CORS 白名单统一工具
 * main.ts 的 enableCors 与 HttpExceptionFilter 共用同一份白名单逻辑，
 * 避免异常响应路径绕过白名单反射任意 Origin（安全修复）
 */
export function getAllowedCorsOrigins(): string[] {
  const isDevelopment = process.env.NODE_ENV === 'development';
  const corsOriginsEnv = process.env.CORS_ALLOWED_ORIGINS || '';
  const defaultOrigins = isDevelopment
    ? 'http://localhost:5173,http://localhost:5174,http://localhost:5175'
    : 'https://creator.shotlib.com,https://admin.shotlib.com,https://shotlib.com,https://www.shotlib.com';
  return (corsOriginsEnv || defaultOrigins)
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
}

/**
 * 判断 Origin 是否为私网/本机地址（开源自部署场景：局域网多设备访问）
 * 覆盖:IPv4 回环与 RFC1918 私网段、IPv6 回环、localhost 及 *.local(mDNS)
 */
export function isPrivateNetworkOrigin(origin: string): boolean {
  const m = /^https?:\/\/([[\w.-]+|\[[^\]]+\])(:\d+)?$/.exec(origin);
  if (!m) return false;
  const rawHost = m[1];
  // IPv6 字面量([::1] 形式):仅放行回环
  if (rawHost.startsWith('[')) {
    return rawHost === '[::1]';
  }
  const host = rawHost.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local')) return true;
  const ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ip) return false;
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  if (ip.slice(1).some((p) => Number(p) > 255)) return false;
  if (a === 127) return true; // 回环
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  return false;
}

/**
 * 判断 Origin 是否在 CORS 白名单内
 * 优先级:开发环境全放行 > env/默认白名单精确匹配 > 私网 origin 放行(自部署多设备访问)
 * (2026-10-25 修复:局域网 IP 访问前端时 Origin 不在白名单,被 CORS 拒绝后
 *  HttpExceptionFilter 兜底成 500「系统繁忙」,掩盖真实原因)
 */
export function isAllowedCorsOrigin(origin: string): boolean {
  if (process.env.NODE_ENV === 'development') return true;
  if (getAllowedCorsOrigins().includes(origin)) return true;
  return isPrivateNetworkOrigin(origin);
}
