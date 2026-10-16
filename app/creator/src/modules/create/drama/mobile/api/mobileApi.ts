/**
 * 手机扫码免登票据 API
 */
import { apiRequest } from '@/shared/config/api';

/** 票据签发响应 */
export interface MobileTicketIssueResult {
  ticket: string;
  /** 过期时间（毫秒时间戳） */
  expiresAt: number;
}

/** 票据兑换响应 */
export interface MobileTicketRedeemResult {
  success: boolean;
  projectId?: string;
  errorCode?: 'TICKET_INVALID' | 'TICKET_EXPIRED' | 'TICKET_USED' | 'SESSION_FAILED';
  message?: string;
}

/** PC 端签发免登票据（需登录态） */
export async function issueMobileTicket(projectId: string): Promise<MobileTicketIssueResult> {
  const res = await apiRequest<{ success: boolean; data: MobileTicketIssueResult }>(
    '/api/creator/mobile/tickets',
    {
      method: 'POST',
      body: { projectId },
    },
  );
  return res.data;
}

/** 手机端兑换免登票据（无需登录态；成功后后端种跨子域登录 cookie） */
export async function redeemMobileTicket(ticket: string): Promise<MobileTicketRedeemResult> {
  return apiRequest<MobileTicketRedeemResult>('/api/creator/mobile/tickets/redeem', {
    method: 'POST',
    body: { ticket },
  });
}
