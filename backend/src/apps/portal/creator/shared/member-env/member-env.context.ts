/**
 * 统一配置读取出口:所有配置一律从 process.env 读取。
 *
 * isSaasMode / hasMemberEnvContext / currentMemberId 仅为兼容既有调用点保留,
 * 恒返回非 SaaS 口径(false / false / null)。
 */

export function getMemberEnvValue(key: string): string {
  return process.env[key] || '';
}

export function isSaasMode(): boolean {
  return false;
}

export function hasMemberEnvContext(): boolean {
  return false;
}

export function currentMemberId(): number | null {
  return null;
}
