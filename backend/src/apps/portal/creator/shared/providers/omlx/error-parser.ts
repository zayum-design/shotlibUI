import { BaseErrorParser } from '@/shared/ai/domain/errors/base-error-parser';
import {
  ErrorCategory,
  ParsedModelError,
} from '@/shared/ai/domain/errors/model-error-parser.interface';

/**
 * oMLX 本地推理服务错误解析器
 *
 * 错误特征（Anthropic Messages 兼容格式）：
 * - HTTP 非 200 + { error: { message, type, param, code } }
 * - 常见 type: authentication_error / invalid_request_error / not_found_error /
 *             overloaded_error / api_error / rate_limit_error
 *
 * 本地服务的特殊错误语义：
 * - authentication_error → 多为 OMLX_API_KEY 未配或被改（不是云端余额问题）
 * - not_found_error      → 模型 id 与本机已下载模型不匹配（服务未启动也可能是它）
 * - 连接拒绝(ECONNREFUSED)→ oMLX 服务没启动，属可重试
 */
export class OmlxErrorParser extends BaseErrorParser {
  protected readonly providerName = 'oMLX';

  /** 错误码精确映射表（Anthropic 兼容协议 type/code） */
  private readonly errorCodeMap: Record<string, string> = {
    authentication_error: '本地 oMLX 鉴权失败，请检查 OMLX_API_KEY 是否与 oMLX 管理面板一致',
    permission_error: '本地 oMLX 拒绝该请求，请检查 API Key 权限',
    invalid_request_error: '请求参数有误，请检查后重试',
    not_found_error: '本机 oMLX 未找到该模型，请确认模型已下载且服务已启动',
    overloaded_error: '本地 oMLX 正在忙（并发已满或模型加载中），请稍后重试',
    rate_limit_error: '本地 oMLX 请求过于频繁，请稍后重试',
    api_error: '本地 oMLX 内部错误，请稍后重试',
    timeout: '本地 oMLX 请求超时，请稍后重试',
    context_length_exceeded: '输入内容过长，请精简提示词后重试',
    max_tokens_exceeded: '输出长度超限，请精简后重试',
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

    // 1. 隐藏本机模型名（避免把本地模型 id 暴露成噪音）
    msg = msg.replace(/\bQwen[\w.-]*/gi, '当前模型');

    // 2. 文本模式匹配兜底
    const errorMappings: Array<{ pattern: RegExp; replacement: string }> = [
      {
        pattern: /API key required|unauthorized|authentication|api key/i,
        replacement:
          '本地 oMLX 鉴权失败，请检查 OMLX_API_KEY 是否与 oMLX 管理面板一致',
      },
      {
        pattern: /not found|no available models|model .* not/i,
        replacement: '本机 oMLX 未找到该模型，请确认模型已下载且服务已启动',
      },
      {
        pattern: /context length|token limit|max tokens|上下文长度/i,
        replacement: '输入内容过长，请精简提示词或缩短文本后重试',
      },
      {
        pattern: /overloaded|too many requests|busy|concurrent/i,
        replacement: '本地 oMLX 正在忙（并发已满或模型加载中），请稍后重试',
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
        pattern: /connection refused|ECONNREFUSED|connect/i,
        replacement: '无法连接本地 oMLX 服务，请确认 oMLX 已启动并监听 8000 端口',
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

    const isAuth = /authentication|permission/i.test(code);
    const isNotFound = /not_found/i.test(code);

    return {
      message: `[${this.providerName}] ${translatedMessage}`,
      code,
      category: isAuth
        ? ErrorCategory.AUTH
        : isNotFound
          ? ErrorCategory.API_ERROR
          : ErrorCategory.API_ERROR,
      // 鉴权失败/模型不存在：重试无意义；其余（忙/内部错误）可重试
      retryable: !isAuth && !isNotFound,
      raw: rawData,
    };
  }

  /**
   * 覆盖 HTTP 错误解析：oMLX 的 type 字段承载错误语义，需带上友好转换
   */
  parseHttpError(response: Response, bodyText?: string): ParsedModelError {
    const parsed = super.parseHttpError(response, bodyText);
    const parsedBody = this.tryParseJson(bodyText);
    const errorCode =
      parsedBody?.error?.type || parsedBody?.error?.code || parsed.code;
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
