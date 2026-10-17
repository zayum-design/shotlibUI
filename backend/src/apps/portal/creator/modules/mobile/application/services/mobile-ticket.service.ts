import { Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'crypto';
import {
  MobileTicketIssueResultDto,
  MobileTicketRedeemResultDto,
} from '../dto/mobile-ticket.dto';
import { MobileTicketStore } from './mobile-ticket-store';
import { MOBILE_SESSION_ISSUER } from './mobile-session-issuer';
import type { MobileSessionIssuer } from './mobile-session-issuer';
import { Inject } from '@nestjs/common';
import type { Response } from 'express';

/** 票据有效期：5 分钟（与消费存储 TTL 一致） */
const TICKET_TTL_SECONDS = 300;
const TICKET_SCOPE = 'mobile-view';

/** 票据 JWT 载荷 */
interface MobileTicketPayload {
  sub: number;
  projectId: string;
  scope: string;
  jti: string;
  iat: number;
  exp: number;
}

@Injectable()
export class MobileTicketService {
  private readonly logger = new Logger(MobileTicketService.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly ticketStore: MobileTicketStore,
    @Inject(MOBILE_SESSION_ISSUER)
    private readonly sessionIssuer: MobileSessionIssuer,
  ) {}

  /** 签发免登票据（PC 端已登录状态下调用） */
  async issue(
    memberId: number,
    projectId: string,
  ): Promise<MobileTicketIssueResultDto> {
    const jti = randomUUID();
    const ticket = await this.jwtService.signAsync(
      {
        sub: memberId,
        projectId,
        scope: TICKET_SCOPE,
        jti,
      },
      { expiresIn: TICKET_TTL_SECONDS },
    );
    return { ticket, expiresAt: Date.now() + TICKET_TTL_SECONDS * 1000 };
  }

  /** 兑换票据：验签 → 一次性消费 → 接缝签发手机端会话 */
  async redeem(
    ticket: string,
    res: Response,
    origin?: string,
  ): Promise<MobileTicketRedeemResultDto> {
    let payload: MobileTicketPayload;
    try {
      payload = await this.jwtService.verifyAsync<MobileTicketPayload>(ticket);
    } catch (error: any) {
      const expired = error?.name === 'TokenExpiredError';
      return {
        success: false,
        errorCode: expired ? 'TICKET_EXPIRED' : 'TICKET_INVALID',
        message: expired ? '二维码已过期，请回电脑端刷新后重新扫码' : '二维码无效，请回电脑端重新生成',
      };
    }

    if (payload?.scope !== TICKET_SCOPE || !payload.sub || !payload.projectId) {
      return {
        success: false,
        errorCode: 'TICKET_INVALID',
        message: '二维码无效，请回电脑端重新生成',
      };
    }

    // 一次性消费：重复兑换（截图转发、历史回放）直接拒绝
    const consumed = await this.ticketStore.consume(payload.jti);
    if (!consumed) {
      return {
        success: false,
        errorCode: 'TICKET_USED',
        message: '二维码已被使用，每个二维码仅可扫码一次',
      };
    }

    const session = await this.sessionIssuer.issueSession(payload.sub, res, origin);
    if (!session.ok) {
      this.logger.warn(`手机免登会话签发失败 memberId=${payload.sub}`);
      return {
        success: false,
        errorCode: 'SESSION_FAILED',
        message: '登录态签发失败，请刷新页面后重试',
      };
    }

    return { success: true, projectId: payload.projectId };
  }
}
