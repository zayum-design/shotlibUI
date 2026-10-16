import { ApiProperty } from '@nestjs/swagger';
import { IsString } from 'class-validator';

/**
 * 手机扫码免登票据 — 签发请求
 */
export class MobileTicketIssueDto {
  @ApiProperty({ example: 'a1b2c3d4', description: '短剧项目ID' })
  @IsString()
  projectId: string;
}

/**
 * 手机扫码免登票据 — 兑换请求（手机端携带二维码中的 ticket 调用）
 */
export class MobileTicketRedeemDto {
  @ApiProperty({ example: 'eyJhbGciOi...', description: '二维码中的票据 JWT' })
  @IsString()
  ticket: string;
}

/**
 * 票据签发响应
 */
export class MobileTicketIssueResultDto {
  @ApiProperty({ example: 'eyJhbGciOi...', description: '票据 JWT（5 分钟有效，一次性）' })
  ticket: string;

  @ApiProperty({ example: 1729000000000, description: '票据过期时间（毫秒时间戳）' })
  expiresAt: number;
}

/**
 * 票据兑换响应（成功返回项目ID；失败返回 errorCode：
 * TICKET_INVALID 无效 / TICKET_EXPIRED 过期 / TICKET_USED 已使用 / SESSION_FAILED 会话签发失败）
 */
export class MobileTicketRedeemResultDto {
  @ApiProperty({ example: true, description: '兑换是否成功' })
  success: boolean;

  @ApiProperty({ example: 'a1b2c3d4', description: '项目ID（成功时返回）', required: false })
  projectId?: string;

  @ApiProperty({ example: 'TICKET_USED', description: '失败错误码（失败时返回）', required: false })
  errorCode?: string;

  @ApiProperty({ example: '票据已被使用', description: '失败原因（失败时返回）', required: false })
  message?: string;
}

/**
 * 扫码主机地址响应（host 为 null 时前端回退 location.origin）
 */
export class MobileQrHostResultDto {
  @ApiProperty({ example: '192.168.1.23', description: '手机应访问的主机地址（局域网 IP 或域名），null 表示用前端当前 origin', required: false, nullable: true })
  host: string | null;
}
