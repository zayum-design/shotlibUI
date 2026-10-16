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

/** 判断 Origin 是否在 CORS 白名单内（含开发环境全放行规则） */
export function isAllowedCorsOrigin(origin: string): boolean {
  if (process.env.NODE_ENV === 'development') return true;
  return getAllowedCorsOrigins().includes(origin);
}
