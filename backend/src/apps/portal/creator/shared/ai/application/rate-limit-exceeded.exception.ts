import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * IPM/RPM 速率限制超出异常
 * 携带 retryAfter 信息，前端可据此自动等待重试
 */
export class RateLimitExceededException extends HttpException {
  constructor(variantId: string, retryAfterMs: number) {
    super(
      {
        success: false,
        message: `模型 ${variantId} 已达到每分钟请求上限，请稍后重试`,
        retryAfter: Math.ceil(retryAfterMs / 1000), // 转为秒
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
