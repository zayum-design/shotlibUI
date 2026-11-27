import { BaseErrorParser } from '@/shared/ai/domain/errors/base-error-parser';
import {
  ErrorCategory,
  ParsedModelError,
} from '@/shared/ai/domain/errors/model-error-parser.interface';

/**
 * 自建文本模型错误解析器（OpenAI 兼容格式）
 *
 * 错误特征：
 * - HTTP 非 200 + { error: { message, type, code } }
 * - HTTP 200 但 body 含 { error: { ... } }（部分推理服务把错误塞进 200 响应体）
 *
 * 自建服务的特殊错误语义：
 * - authentication_error → SELFHOSTED_API_KEY 未配或被改（不是云端余额问题）
 * - not_found_error      → 模型 id 与服务端已加载模型不匹配（服务未启动也可能表现为连不上）
 * - 连接拒绝(ECONNREFUSED)→ 自建服务没启动/端口不通，属可重试
 */
export class SelfHostedErrorParser extends BaseErrorParser {
  protected readonly providerName = '自建文本模型';

  /** 错误码精确映射表（OpenAI 兼容错误码，优先于文本匹配） */
  private readonly errorCodeMap: Record<string, string> = {
    invalid_request_error: '请求参数有误，请检查后重试',
    authentication_error:
      '自建服务鉴权失败，请检查 SELFHOSTED_API_KEY 是否与服务端一致',
    permission_error: '自建服务拒绝该请求，请检查 API Token 权限',
    not_found_error: '自建服务未找到该模型，请确认服务端已加载该模型且服务已启动',
    rate_limit_error: '自建服务请求过于频繁，请稍后再试',
    context_length_exceeded: '输入内容过长，请精简提示词或缩短文本后重试',
    max_tokens_exceeded: '输出长度超限，请精简后重试',
    server_error: '自建服务内部错误，请稍后重试',
    service_unavailable: '自建服务暂时不可用，请稍后重试',
    overloaded_error: '自建服务正在忙（并发已满或模型加载中），请稍后重试',
    timeout: '自建服务请求超时，请稍后重试',
  };

  /**
   * 技术错误信息 → 友好中文提示
   */
  private translateMessage(rawMessage: string, errorCode?: string): string {
    if (!rawMessage) return rawMessage;
    let msg = rawMessage;

    // 0. 优先按错误码精确映射
    if (errorCode && this.errorCodeMap[errorCode]) {
      return this.errorCodeMap[errorCode];
    }

    // 1. 文本模式匹配兜底
    const errorMappings: Array<{ pattern: RegExp; replacement: string }> = [
      {
        pattern: /context length|token limit|max tokens|上下文长度|超出.*长度/i,
        replacement: '输入内容过长，请精简提示词或缩短文本后重试',
      },
      {
        pattern: /rate limit|too many requests|throttle|请求过于频繁/i,
        replacement: '请求过于频繁，请稍后再试',
      },
      {
        pattern:
          /content policy|safety|moderation|sensitive|harmful|violates|blocked|内容安全|敏感|违规/i,
        replacement: '内容可能包含敏感信息，请修改提示词后重试',
      },
      {
        pattern: /invalid_request|bad request|请求无效/i,
        replacement: '请求参数有误，请检查后重试',
      },
      {
        pattern: /timeout|timed out|超时/i,
        replacement: '请求超时，请稍后重试',
      },
      {
        pattern:
          /not found|no available models|model .* not|未找到该模型/i,
        replacement: '自建服务未找到该模型，请确认服务端已加载该模型且服务已启动',
      },
      {
        pattern: /unauthorized|authentication|api key|access key|密钥|认证失败/i,
        replacement:
          '自建服务鉴权失败，请检查 SELFHOSTED_API_KEY 是否与服务端一致',
      },
      {
        pattern:
          /connection refused|ECONNREFUSED|connect|service unavailable|internal error|server error|overloaded/i,
        replacement: '无法连接自建服务或服务暂时不可用，请确认服务已启动后重试',
      },
    ];

    for (const { pattern, replacement } of errorMappings) {
      if (pattern.test(msg)) {
        return msg.replace(pattern, replacement);
      }
    }

    return msg;
  }

  parseBusinessError(rawData: any): ParsedModelError | null {
    if (!rawData || !rawData.error) return null;

    const errorObj = rawData.error;
    const code = errorObj.code || errorObj.type || 'API_ERROR';
    const rawMessage = errorObj.message || JSON.stringify(errorObj);
    const translatedMessage = this.translateMessage(rawMessage, code);

    const isContentPolicy = this.isContentPolicyError(code, rawMessage);
    const isQuotaExceeded = /quota|limit|insufficient/i.test(
      `${code} ${rawMessage}`,
    );

    return {
      message: `[${this.providerName}] ${translatedMessage}`,
      code,
      category: isContentPolicy
        ? ErrorCategory.CONTENT_POLICY
        : isQuotaExceeded
          ? ErrorCategory.QUOTA_EXCEEDED
          : ErrorCategory.API_ERROR,
      // 鉴权失败/无效请求/内容策略：重试无意义；其余（忙/内部错误/网络）可重试
      retryable:
        !isContentPolicy &&
        code !== 'invalid_request_error' &&
        code !== 'authentication_error' &&
        code !== 'permission_error',
      raw: rawData,
    };
  }

  /**
   * 覆盖 HTTP 错误解析，同样应用友好转换
   */
  parseHttpError(response: Response, bodyText?: string): ParsedModelError {
    const parsed = super.parseHttpError(response, bodyText);
    const parsedBody = this.tryParseJson(bodyText);
    const errorCode =
      parsedBody?.error?.code || parsedBody?.error?.type || parsed.code;
    const prefix = `[${this.providerName}] `;
    const rawMsg = parsed.message.startsWith(prefix)
      ? parsed.message.slice(prefix.length)
      : parsed.message;
    parsed.message = prefix + this.translateMessage(rawMsg, errorCode);

    if (response.status === 401 || response.status === 403) {
      parsed.category = ErrorCategory.AUTH;
      parsed.retryable = false;
    } else if (response.status === 404) {
      parsed.retryable = false;
    }
    return parsed;
  }
}
