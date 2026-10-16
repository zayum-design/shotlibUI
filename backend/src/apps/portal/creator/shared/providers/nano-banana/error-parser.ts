import { BaseErrorParser } from '@/shared/ai/domain/errors/base-error-parser';
import {
  ErrorCategory,
  ParsedModelError,
} from '@/shared/ai/domain/errors/model-error-parser.interface';

/**
 * Nano Banana 错误解析器
 *
 * Nano Banana 错误特征：
 * - HTTP 200 + { error: { code, message } }
 * - error.message 中可能嵌套上游服务的 JSON 错误字符串
 * - 轮询中 processingStatus: 'failed' + errorMessage
 *
 * Nano Banana 使用的错误码与 OpenAI 兼容或自定义
 */
export class NanoBananaErrorParser extends BaseErrorParser {
  protected readonly providerName = 'Nano Banana';

  /**
   * 错误码精确映射表
   * 优先于文本匹配
   */
  private readonly errorCodeMap: Record<string, string> = {
    // ========== 敏感内容 ==========
    InputTextSensitiveContentDetected: '输入文本包含敏感信息，请修改后重试',
    InputImageSensitiveContentDetected:
      '输入图片包含敏感信息，请更换图片后重试',
    OutputImageSensitiveContentDetected:
      '生成结果包含敏感信息，请尝试更换描述后重试',
    SensitiveContentDetected: '内容包含敏感信息，请修改后重试',
    ContentModerationFailed: '内容安全检测未通过，请修改后重试',
    content_policy_violation: '内容包含敏感信息，请修改后重试',
    content_filtered: '内容包含敏感信息，请修改后重试',

    // ========== 认证/权限 ==========
    authentication_error: '认证失败，请稍后重试',
    api_key_invalid: '认证失败，请稍后重试',
    api_key_expired: '认证过期，请稍后重试',
    unauthorized: '未授权访问，请检查权限配置',
    permission_denied: '权限不足，请稍后重试',

    // ========== 资源/配额 ==========
    credits_exhausted: '生成额度已用完，请稍后再试',
    out_of_credits: '生成额度已用完，请稍后再试',
    insufficient_quota: '账户额度不足，请稍后再试',
    quota_exceeded: '配额已用完，请稍后再试',
    rate_limit_error: '请求过于频繁，请稍后再试',
    rate_limit_exceeded: '请求过于频繁，请稍后再试',
    throttled: '请求被限流，请稍后再试',

    // ========== 参数/输入错误 ==========
    invalid_parameter: '请求参数无效，请检查后重试',
    invalid_request: '请求格式有误，请检查后重试',
    parameter_invalid: '请求参数无效，请检查后重试',
    prompt_too_long: '提示词过长，请精简后重试',
    text_too_long: '输入文本过长，请精简后重试',
    image_too_large: '图片尺寸过大，请压缩后重试',
    unsupported_format: '不支持的图片格式，请使用 JPG/PNG/WebP',

    // ========== 服务状态 ==========
    service_unavailable: '服务暂时不可用，请稍后重试',
    internal_error: '服务内部错误，请稍后重试',
    server_error: '服务器错误，请稍后重试',
    backend_error: '服务响应异常，请稍后重试',
    model_unavailable: '模型暂时不可用，请稍后重试或切换其他模型',
    queue_full: '服务繁忙，请稍后再试',
    busy: '服务繁忙，请稍后再试',

    // ========== 通用 ==========
    bad_request: '请求格式有误，请检查后重试',
    not_found: '请求的资源不存在',
    timeout: '请求超时，请稍后重试',
  };

  /**
   * 将技术错误信息转换为友好中文提示
   */
  private translateMessage(rawMessage: string, errorCode?: string): string {
    if (!rawMessage) return rawMessage;
    const msg = rawMessage;

    // 0. 优先按 errorCode 精确映射
    if (errorCode && this.errorCodeMap[errorCode]) {
      return this.errorCodeMap[errorCode];
    }

    // 1. Nano Banana 特有错误映射（文本模式兜底）
    const errorMappings: Array<{ pattern: RegExp; replacement: string }> = [
      // 生成额度耗尽
      {
        pattern: /credits? exhausted|out of credits|额度耗尽|积分不足/i,
        replacement: '生成额度已用完，请稍后再试',
      },
      // 队列繁忙
      {
        pattern: /queue full|busy|队列已满|服务繁忙|congestion/i,
        replacement: '服务繁忙，请稍后再试',
      },
      // 图片尺寸/格式问题
      {
        pattern:
          /image size|invalid image|unsupported format|图片尺寸|图片格式/i,
        replacement: '图片尺寸或格式不符合要求，请检查后重试',
      },
      // 提示词过长
      {
        pattern: /prompt too long| exceeds .* length|提示词过长/i,
        replacement: '提示词过长，请精简后重试',
      },
      // 内容安全
      {
        pattern:
          /content policy|safety|moderation|sensitive|harmful|violates|blocked|内容安全|敏感|违规/i,
        replacement: '内容可能包含敏感信息，请修改提示词后重试',
      },
      // 余额不足
      {
        pattern:
          /InsufficientBalance|余额不足|额度不足|quota|insufficient|billing/i,
        replacement: '账户额度不足，请稍后再试',
      },
      // 请求频率超限
      {
        pattern:
          /RateLimitExceeded|rate limit|throttle|too many requests|请求过于频繁/i,
        replacement: '请求过于频繁，请稍后再试',
      },
      // 超时
      {
        pattern: /timeout|timed out|超时/i,
        replacement: '请求超时，请稍后重试',
      },
      // 服务不可用
      {
        pattern:
          /service unavailable|internal error|server error|服务不可用|服务器错误/i,
        replacement: '服务暂时不可用，请稍后重试',
      },
      // 认证失败
      {
        pattern: /unauthorized|authentication|api key|密钥|认证失败/i,
        replacement: '认证失败，请稍后重试',
      },
    ];

    for (const { pattern, replacement } of errorMappings) {
      if (pattern.test(msg)) {
        return msg.replace(pattern, replacement);
      }
    }

    return msg;
  }

  parseHttpError(response: Response, bodyText?: string): ParsedModelError {
    const base = super.parseHttpError(response, bodyText);
    const parsedBody = this.tryParseJson(bodyText);
    const errorCode =
      parsedBody?.error?.code || parsedBody?.error?.type || base.code;
    const nestedMsg = this.extractNestedErrorMessage(parsedBody?.error);
    if (nestedMsg && errorCode) {
      base.message = `[${this.providerName}] ${this.translateMessage(nestedMsg, errorCode)}`;
    } else {
      const prefix = `[${this.providerName}] `;
      const rawMsg = base.message.startsWith(prefix)
        ? base.message.slice(prefix.length)
        : base.message;
      base.message = prefix + this.translateMessage(rawMsg, errorCode);
    }
    return base;
  }

  parseBusinessError(rawData: any): ParsedModelError | null {
    if (!rawData) return null;

    const errorObj = rawData.error || rawData.data?.error;
    if (!errorObj) return null;

    // error 可能是字符串或对象
    const code =
      typeof errorObj === 'string'
        ? undefined
        : errorObj.code || errorObj.type || 'API_ERROR';
    const rawMessage =
      typeof errorObj === 'string'
        ? errorObj
        : errorObj.message || errorObj.error || JSON.stringify(errorObj);

    // 尝试从嵌套消息中提取真实错误
    const extractedMessage =
      this.extractNestedErrorMessage(rawMessage) || rawMessage;
    const translatedMessage = this.translateMessage(extractedMessage, code);

    const isContentPolicy = this.isContentPolicyError(code, rawMessage);
    const isQuotaExceeded = /quota|limit|insufficient|credits/i.test(
      `${code} ${rawMessage}`,
    );

    return {
      message: `[${this.providerName}] ${translatedMessage}`,
      code: code || 'API_ERROR',
      category: isContentPolicy
        ? ErrorCategory.CONTENT_POLICY
        : isQuotaExceeded
          ? ErrorCategory.QUOTA_EXCEEDED
          : ErrorCategory.API_ERROR,
      retryable: !isContentPolicy,
      raw: rawData,
    };
  }
}
