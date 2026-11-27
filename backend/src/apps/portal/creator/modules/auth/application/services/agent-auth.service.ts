import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from 'crypto';
// ⚠️ 必须是值导入：Nest 靠构造参数的类型元数据（design:paramtypes）做注入，
// 写成 `import type` 会在编译后被擦除，运行时报
// "Nest can't resolve dependencies of the AgentAuthService (?)… argument Function at index [0]"。
// 类型检查与「手动 new + 传 mock」的单测都发现不了，只有真实启动才会暴露。
import { AuthService } from './auth.service';
import type { AgentAuthTokenResultDto } from '../dto/agent-auth.dto';

/** 等待用户授权的时限（10 分钟） */
export const AGENT_AUTH_PENDING_TTL_MS = 10 * 60 * 1000;
/** 建议 agent 的轮询间隔 */
export const AGENT_AUTH_POLL_INTERVAL_SEC = 3;
/**
 * 用户同意后，agent 可重复领取登录信息的窗口（2 分钟）：
 * agent 拿到响应后进程若被杀，窗口内还能重取同一份；过后整条记录清除。
 */
const TAKE_WINDOW_MS = 2 * 60 * 1000;
/** 同时存活的授权请求上限（防内存膨胀；超出时淘汰最旧的待授权请求） */
const MAX_REQUESTS = 1000;

type Decision = 'pending' | 'allowed' | 'denied';

interface AgentAuthRequest {
  authId: string;
  /** 私钥的 sha256：不存明文，比对走恒定时间 */
  secretHash: Buffer;
  label: string;
  userCode: string;
  createdAt: number;
  /** 待授权状态的截止时间 */
  expiresAt: number;
  memberId: number | null;
  decision: Decision;
  decidedAt: number | null;
  /** 同意后首次领取时签发，窗口内重复领取返回同一份 */
  issued: {
    token: string;
    expiresAt: number;
    member: {
      id: number;
      username: string;
      isSuperAdmin: boolean;
      status: string;
      createdAt: string | null;
    };
  } | null;
}

const NOT_FOUND_MESSAGE = '授权请求不存在或已过期';
const EXPIRED_MESSAGE = '授权链接已过期，请重新发起';

/**
 * agent 链接授权（设备授权思路，2026-11-26）
 *
 * 目的：让 AI agent 在**不接触账号密码**的前提下拿到会员登录信息——
 * agent 发起请求并拿到授权链接 + 私钥；用户在浏览器里登录并明确点「同意」；
 * agent 凭私钥轮询取回登录信息（与网页登录同口径的会员会话）。
 *
 * 安全要点：
 * - 没有私钥拿不到登录信息：私钥 256 bit 随机、只存哈希、恒定时间比对；
 * - 「同意」必须由已登录的会员本人发起，拿到的是**点同意的那个账号**的会话；
 * - 没有同意之前，任何轮询都只得到 pending。
 *
 * 存储：进程内 Map + 惰性清扫。⚠️ 多实例部署时「确认」与「轮询」必须落到同一实例
 * （当前为单实例部署）；后端重启会丢失在途的授权请求——agent 重新发起一次即可。
 */
@Injectable()
export class AgentAuthService {
  private readonly logger = new Logger(AgentAuthService.name);
  private readonly requests = new Map<string, AgentAuthRequest>();

  constructor(private readonly authService: AuthService) {}

  /** ① agent 发起授权请求 */
  createRequest(label?: string): {
    authId: string;
    secret: string;
    userCode: string;
    label: string;
    expiresInSec: number;
    pollIntervalSec: number;
  } {
    const now = Date.now();
    this.sweep(now);
    // 超出上限时淘汰最早创建的待授权请求（Map 按插入序迭代）
    while (this.requests.size >= MAX_REQUESTS) {
      const oldest = this.requests.keys().next().value;
      if (oldest === undefined) break;
      this.requests.delete(oldest);
    }

    const authId = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    const userCode = `${pad3(randomInt(0, 1000))}-${pad3(randomInt(0, 1000))}`;
    const safeLabel = (label || '').trim() || 'AI 助手';
    this.requests.set(authId, {
      authId,
      secretHash: sha256(secret),
      label: safeLabel,
      userCode,
      createdAt: now,
      expiresAt: now + AGENT_AUTH_PENDING_TTL_MS,
      memberId: null,
      decision: 'pending',
      decidedAt: null,
      issued: null,
    });
    this.logger.log(
      `[Auth] agent 链接授权请求已创建 auth=${authId.slice(0, 8)} label="${safeLabel}"`,
    );
    return {
      authId,
      secret,
      userCode,
      label: safeLabel,
      expiresInSec: AGENT_AUTH_PENDING_TTL_MS / 1000,
      pollIntervalSec: AGENT_AUTH_POLL_INTERVAL_SEC,
    };
  }

  /** ② 确认页读取请求信息（不含私钥）；不存在或已过期返回 null */
  getInfo(authId: string): {
    label: string;
    userCode: string;
    status: Decision;
    createdAt: number;
    expiresAt: number;
  } | null {
    const now = Date.now();
    const req = this.requests.get(authId);
    if (!req) return null;
    if (this.isDead(req, now)) {
      this.requests.delete(authId);
      return null;
    }
    return {
      label: req.label,
      userCode: req.userCode,
      status: req.decision,
      createdAt: req.createdAt,
      expiresAt: req.expiresAt,
    };
  }

  /** ② 已登录的会员在确认页提交决定 */
  decide(authId: string, memberId: number, decision: 'allow' | 'deny'): Decision {
    const req = this.requests.get(authId);
    if (!req || this.isDead(req, Date.now())) {
      this.requests.delete(authId);
      throw new NotFoundException(NOT_FOUND_MESSAGE);
    }
    const next: Decision = decision === 'allow' ? 'allowed' : 'denied';
    if (req.decision !== 'pending') {
      // 幂等：同一个人对同一决定重复提交（双击 / 刷新重放）不算错误
      if (req.memberId === memberId && req.decision === next) return req.decision;
      throw new ConflictException('该授权请求已被处理');
    }
    req.decision = next;
    req.memberId = memberId;
    req.decidedAt = Date.now();
    this.logger.log(
      `[Auth] agent 链接授权：uid=${memberId} ${decision === 'allow' ? '同意' : '拒绝'} auth=${authId.slice(0, 8)} label="${req.label}"`,
    );
    return req.decision;
  }

  /** ③ agent 凭私钥领取登录信息 */
  async takeToken(authId: string, secret: string): Promise<AgentAuthTokenResultDto> {
    const now = Date.now();
    const req = this.requests.get(authId);
    // 私钥不对与请求不存在同样处理：不泄露「这个 authId 是否存在」
    if (!req || !secretMatches(req.secretHash, secret)) {
      this.sweep(now);
      return { status: 'not_found', message: NOT_FOUND_MESSAGE };
    }
    // 先取到当前请求再清扫：已过期的请求要由下面的分支明确回 expired（而不是被扫掉后变成 not_found）
    this.sweep(now);

    if (req.decision === 'pending') {
      if (now >= req.expiresAt) {
        this.requests.delete(authId);
        return { status: 'expired', message: EXPIRED_MESSAGE };
      }
      return {
        status: 'pending',
        retryAfterSec: AGENT_AUTH_POLL_INTERVAL_SEC,
        expiresInSec: Math.max(0, Math.ceil((req.expiresAt - now) / 1000)),
      };
    }

    if (req.decision === 'denied') {
      if (now >= req.expiresAt) {
        this.requests.delete(authId);
        return { status: 'expired', message: EXPIRED_MESSAGE };
      }
      return {
        status: 'denied',
        message: '用户拒绝了这次授权请求',
      };
    }

    // allowed：领取窗口结束后整条记录清除
    if (!req.decidedAt || now >= req.decidedAt + TAKE_WINDOW_MS) {
      this.requests.delete(authId);
      return { status: 'expired', message: EXPIRED_MESSAGE };
    }
    if (!req.issued) {
      try {
        req.issued = await this.authService.issueAgentMemberToken(req.memberId as number);
      } catch {
        // 同意与领取之间账号被禁用 / 删除
        this.requests.delete(authId);
        this.logger.warn(
          `[Auth] agent 链接授权签发失败（账号不可登录） uid=${req.memberId} auth=${authId.slice(0, 8)}`,
        );
        return {
          status: 'denied',
          message: '该账号当前不可登录（已被禁用或删除）',
        };
      }
      this.logger.log(
        `[Auth] agent 链接授权已签发会话 uid=${req.memberId} auth=${authId.slice(0, 8)}`,
      );
    }
    return { status: 'allowed', ...req.issued };
  }

  /** 记录是否已到寿命终点（三种状态各有口径） */
  private isDead(req: AgentAuthRequest, now: number): boolean {
    if (req.decision === 'pending' || req.decision === 'denied') {
      return now >= req.expiresAt;
    }
    return !req.decidedAt || now >= req.decidedAt + TAKE_WINDOW_MS;
  }

  /** 惰性清扫到期记录 */
  private sweep(now: number): void {
    for (const [authId, req] of this.requests) {
      if (this.isDead(req, now)) this.requests.delete(authId);
    }
  }
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

function sha256(text: string): Buffer {
  return createHash('sha256').update(text).digest();
}

function secretMatches(expectedHash: Buffer, secret: unknown): boolean {
  if (typeof secret !== 'string' || !secret) return false;
  const actual = sha256(secret);
  // sha256 摘要恒为 32 字节，长度必然相同；仍防御性判断，timingSafeEqual 长度不等会抛错
  return actual.length === expectedHash.length && timingSafeEqual(actual, expectedHash);
}
