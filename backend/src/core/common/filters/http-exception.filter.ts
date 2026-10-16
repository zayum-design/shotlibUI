import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Response } from 'express';
import { isAllowedCorsOrigin } from '../utils/cors-origins.util';

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest();
    const isDevelopment = process.env.NODE_ENV === 'development';

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message = '系统繁忙，请稍后再试';
    let code = 500;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      code = status;
      const exceptionResponse = exception.getResponse();

      if (typeof exceptionResponse === 'string') {
        message = exceptionResponse;
      } else if (typeof exceptionResponse === 'object') {
        const resp = exceptionResponse as any;
        message = resp.message || exception.message;
        code = resp.code || status;
      }
    } else if (
      exception instanceof Error &&
      (exception as any).type === 'entity.too.large'
    ) {
      // body-parser 超限抛的是原生 PayloadTooLargeError（非 HttpException），
      // 此前兜底成 500「系统繁忙」掩盖真实原因（导出/同步大 body 事故）
      status = HttpStatus.PAYLOAD_TOO_LARGE;
      code = 413;
      message = '请求体过大，请减少导出数据量后重试';
    } else if (exception instanceof Error) {
      // 生产环境隐藏详细错误信息，防止内部路径、SQL 等泄露
      message = isDevelopment ? exception.message : '系统繁忙，请稍后再试';
      this.logger.error(exception.message, exception.stack);
    }

    // 打印非 HTTP 异常的堆栈信息（便于调试）
    if (!(exception instanceof HttpException)) {
      this.logger.error('[ExceptionFilter] Unhandled exception:', exception);
    }

    // 异常响应也必须携带 CORS 头，否则浏览器会报 CORS 错误掩盖真实错误码
    // 安全修复：仅白名单内的 Origin 才回写 CORS 头，禁止反射任意 Origin（防跨站读取错误响应）
    const origin = request.headers?.origin;
    if (origin && isAllowedCorsOrigin(origin)) {
      response.header('Access-Control-Allow-Origin', origin);
      response.header('Access-Control-Allow-Credentials', 'true');
    }

    response.status(status).json({
      code,
      message,
      data: null,
    });
  }
}
