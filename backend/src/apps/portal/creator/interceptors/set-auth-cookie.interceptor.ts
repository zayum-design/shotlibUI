import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { Response } from 'express';
import { ConfigService } from '@nestjs/config';

/**
 * 自动在登录/注册响应中设置 auth cookie
 * 使 web-app 和 creator-app 可以通过 Cookie 共享登录态
 */
@Injectable()
export class SetAuthCookieInterceptor implements NestInterceptor {
  constructor(private configService: ConfigService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const response = context.switchToHttp().getResponse<Response>();

    return next.handle().pipe(
      map((data) => {
        const request = context.switchToHttp().getRequest();
        const path = request.path || request.url || '';

        // 只处理登录和注册接口
        const isAuthEndpoint =
          path.includes('/api/auth/login') ||
          path.includes('/api/auth/register');

        if (
          isAuthEndpoint &&
          data?.code === 200 &&
          data?.data?.token?.access_token
        ) {
          const token = data.data.token.access_token;
          const isDevelopment = process.env.NODE_ENV === 'development';
          const domain =
            this.configService.get<string>('COOKIE_DOMAIN') || undefined;

          // 设置 Cookie，名称统一为 member_token，与 auth.controller 保持一致
          response.cookie('member_token', token, {
            domain,
            httpOnly: false,
            secure: !isDevelopment,
            sameSite: 'lax',
            maxAge: 7 * 24 * 60 * 60 * 1000,
            path: '/',
          });
        }

        return data;
      }),
    );
  }
}
