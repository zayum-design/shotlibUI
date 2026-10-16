import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  StreamableFile,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

export interface Response<T> {
  code: number;
  message: string;
  data: T;
}

@Injectable()
export class ResponseInterceptor<T> implements NestInterceptor<T, Response<T>> {
  intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Observable<Response<T>> {
    const req = context.switchToHttp().getRequest();
    const res = context.switchToHttp().getResponse();
    const path = req.path || req.url || '';

    // 对 zip 导出端点完全跳过包装，避免拦截器与流式响应冲突
    if (path.includes('export-zip')) {
      console.log(
        `[ResponseInterceptor] export-zip 直接透传，跳过所有包装 logic path=${path}`,
      );
      return next.handle();
    }

    return next.handle().pipe(
      map((data) => {
        // 如果响应头已发送（流式下载等场景），直接返回原始数据
        if (res.headersSent) {
          return data;
        }
        // 如果已设置流式传输相关的响应头，说明是手动处理的响应，跳过包装
        const contentType = res.getHeader('content-type');
        const contentDisposition = res.getHeader('content-disposition');
        if (contentType === 'application/zip' || contentDisposition) {
          return data;
        }
        // 如果是 StreamableFile（NestJS 流式文件），直接返回不包装
        if (data instanceof StreamableFile) {
          return data;
        }
        // 如果已经是有 code 和 message 的响应，直接返回
        if (
          data &&
          typeof data === 'object' &&
          'code' in data &&
          typeof data.code === 'number'
        ) {
          return data;
        }
        return {
          code: 200,
          message: 'success',
          data,
        };
      }),
    );
  }
}
