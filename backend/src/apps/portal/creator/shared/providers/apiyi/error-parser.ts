import { BaseErrorParser } from '@/shared/ai/domain/errors/base-error-parser';
import {
  ErrorCategory,
  ParsedModelError,
} from '@/shared/ai/domain/errors/model-error-parser.interface';

/**
 * API易(apiyi.com)错误解析器
 *
 * OpenAI 兼容协议,错误结构为 { error: { message, type, code } };
 * 网关层另有额度/分组类错误。映射为友好中文提示。
 */
export class ApiYiErrorParser extends BaseErrorParser {
  protected readonly providerName = 'API易';

  private readonly errorCodeMap: Record<string, string> = {
    // ========== 敏感内容 ==========
    content_policy_violation: '内容包含敏感信息，请修改后重试',
    content_filter: '内容包含敏感信息，请修改后重试',
    moderation_blocked: '内容包含敏感信息，请修改后重试',
    sensitive_content_detected: '内容包含敏感信息，请修改后重试',

    // ========== 认证/权限 ==========
    authentication_error: '认证失败，请稍后重试',
    invalid_api_key: '认证失败，请稍后重试',
    invalid_request_error: '请求格式有误，请检查后重试',
    permission_denied: '权限不足，请稍后重试',
    insufficient_group: '当前密钥分组无权访问该模型，请检查通道分组',

    // ========== 资源/配额 ==========
    insufficient_quota: '账户额度不足，请稍后再试',
    quota_exceeded: '配额已用完，请稍后再试',
    insufficient_balance: '账户余额不足，请稍后再试',
    rate_limit_error: '请求过于频繁，请稍后再试',
    rate_limit_exceeded: '请求过于频繁，请稍后再试',
    429: '请求过于频繁，请稍后再试',

    // ========== 参数/输入 ==========
    invalid_parameter: '请求参数无效，请检查后重试',
    image_too_large: '图片尺寸过大，请压缩后重试',
    unsupported_image_format: '不支持的图片格式，请使用 PNG/JPG/WebP',
    model_not_found: '模型不存在或未开通，请检查模型 ID',
    context_length_exceeded: '输入内容过长，请精简后重试',

    // ========== 服务状态 ==========
    service_unavailable: '服务暂时不可用，请稍后重试',
    internal_error: '服务内部错误，请稍后重试',
    server_error: '服务器错误，请稍后重试',
    api_error: '网关响应异常，请稍后重试',
    upstream_error: '上游模型服务异常，请稍后重试或切换模型',
    timeout: '请求超时，请稍后重试',

    // ========== 通用 ==========
    bad_request: '请求格式有误，请检查后重试',
    not_found: '请求的资源不存在',
  };

  /** OpenAI 兼容错误 → 友好中文 */
  private translate(code?: string, rawMessage?: string): string {
    for (const key of [code]) {
      if (key) {
        const mapped = this.errorCodeMap[String(key)];
        if (mapped) return mapped;
      }
    }
    const lowered = (rawMessage || '').toLowerCase();
    if (lowered.includes('quota') || lowered.includes('balance')) {
      return '账户额度不足，请稍后再试';
    }
    if (lowered.includes('rate limit') || lowered.includes('429')) {
      return '请求过于频繁，请稍后再试';
    }
    if (lowered.includes('api key') || lowered.includes('unauthorized') || lowered.includes('authentication')) {
      return '认证失败，请稍后重试';
    }
    if (lowered.includes('content_policy') || lowered.includes('safety')) {
      return '内容包含敏感信息，请修改后重试';
    }
    if (lowered.includes('group') || lowered.includes('channel')) {
      return '当前密钥分组无权访问该模型，请检查通道分组';
    }
    return rawMessage || '图片生成失败，请稍后重试';
  }

  /** 解析业务错误(HTTP 200 但返回 error 字段,OpenAI 兼容结构) */
  parseBusinessError(rawData: any): ParsedModelError | null {
    if (!rawData) return null;
    const errorObj = rawData.error || rawData.data?.error;
    if (!errorObj) return null;

    const code =
      typeof errorObj === 'string' ? undefined : errorObj.code || errorObj.type || 'API_ERROR';
    const rawMessage =
      typeof errorObj === 'string'
        ? errorObj
        : errorObj.message || errorObj.error || JSON.stringify(errorObj);
    const message = this.translate(code, rawMessage);
    const isContentPolicy = /content_policy|safety|moderation|sensitive/i.test(
      `${code} ${rawMessage}`,
    );
    const isQuota = /quota|balance|insufficient/i.test(`${code} ${rawMessage}`);
    const isRateLimit = /rate.limit|429|throttl/i.test(`${code} ${rawMessage}`);

    return {
      message: `[API易] ${message}`,
      code: code || 'API_ERROR',
      category: isContentPolicy
        ? ErrorCategory.CONTENT_POLICY
        : isQuota
          ? ErrorCategory.QUOTA_EXCEEDED
          : isRateLimit
            ? ErrorCategory.API_ERROR
            : ErrorCategory.API_ERROR,
      retryable: !isContentPolicy && !isQuota,
      raw: rawData,
    };
  }
}
