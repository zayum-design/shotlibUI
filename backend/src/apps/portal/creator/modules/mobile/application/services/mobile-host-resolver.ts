import { Injectable } from '@nestjs/common';

/**
 * 扫码二维码主机地址解析接缝：
 * PC 端工作流页渲染二维码时，前端先调用 qr-host 端点询问「手机应访问的地址」。
 * - 默认 Noop 返回 null，前端回退使用 location.origin（生产域名部署场景）；
 * - 开源版本地运行（前端以 localhost 打开）时注入真实实现，返回本机局域网 IPv4，
 *   前端据此把二维码地址换成 http://局域网IP:端口，手机才能访问到开发服务器。
 */
export interface MobileHostResolver {
  resolve(): Promise<string | null>;
}

/** 接缝注入令牌 */
export const MOBILE_HOST_RESOLVER = 'MOBILE_HOST_RESOLVER';

@Injectable()
export class NoopMobileHostResolver implements MobileHostResolver {
  async resolve(): Promise<string | null> {
    return null;
  }
}
