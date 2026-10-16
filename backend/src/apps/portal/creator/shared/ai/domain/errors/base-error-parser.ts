import {
  ErrorCategory,
  IModelErrorParser,
  ParsedModelError,
} from './model-error-parser.interface';
import {
  ModelException,
  ModelContentFilteredException,
  ModelQuotaExceededException,
  ModelTimeoutException,
} from '../exceptions/model.exception';

/**
 * 错误解析器基类
 * 提供通用逻辑，各模型解析器继承后覆盖特定方法
 */
export abstract class BaseErrorParser implements IModelErrorParser {
  /** 模型标识，用于错误消息前缀 */
  protected abstract readonly providerName: string;

  /**
   * 解析 HTTP 非 2xx 错误
   * 通用实现：尝试从 body 中解析 JSON 错误
   */
  parseHttpError(response: Response, bodyText?: string): ParsedModelError {
    const status = response.status;
    const parsed = this.tryParseJson(bodyText);

    const code = parsed?.error?.code || parsed?.code || `HTTP_${status}`;
    const message =
      parsed?.error?.message ||
      parsed?.message ||
      parsed?.error?.error ||
      parsed?.error ||
      bodyText ||
      `HTTP ${status}`;

    return {
      message: `[${this.providerName}] ${message}`,
      code,
      category: ErrorCategory.HTTP_ERROR,
      retryable: status >= 500 || status === 429,
      raw: { status, body: parsed || bodyText },
    };
  }

  /**
   * 解析业务错误 — 子类必须覆盖
   */
  abstract parseBusinessError(rawData: any): ParsedModelError | null;

  /**
   * 转换为 ModelException
   * 根据错误分类自动映射到对应的异常子类
   */
  toException(parsed: ParsedModelError): ModelException {
    switch (parsed.category) {
      case ErrorCategory.CONTENT_POLICY:
        return new ModelContentFilteredException(
          this.providerName,
          parsed.message,
        );
      case ErrorCategory.QUOTA_EXCEEDED:
        return new ModelQuotaExceededException(this.providerName);
      case ErrorCategory.TIMEOUT:
        return new ModelTimeoutException(this.providerName, 0);
      default:
        return new ModelException(
          parsed.message,
          parsed.code,
          500,
          parsed.retryable,
          parsed.raw,
        );
    }
  }

  /**
   * 尝试解析嵌套的 error 消息
   * 处理如 Nano Banana 返回的上游错误嵌套：error.message 中包含 JSON 字符串
   */
  protected extractNestedErrorMessage(raw: any): string | null {
    if (!raw) return null;

    // 直接字符串
    if (typeof raw === 'string') {
      const nested = this.tryParseJson(raw);
      if (nested?.error) {
        return (
          nested.error.message ||
          nested.error.error ||
          nested.error.reason ||
          raw
        );
      }
      if (nested?.message) return nested.message;
      return raw;
    }

    // 对象
    if (typeof raw === 'object') {
      const msg =
        raw.message ||
        raw.error?.message ||
        raw.error?.error ||
        raw.error?.reason ||
        raw.msg ||
        raw.error;
      if (msg) return typeof msg === 'string' ? msg : JSON.stringify(msg);
    }

    return null;
  }

  /**
   * 安全解析 JSON
   */
  protected tryParseJson(text?: string): any {
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  /**
   * 检测内容策略违规关键词
   */
  protected isContentPolicyError(code?: string, message?: string): boolean {
    const keywords = [
      'content_policy_violation',
      'content_policy',
      'safety',
      'moderation',
      'sensitive',
      'harmful',
      'violates',
      'blocked',
    ];
    const text = `${code || ''} ${message || ''}`.toLowerCase();
    return keywords.some((k) => text.includes(k));
  }
}
