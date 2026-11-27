import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * agent 链接授权（2026-11-26）
 *
 * 让 AI agent 在不接触账号密码的前提下拿到会员登录信息：
 *   ① agent 调 `POST /api/auth/agent/request` 拿到授权链接与一把私钥；
 *   ② 用户在浏览器打开链接、登录（或已登录）后明确点「同意」；
 *   ③ agent 凭私钥轮询 `POST /api/auth/agent/:authId/token` 取回登录信息。
 */

/** ① 发起授权请求 */
export class AgentAuthRequestDto {
  @ApiProperty({
    description: 'agent 自述（展示在确认页，让用户知道是谁在请求授权）',
    example: 'pilot-auto-run',
    required: false,
  })
  @IsOptional()
  @IsString()
  @MaxLength(64, { message: 'label 最长 64 个字符' })
  label?: string;
}

/** ② 用户在确认页提交决定（需登录态） */
export class AgentAuthDecideDto {
  @ApiProperty({ description: '同意 / 拒绝', example: 'allow' })
  @IsIn(['allow', 'deny'], { message: 'decision 只能是 allow 或 deny' })
  decision: 'allow' | 'deny';
}

/** ③ agent 凭私钥领取登录信息 */
export class AgentAuthTokenDto {
  @ApiProperty({ description: '发起请求时拿到的私钥' })
  @IsString()
  @IsNotEmpty({ message: '缺少 secret' })
  @MaxLength(256, { message: 'secret 格式错误' })
  secret: string;
}

/** 发起请求的响应（secret 只在此处出现一次，agent 须自行保存） */
export interface AgentAuthRequestResultDto {
  authId: string;
  secret: string;
  /** 人工核对码：agent 打印在对话里，与确认页上显示的一致才同意 */
  userCode: string;
  label: string;
  /** 等待用户授权的时限 */
  expiresInSec: number;
  /** 建议 agent 的轮询间隔 */
  pollIntervalSec: number;
}

/** 确认页读取的请求信息（不含私钥） */
export interface AgentAuthInfoDto {
  label: string;
  userCode: string;
  status: 'pending' | 'allowed' | 'denied';
  createdAt: number;
  expiresAt: number;
}

/** agent 轮询领取的结果 */
export type AgentAuthTokenResultDto =
  | { status: 'pending'; retryAfterSec: number; expiresInSec: number }
  | {
      status: 'allowed';
      token: string;
      expiresAt: number;
      member: {
        id: number;
        username: string;
        isSuperAdmin: boolean;
        status: string;
        createdAt: string | null;
      };
    }
  | { status: 'denied'; message: string }
  | { status: 'expired'; message: string }
  | { status: 'not_found'; message: string };
