/**
 * 配置读取单点出口：厂商 Key/OSS/ComfyUI/IR 等一律经此读取，勿绕过直读 env；
 * 未来如需多租户只需替换此函数。
 */
export function getMemberEnvValue(key: string): string {
  return process.env[key] || '';
}
