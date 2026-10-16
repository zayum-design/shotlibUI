import { BaseErrorParser } from '@/shared/ai/domain/errors/base-error-parser';
import {
  ErrorCategory,
  ParsedModelError,
} from '@/shared/ai/domain/errors/model-error-parser.interface';

/**
 * Suno 错误解析器
 *
 * 错误特征：
 * - HTTP 200 + { code: != 200, msg: '...' }
 * - 轮询中状态 SENSITIVE_WORD_ERROR
 *
 * Suno 官方错误码文档中常见错误码
 */
export class SunoErrorParser extends BaseErrorParser {
  protected readonly providerName = 'Suno';

  /**
   * 错误码精确映射表（Suno 官方错误码）
   * 优先于文本匹配
   */
  private readonly errorCodeMap: Record<string, string> = {
    // ========== 敏感内容 ==========
    SENSITIVE_WORD: '内容包含敏感词，请修改歌词或描述后重试',
    SENSITIVE_WORD_ERROR: '内容包含敏感词，请修改歌词或描述后重试',
    SENSITIVE_CONTENT: '内容包含敏感信息，请修改后重试',
    CONTENT_BLOCKED: '内容被拦截，请修改后重试',

    // ========== 任务执行错误 ==========
    CREATE_TASK_FAILED: '音乐生成任务创建失败，请稍后重试',
    AUDIO_GENERATION_FAILED: '音频生成失败，请稍后重试',
    GENERATE_AUDIO_FAILED: '音频生成失败，请稍后重试',
    CALLBACK_EXCEPTION: '服务回调异常，请稍后重试',
    TASK_CREATION_FAILED: '任务创建失败，请稍后重试',
    TASK_TIMEOUT: '任务执行超时，请稍后重试',

    // ========== 资源/配额 ==========
    CREDITS_EXHAUSTED: '生成额度已用完，请稍后再试',
    OUT_OF_CREDITS: '生成额度已用完，请稍后再试',
    INSUFFICIENT_CREDITS: '生成额度不足，请稍后再试',
    QUOTA_EXCEEDED: '配额已用完，请稍后再试',
    RATE_LIMIT_EXCEEDED: '请求过于频繁，请稍后再试',
    RATE_LIMIT_ERROR: '请求过于频繁，请稍后再试',

    // ========== 参数/输入错误 ==========
    INVALID_PARAMETER: '请求参数无效，请检查后重试',
    INVALID_REQUEST: '请求格式有误，请检查后重试',
    LYRICS_TOO_LONG: '歌词过长，请精简后重试',
    TEXT_TOO_LONG: '输入文本过长，请精简后重试',
    TITLE_TOO_LONG: '标题过长，请精简后重试',

    // ========== 认证/权限 ==========
    AUTHENTICATION_FAILED: '认证失败，请稍后重试',
    UNAUTHORIZED: '未授权访问，请检查权限配置',
    API_KEY_INVALID: '认证失败，请稍后重试',

    // ========== 服务状态 ==========
    SERVICE_UNAVAILABLE: '服务暂时不可用，请稍后重试',
    INTERNAL_ERROR: '服务内部错误，请稍后重试',
    SERVER_ERROR: '服务器错误，请稍后重试',
    TIMEOUT: '请求超时，请稍后重试',

    // ========== 通用 ==========
    BAD_REQUEST: '请求格式有误，请检查后重试',
    NOT_FOUND: '请求的资源不存在',
    UNKNOWN_ERROR: '未知错误，请稍后重试',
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

    // 1. Suno 特有错误映射（文本模式兜底）
    const errorMappings: Array<{ pattern: RegExp; replacement: string }> = [
      // 敏感词
      {
        pattern: /敏感词|SENSITIVE_WORD|sensitive/i,
        replacement: '内容包含敏感词，请修改歌词或描述后重试',
      },
      // 生成失败
      {
        pattern: /CREATE_TASK_FAILED|创建任务失败/i,
        replacement: '音乐生成任务创建失败，请稍后重试',
      },
      {
        pattern: /GENERATE_AUDIO_FAILED|音频生成失败/i,
        replacement: '音频生成失败，请稍后重试',
      },
      {
        pattern: /CALLBACK_EXCEPTION|回调异常/i,
        replacement: '服务回调异常，请稍后重试',
      },
      // 额度不足
      {
        pattern:
          /credits? exhausted|out of credits|额度耗尽|积分不足|quota|insufficient/i,
        replacement: '生成额度已用完，请稍后再试',
      },
      // 歌词过长
      {
        pattern: /lyrics too long|歌词过长|text too long/i,
        replacement: '歌词过长，请精简后重试',
      },
      // 请求频率超限
      {
        pattern: /rate limit|throttle|too many requests|请求过于频繁/i,
        replacement: '请求过于频繁，请稍后再试',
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

    // Suno 特有的 code/msg 格式
    if (rawData.code !== undefined && rawData.code !== 200) {
      const code = String(rawData.code);
      const rawMsg = rawData.msg || 'API 错误';
      const translatedMsg = this.translateMessage(rawMsg, code);
      const isSensitive =
        rawData.msg?.includes('敏感词') ||
        rawData.msg?.includes('SENSITIVE') ||
        this.isSensitiveCode(code);
      return {
        message: `[${this.providerName}] ${translatedMsg}`,
        code,
        category: isSensitive
          ? ErrorCategory.CONTENT_POLICY
          : ErrorCategory.API_ERROR,
        retryable: !isSensitive,
        raw: rawData,
      };
    }

    // 轮询结果中的敏感词错误
    if (rawData.status === 'SENSITIVE_WORD_ERROR') {
      return {
        message: `[${this.providerName}] 内容包含敏感词，请修改歌词或描述后重试`,
        code: 'SENSITIVE_WORD_ERROR',
        category: ErrorCategory.CONTENT_POLICY,
        retryable: false,
        raw: rawData,
      };
    }

    // 轮询结果中的失败状态
    const failedStatuses = [
      'CREATE_TASK_FAILED',
      'GENERATE_AUDIO_FAILED',
      'CALLBACK_EXCEPTION',
    ];
    if (failedStatuses.includes(rawData.status)) {
      const translatedStatus = this.translateMessage(
        rawData.status,
        rawData.status,
      );
      return {
        message: `[${this.providerName}] 任务失败: ${translatedStatus}`,
        code: rawData.status,
        category: ErrorCategory.API_ERROR,
        retryable: true,
        raw: rawData,
      };
    }

    return null;
  }

  /**
   * 检查是否为敏感内容相关的错误码
   */
  private isSensitiveCode(code: string): boolean {
    const sensitiveCodes = [
      'SENSITIVE_WORD',
      'SENSITIVE_WORD_ERROR',
      'SENSITIVE_CONTENT',
      'CONTENT_BLOCKED',
    ];
    return sensitiveCodes.includes(code.toUpperCase());
  }

  /**
   * 覆盖 HTTP 错误解析，同样应用友好转换
   */
  parseHttpError(response: Response, bodyText?: string): ParsedModelError {
    const parsed = super.parseHttpError(response, bodyText);
    const parsedBody = this.tryParseJson(bodyText);
    const errorCode = parsedBody?.code?.toString();
    const prefix = `[${this.providerName}] `;
    const rawMsg = parsed.message.startsWith(prefix)
      ? parsed.message.slice(prefix.length)
      : parsed.message;
    parsed.message = prefix + this.translateMessage(rawMsg, errorCode);
    return parsed;
  }
}
