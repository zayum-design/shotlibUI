import { BaseErrorParser } from '@/shared/ai/domain/errors/base-error-parser';
import {
  ErrorCategory,
  ParsedModelError,
} from '@/shared/ai/domain/errors/model-error-parser.interface';

/**
 * Sand AI 错误解析器
 *
 * 错误特征（Ark 兼容协议，platform.sand.ai/docs/errors/）：
 * - HTTP 非 2xx + { error: { code, type, param, message } }
 * - 常见 code：InvalidParameter / MissingParameter /
 *   InvalidEndpointOrModel.NotFound / InputSensitiveContentDetected /
 *   InsufficientBalance / AuthenticationError / AccessDenied /
 *   ResourceNotFound / AssetNotFound / RateLimitExceeded /
 *   InternalServiceError / ServiceUnavailable / generation_not_found
 * - v1 assets 上传错误为 HTTP 400 + 字符串 code（"00003"/"00200"/"00202"/"00204"）
 */
export class SandErrorParser extends BaseErrorParser {
  protected readonly providerName = 'Sand';

  /** Ark 兼容错误码精确映射（优先于文本匹配） */
  private readonly errorCodeMap: Record<
    string,
    { message: string; category?: ErrorCategory; retryable: boolean }
  > = {
    // 参数错误
    InvalidParameter: {
      message: '请求参数有误，请检查后重试',
      retryable: false,
    },
    MissingParameter: {
      message: '缺少必需参数，请检查后重试',
      retryable: false,
    },
    'InvalidEndpointOrModel.NotFound': {
      message: '模型不存在或未对当前账号开放',
      retryable: false,
    },

    // 内容安全
    InputSensitiveContentDetected: {
      message: '输入内容包含敏感信息，请修改提示词或更换素材后重试',
      category: ErrorCategory.CONTENT_POLICY,
      retryable: false,
    },

    // 配额/计费
    InsufficientBalance: {
      message: '账户额度不足，请充值后重试',
      category: ErrorCategory.QUOTA_EXCEEDED,
      retryable: false,
    },

    // 认证/权限
    AuthenticationError: {
      message: '认证失败，请检查 API Key',
      category: ErrorCategory.AUTH,
      retryable: false,
    },
    AccessDenied: {
      message: '无权访问该资源，请检查账号权限',
      category: ErrorCategory.AUTH,
      retryable: false,
    },

    // 资源不存在
    ResourceNotFound: {
      message: '请求的资源不存在',
      retryable: false,
    },
    AssetNotFound: {
      message: '引用的素材不存在（可能已被删除），请重新上传',
      retryable: false,
    },
    generation_not_found: {
      message: '生成任务不存在（可能已过期或属于其他账号）',
      retryable: false,
    },

    // 频率/服务状态
    RateLimitExceeded: {
      message: '请求过于频繁，请稍后再试',
      retryable: true,
    },
    InternalServiceError: {
      message: '服务内部错误，请稍后重试',
      retryable: true,
    },
    ServiceUnavailable: {
      message: '服务暂时不可用，请稍后重试',
      retryable: true,
    },

    // v1 assets 上传错误（字符串 code，前导零必须保留）
    '00003': {
      message: '素材上传请求不完整（缺少文件或文件名扩展名）',
      retryable: false,
    },
    '00200': {
      message: '素材文件格式不支持',
      retryable: false,
    },
    '00202': {
      message: '素材文件内容、尺寸或时长不合法',
      retryable: false,
    },
    '00204': {
      message: '素材文件超过大小上限',
      retryable: false,
    },
  };

  /** 将技术错误信息转换为友好中文提示 */
  private translateMessage(rawMessage: string, errorCode?: string): string {
    if (!rawMessage) return rawMessage;

    // 优先按错误码精确映射
    if (errorCode && this.errorCodeMap[errorCode]) {
      return this.errorCodeMap[errorCode].message;
    }

    let msg = rawMessage;

    // 隐藏模型名
    msg = msg.replace(/\bmagi-[\w.-]+\b/gi, '当前模型');

    // 文本模式兜底
    const errorMappings: Array<{ pattern: RegExp; replacement: string }> = [
      {
        pattern: /sensitive|moderation|content policy|违规|敏感/i,
        replacement: '内容可能包含敏感信息，请修改后重试',
      },
      {
        pattern: /rate limit|too many requests|请求过于频繁/i,
        replacement: '请求过于频繁，请稍后再试',
      },
      {
        pattern: /insufficient|balance|额度不足|余额不足/i,
        replacement: '账户额度不足，请充值后重试',
      },
      {
        pattern: /unauthorized|authentication|api key|认证失败/i,
        replacement: '认证失败，请检查 API Key',
      },
      {
        pattern: /timeout|timed out|超时/i,
        replacement: '请求超时，请稍后重试',
      },
      {
        pattern: /service unavailable|internal error|server error|服务不可用/i,
        replacement: '服务暂时不可用，请稍后重试',
      },
    ];
    for (const { pattern, replacement } of errorMappings) {
      if (pattern.test(msg)) {
        return msg.replace(pattern, replacement);
      }
    }

    return msg;
  }

  /** 按错误码归类（错误码映射表驱动，文本匹配兜底） */
  private classify(
    code: string | undefined,
    rawMessage: string,
  ): { category: ErrorCategory; retryable: boolean } {
    if (code && this.errorCodeMap[code]) {
      const entry = this.errorCodeMap[code];
      return {
        category: entry.category ?? ErrorCategory.API_ERROR,
        retryable: entry.retryable,
      };
    }
    const isContentPolicy = this.isContentPolicyError(code, rawMessage);
    const isQuota = /quota|insufficient|balance/i.test(`${code} ${rawMessage}`);
    if (isContentPolicy) {
      return { category: ErrorCategory.CONTENT_POLICY, retryable: false };
    }
    if (isQuota) {
      return { category: ErrorCategory.QUOTA_EXCEEDED, retryable: false };
    }
    return { category: ErrorCategory.API_ERROR, retryable: true };
  }

  parseBusinessError(rawData: any): ParsedModelError | null {
    if (!rawData) return null;

    // v1 assets 上传错误格式：顶层 { code: "00200", message }（无 error 包装）
    if (rawData.code && !rawData.error) {
      const code = String(rawData.code);
      const rawMessage = rawData.message || '未知错误';
      const { category, retryable } = this.classify(code, rawMessage);
      return {
        message: `[${this.providerName}] ${this.translateMessage(rawMessage, code)}`,
        code,
        category,
        retryable,
        raw: rawData,
      };
    }

    // Ark 兼容格式：{ error: { code, type, param, message } }
    const errorObj = rawData.error;
    if (!errorObj) return null;

    const code = String(errorObj.code || 'API_ERROR');
    const rawMessage = errorObj.message || JSON.stringify(errorObj);
    const { category, retryable } = this.classify(code, rawMessage);

    return {
      message: `[${this.providerName}] ${this.translateMessage(rawMessage, code)}`,
      code,
      category,
      retryable,
      raw: rawData,
    };
  }

  /** 覆盖 HTTP 错误解析：同样应用错误码映射与友好转换 */
  parseHttpError(response: Response, bodyText?: string): ParsedModelError {
    const parsed = super.parseHttpError(response, bodyText);
    const parsedBody = this.tryParseJson(bodyText);
    const errorCode = parsedBody?.error?.code || parsedBody?.code || parsed.code;
    const prefix = `[${this.providerName}] `;
    const rawMsg = parsed.message.startsWith(prefix)
      ? parsed.message.slice(prefix.length)
      : parsed.message;
    const { category, retryable } = this.classify(
      String(errorCode ?? ''),
      rawMsg,
    );
    parsed.message = prefix + this.translateMessage(rawMsg, errorCode);
    parsed.code = String(errorCode ?? parsed.code);
    parsed.category = category;
    parsed.retryable = retryable;
    return parsed;
  }
}
