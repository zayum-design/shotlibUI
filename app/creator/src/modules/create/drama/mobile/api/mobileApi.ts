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

/** 扫码主机地址查询响应 */
export interface MobileQrHostResult {
  /** 局域网 IP 或域名；null 表示前端回退使用当前 location.origin */
  host: string | null;
}

/**
 * 查询手机扫码应访问的主机地址。
 * 本地开发（前端以 localhost 打开）时后端返回局域网 IP，手机才能访问到开发服务器；
 * 生产部署返回 null，二维码沿用当前站点域名。
 */
export async function fetchMobileQrHost(): Promise<string | null> {
  try {
    const res = await apiRequest<{ success: boolean; data: MobileQrHostResult }>(
      '/api/creator/mobile/qr-host',
    );
    return res.data?.host ?? null;
  } catch {
    return null;
  }
}
