/**
 * ComfyUI 错误解析器
 *
 * 移植自 shotlib 开源实现(src/ai/providers/comfyui/comfyui-error.parser.ts),
 * 适配后端 IModelErrorParser 接口。
 *
 * - HTTP 错误:ComfyUI 返回 {error: {type, message}} 结构
 * - 业务错误:提交响应里的 node_errors(适配器已前置抛错,这里兜底)
 * - 执行错误(节点运行期,如 CUDA OOM / 模型缺失)在 history 里,由适配器用
 *   extractHistoryError 提取后经 parseBusinessError 同类映射
 */
import {
  ErrorCategory,
  ParsedModelError,
} from '@/shared/ai/domain/errors/model-error-parser.interface';
import { IModelErrorParser } from '@/shared/ai/domain/errors/model-error-parser.interface';
import { ModelException } from '@/shared/ai/domain/exceptions/model.exception';

export class ComfyUIErrorParser implements IModelErrorParser {
  parseHttpError(response: Response, bodyText?: string): ParsedModelError {
    let message = `HTTP ${response.status}`;
    let type = '';
    try {
      const data = JSON.parse(bodyText || '{}');
      if (data?.error) {
        type = typeof data.error.type === 'string' ? data.error.type : '';
        message =
          typeof data.error.message === 'string'
            ? data.error.message
            : JSON.stringify(data.error);
      }
    } catch {
      if (bodyText) message = bodyText.slice(0, 300);
    }
    return {
      message: `[ComfyUI] ${message}`,
      code: type || `HTTP_${response.status}`,
      category: ErrorCategory.API_ERROR,
      retryable: response.status >= 500 || response.status === 429,
      raw: bodyText,
    };
  }

  parseBusinessError(rawData: unknown): ParsedModelError | null {
    if (!rawData || typeof rawData !== 'object') return null;
    const data = rawData as Record<string, unknown>;
    if (!data.error) return null;

    const err = data.error as Record<string, unknown>;
    const message = typeof err.message === 'string' ? err.message : JSON.stringify(err);
    const type = typeof err.type === 'string' ? err.type : '';

    const lower = `${type} ${message}`.toLowerCase();
    let retryable = true;
    if (
      lower.includes('out of memory') ||
      lower.includes('缺失') ||
      lower.includes('not found') ||
      lower.includes('does not exist')
    ) {
      retryable = false; // 资源类错误重试无意义,需降参或补模型
    }

    return {
      message: `[ComfyUI] ${message}`,
      code: type || 'COMFYUI_ERROR',
      category: ErrorCategory.API_ERROR,
      retryable,
      raw: data.error,
    };
  }

  toException(parsed: ParsedModelError): ModelException {
    const statusCode =
      parsed.category === ErrorCategory.TIMEOUT
        ? 504
        : parsed.retryable
          ? 502
          : 400;
    return new ModelException(
      parsed.message,
      parsed.code,
      statusCode,
      parsed.retryable,
      parsed.raw,
    );
  }
}
