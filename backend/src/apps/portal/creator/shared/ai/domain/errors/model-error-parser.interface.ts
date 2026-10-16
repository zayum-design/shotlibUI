import { ModelException } from '../exceptions/model.exception';

/**
 * 错误分类枚举
 */
export enum ErrorCategory {
  HTTP_ERROR = 'http_error',
  API_ERROR = 'api_error',
  CONTENT_POLICY = 'content_policy',
  QUOTA_EXCEEDED = 'quota_exceeded',
  TIMEOUT = 'timeout',
  NETWORK = 'network',
  AUTH = 'auth',
  UNKNOWN = 'unknown',
}

/**
 * 解析后的模型错误
 */
export interface ParsedModelError {
  /** 用户友好的错误消息 */
  message: string;
  /** 错误代码 */
  code: string;
  /** 错误分类 */
  category: ErrorCategory;
  /** 是否可重试 */
  retryable: boolean;
  /** 原始错误数据 */
  raw: any;
}

/**
 * 模型错误解析器接口
 * 每个模型厂商实现自己的错误解析逻辑
 */
export interface IModelErrorParser {
  /**
   * 解析 HTTP 非 2xx 错误
   * @param response HTTP 响应对象
   * @param bodyText 响应体文本（已读取）
   */
  parseHttpError(response: Response, bodyText?: string): ParsedModelError;

  /**
   * 解析 HTTP 200 但 body 中包含业务错误
   * @param rawData 解析后的响应体
   * @returns 如果有业务错误返回 ParsedModelError，否则返回 null
   */
  parseBusinessError(rawData: any): ParsedModelError | null;

  /**
   * 将 ParsedModelError 转换为 ModelException
   */
  toException(parsed: ParsedModelError): ModelException;
}
