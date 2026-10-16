/**
 * 错误消息脱敏工具
 * 从错误消息中移除/替换敏感信息（API Key、Secret Key、Token、Credential 等）
 */

// 需要脱敏的敏感模式
const SENSITIVE_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  // 火山引擎 AccessKey ID: AKLTxxxxxxxxxxxxxxxx
  { pattern: /AKLT[A-Za-z0-9]{20,}/g, replacement: '****' },
  // 通用 AccessKey: AKxxxxxxxxxxxxxxxx
  { pattern: /\bAK[A-Za-z0-9]{16,}\b/g, replacement: '****' },
  // Security Token
  {
    pattern: /security token\[[A-Za-z0-9_-]+\]/gi,
    replacement: 'security token[****]',
  },
  // URL 中的 Credential 参数
  {
    pattern: /X-Tos-Credential=[^&\s]+/g,
    replacement: 'X-Tos-Credential=****',
  },
  // URL 中的 Signature 参数
  { pattern: /X-Tos-Signature=[^&\s]+/g, replacement: 'X-Tos-Signature=****' },
  // Bearer Token
  { pattern: /Bearer\s+[A-Za-z0-9._-]+/g, replacement: 'Bearer ****' },
  // API Key 各种格式
  {
    pattern: /api[_-]?key[:=\s]+[A-Za-z0-9_-]+/gi,
    replacement: 'api_key=****',
  },
  // Secret Key
  {
    pattern: /secret[_-]?key[:=\s]+[A-Za-z0-9_-]+/gi,
    replacement: 'secret_key=****',
  },
  // 阿里云 AccessKey ID
  { pattern: /\bLTAI[A-Za-z0-9]{12,}\b/g, replacement: '****' },
  // 通用长密钥（32位以上十六进制/Base64字符串）
  { pattern: /\b[a-f0-9]{32,}\b/g, replacement: '****' },
];

/**
 * 对错误消息进行脱敏处理
 * @param message 原始错误消息
 * @returns 脱敏后的错误消息
 */
export function sanitizeErrorMessage(message: string): string {
  if (!message || typeof message !== 'string') {
    return message;
  }

  let sanitized = message;
  for (const { pattern, replacement } of SENSITIVE_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }
  return sanitized;
}

/**
 * 对任意值进行脱敏（支持字符串、Error对象、对象）
 * @param value 需要脱敏的值
 * @returns 脱敏后的字符串
 */
export function sanitizeErrorValue(value: unknown): string {
  if (value instanceof Error) {
    return sanitizeErrorMessage(value.message);
  }
  if (typeof value === 'string') {
    return sanitizeErrorMessage(value);
  }
  if (value === null || value === undefined) {
    return String(value);
  }
  return sanitizeErrorMessage(JSON.stringify(value));
}
