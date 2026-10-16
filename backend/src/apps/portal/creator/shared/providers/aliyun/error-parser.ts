import { BaseErrorParser } from '@/shared/ai/domain/errors/base-error-parser';
import {
  ErrorCategory,
  ParsedModelError,
} from '@/shared/ai/domain/errors/model-error-parser.interface';

/**
 * Aliyun（阿里云）错误解析器
 *
 * 错误特征：
 * - HTTP 非 200 + { code, message, request_id }
 * - 异步任务失败 output.task_status: FAILED + output.code/output.message
 *
 * 错误码参考：https://help.aliyun.com/zh/model-studio/error-code
 */
export class AliyunErrorParser extends BaseErrorParser {
  protected readonly providerName = 'Aliyun';

  /**
   * 错误码精确映射表（阿里云官方错误码）
   * 优先于文本匹配
   */
  private readonly errorCodeMap: Record<string, string> = {
    // ========== 认证/权限 ==========
    /** API 密钥无效 */
    InvalidApiKey: '认证失败，请稍后重试',
    /** API 密钥已过期 */
    ExpiredApiKey: '认证过期，请稍后重试',
    /** 签名无效 */
    InvalidSignature: '请求签名无效，请稍后重试',
    /** 权限不足 */
    AccessDenied: '权限不足，请稍后重试',
    /** 未授权访问 */
    Unauthorized: '未授权访问，请检查权限配置',

    // ========== 参数/输入错误 ==========
    /** 参数无效 */
    InvalidParameter: '请求参数有误，请检查画面比例、时长、分辨率等参数后重试',
    /** 缺少必要参数 */
    MissingRequiredParameter: '缺少必要参数，请检查后重试',
    /** 参数值无效 */
    InvalidParameterValue: '参数值无效，请检查后重试',
    /** 不支持的参数 */
    UnsupportedParameter: '不支持该参数，请检查后重试',
    /** 参数格式错误 */
    InvalidFormat: '参数格式错误，请检查后重试',

    // ========== 资源/配额 ==========
    /** 账户余额不足 */
    InsufficientBalance: '账户余额不足，请充值后再试',
    /** 额度不足 */
    QuotaExceeded: '配额已用完，请稍后再试',
    /** 请求频率超限 */
    Throttling: '请求过于频繁，请稍后再试',
    /** 请求频率超限 */
    RateLimitExceeded: '请求过于频繁，请稍后再试',

    // ========== 内容安全 ==========
    /** 输入文本包含敏感信息 */
    InputTextSensitiveContentDetected: '输入文本包含敏感信息，请修改后重试',
    /** 输入图片包含敏感信息 */
    InputImageSensitiveContentDetected:
      '输入图片包含敏感信息，请更换图片后重试',
    /** 内容安全检测未通过 */
    ContentModerationFailed: '内容安全检测未通过，请修改后重试',
    /** 敏感内容检测 */
    SensitiveContentDetected: '内容包含敏感信息，请修改后重试',

    // ========== 资源状态 ==========
    /** 任务不存在 */
    TaskNotFound: '任务不存在或已过期',
    /** 资源不存在 */
    ResourceNotFound: '请求的资源不存在',
    /** 资源已过期 */
    ResourceGone: '请求的资源已过期或不可用',

    // ========== 服务状态 ==========
    /** 服务内部错误 */
    InternalError: '服务内部错误，请稍后重试',
    /** 服务不可用 */
    ServiceUnavailable: '服务暂时不可用，请稍后重试',
    /** 请求超时 */
    RequestTimeOut: '请求超时，请稍后重试',
    /** 后端服务错误 */
    BackendError: '服务响应异常，请稍后重试',

    // ========== 任务执行错误 ==========
    /** 任务执行失败 */
    TaskExecutionFailed: '视频生成任务执行失败，请稍后重试',
    /** 任务已取消 */
    TaskCancelled: '任务已取消',
    /** 任务超时 */
    TaskTimeout: '任务执行超时，请稍后重试',

    // ========== 通用 HTTP 状态码 ==========
    /** 400 Bad Request */
    BadRequest: '请求格式有误，请检查参数后重试',
    /** 403 Forbidden */
    Forbidden: '禁止访问，请检查权限配置',
    /** 404 Not Found */
    NotFound: '请求的资源不存在',
    /** 429 Too Many Requests */
    TooManyRequests: '请求过于频繁，请稍后再试',
  };

  /**
   * 将技术错误信息转换为友好中文提示
   */
  private translateMessage(rawMessage: string, errorCode?: string): string {
    if (!rawMessage) return rawMessage;
    let msg = rawMessage;

    // 0. 优先按 errorCode 精确映射
    if (errorCode && this.errorCodeMap[errorCode]) {
      return this.errorCodeMap[errorCode];
    }

    // 0.5 隐藏模型名/版本号（避免向用户暴露接口版本/名称，与 VolcEngine 解析器对齐）
    //    覆盖阿里云通义万相系列（wanx2.1-i2v-plus 等）及 "model xxx" 描述
    msg = msg.replace(/\bwanx[\w.-]*\b/gi, '当前模型');
    msg = msg.replace(/\bmodel\s+[\w.-]+/gi, '当前模型');

    // 1. 文本模式匹配兜底
    const errorMappings: Array<{ pattern: RegExp; replacement: string }> = [
      // 任务执行失败
      {
        pattern: /任务执行失败|task execution failed|TASK_FAILED/i,
        replacement: '视频生成任务执行失败，请稍后重试',
      },
      // 参数错误
      {
        pattern: /InvalidParameter|参数错误|parameter.*invalid/i,
        replacement: '请求参数有误，请检查画面比例、时长、分辨率等参数后重试',
      },
      // 余额不足 / 额度不足
      {
        pattern:
          /InsufficientBalance|余额不足|额度不足|quota|insufficient|credit/i,
        replacement: '账户额度不足，请稍后再试',
      },
      // 请求频率超限
      {
        pattern:
          /RateLimitExceeded|rate limit|throttle|too many requests|请求过于频繁/i,
        replacement: '请求过于频繁，请稍后再试',
      },
      // 内容安全
      {
        pattern:
          /content policy|safety|moderation|sensitive|harmful|violates|blocked|内容安全|敏感|违规/i,
        replacement: '内容可能包含敏感信息，请修改提示词后重试',
      },
      // 超时
      {
        pattern: /timeout|timed out|超时/i,
        replacement: '请求超时，请稍后重试',
      },
      // 服务不可用
      {
        pattern: /service unavailable|internal error|server error|服务不可用/i,
        replacement: '服务暂时不可用，请稍后重试',
      },
      // 认证失败
      {
        pattern:
          /unauthorized|authentication|api key|access key|密钥|认证失败/i,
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

  parseBusinessError(rawData: any): ParsedModelError | null {
    if (!rawData) return null;

    // 检查异步任务状态中的错误
    const taskStatus = rawData.output?.task_status || rawData.task_status;
    if (taskStatus === 'FAILED' || taskStatus === 'ERROR') {
      const code =
        rawData.code ||
        rawData.output?.code ||
        rawData.error_code ||
        'TASK_FAILED';
      const rawMessage =
        rawData.message || rawData.output?.message || '任务执行失败';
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
        retryable: !isContentPolicy,
        raw: rawData,
      };
    }

    // 直接返回的错误（HTTP 400/500 等）
    if (rawData.code && rawData.message) {
      const code = rawData.code;
      const translatedMessage = this.translateMessage(rawData.message, code);
      const isContentPolicy = this.isContentPolicyError(code, rawData.message);
      const isQuotaExceeded = /quota|limit|insufficient/i.test(
        `${code} ${rawData.message}`,
      );

      return {
        message: `[${this.providerName}] ${translatedMessage}`,
        code,
        category: isContentPolicy
          ? ErrorCategory.CONTENT_POLICY
          : isQuotaExceeded
            ? ErrorCategory.QUOTA_EXCEEDED
            : ErrorCategory.API_ERROR,
        retryable: !isContentPolicy,
        raw: rawData,
      };
    }

    return null;
  }

  /**
   * 覆盖 HTTP 错误解析，同样应用友好转换
   */
  parseHttpError(response: Response, bodyText?: string): ParsedModelError {
    const parsed = super.parseHttpError(response, bodyText);
    const parsedBody = this.tryParseJson(bodyText);
    const errorCode =
      parsedBody?.code || parsedBody?.error?.code || parsed.code;
    const prefix = `[${this.providerName}] `;
    const rawMsg = parsed.message.startsWith(prefix)
      ? parsed.message.slice(prefix.length)
      : parsed.message;
    parsed.message = prefix + this.translateMessage(rawMsg, errorCode);
    return parsed;
  }
}
