import { Injectable } from '@nestjs/common';
import type { Response } from 'express';

/** 会话签发结果 */
export interface MobileSessionIssueResult {
  ok: boolean;
  /** 签发的会话有效期（秒），实现侧可选返回 */
  expiresIn?: number;
}

/**
 * 移动端会话签发接缝：
 * 票据兑换成功后由本接缝为手机浏览器签发正式登录态并写入响应（如种跨子域 cookie）。
 * 默认 Noop 实现不做任何事（适用于无登录体系的环境）；
 * 商业版通过 MobileModule.register({ sessionIssuer, imports }) 注入真实实现。
 *
 * @param origin 兑换请求的 Origin 头（页面源），实现侧据此决定 cookie 域：
 *   页面源属于配置的 COOKIE_DOMAIN 时才能带 domain（跨子域 SSO），
 *   否则必须降级为 host-only cookie，否则浏览器直接拒收（局域网 IP 访问开发环境的典型场景）
 */
export interface MobileSessionIssuer {
  issueSession(
    memberId: number,
    res: Response,
    origin?: string,
  ): Promise<MobileSessionIssueResult>;
}

/** 接缝注入令牌 */
export const MOBILE_SESSION_ISSUER = 'MOBILE_SESSION_ISSUER';

@Injectable()
export class NoopMobileSessionIssuer implements MobileSessionIssuer {
  async issueSession(): Promise<MobileSessionIssueResult> {
    return { ok: true };
  }
}
