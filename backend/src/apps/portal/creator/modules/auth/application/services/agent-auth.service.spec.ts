/**
 * agent-auth.service.spec.ts — agent 链接授权的回归测试
 *
 * 这是签发会员登录凭据的代码，测试只守安全口径：
 *   1. 用户没点「同意」之前，任何轮询都拿不到登录信息；
 *   2. 私钥不对 / 请求不存在，一律 not_found（不泄露 authId 是否存在）；
 *   3. 签发的是「点同意的那个账号」的会话，且只按登录态传入的 memberId；
 *   4. 过期、幂等、账号被禁用、领取窗口。
 */
import { ConflictException, NotFoundException } from '@nestjs/common';
import { AgentAuthService } from './agent-auth.service';

const MEMBER = { id: 7, username: 'u7', isSuperAdmin: false, status: 'active', createdAt: null };
const MINUTE = 60 * 1000;

function build(issueAgentMemberToken: jest.Mock = jest.fn(async (memberId: number) => ({
  token: `tok-for-${memberId}`,
  expiresAt: 1234567890,
  member: { ...MEMBER, id: memberId },
}))) {
  const service = new AgentAuthService({ issueAgentMemberToken } as any);
  return { service, issueAgentMemberToken };
}

describe('AgentAuthService（agent 链接授权）', () => {
  let now: number;
  let spy: jest.SpyInstance;
  beforeEach(() => {
    now = 1_700_000_000_000;
    spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => spy.mockRestore());

  it('发起请求：拿到 authId / 私钥 / 核对码；确认页能读到信息但读不到私钥', () => {
    const { service } = build();
    const req = service.createRequest('  pilot-auto-run  ');
    expect(req.authId).toMatch(/^[0-9a-f-]{36}$/);
    expect(req.secret).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 字节 base64url
    expect(req.userCode).toMatch(/^\d{3}-\d{3}$/);
    expect(req.label).toBe('pilot-auto-run');
    expect(req.expiresInSec).toBe(600);

    const info = service.getInfo(req.authId);
    expect(info).toEqual({
      label: 'pilot-auto-run',
      userCode: req.userCode,
      status: 'pending',
      createdAt: now,
      expiresAt: now + 600 * 1000,
    });
    expect(JSON.stringify(info)).not.toContain(req.secret);
  });

  it('未传 label 时用通用名；每次请求的私钥都不同', () => {
    const { service } = build();
    const a = service.createRequest();
    const b = service.createRequest(undefined);
    expect(a.label).toBe('AI 助手');
    expect(a.secret).not.toBe(b.secret);
    expect(a.userCode === b.userCode && a.authId === b.authId).toBe(false);
  });

  it('安全核心：用户没同意之前，轮询只得到 pending，不签发任何凭据', async () => {
    const { service, issueAgentMemberToken } = build();
    const { authId, secret } = service.createRequest();
    const res = await service.takeToken(authId, secret);
    expect(res.status).toBe('pending');
    expect(JSON.stringify(res)).not.toContain('tok-for');
    expect(issueAgentMemberToken).not.toHaveBeenCalled();
  });

  it('私钥不对 / 为空 / authId 不存在：一律 not_found，且文案相同', async () => {
    const { service, issueAgentMemberToken } = build();
    const { authId, secret } = service.createRequest();
    const wrong = await service.takeToken(authId, secret + 'x');
    const empty = await service.takeToken(authId, '');
    const missing = await service.takeToken('00000000-0000-4000-8000-000000000000', secret);
    expect(wrong).toEqual(missing);
    expect(empty).toEqual(missing);
    expect((wrong as any).status).toBe('not_found');
    expect(issueAgentMemberToken).not.toHaveBeenCalled();
  });

  it('同意后：agent 领到的是「点同意的那个账号」的会话', async () => {
    const { service, issueAgentMemberToken } = build();
    const { authId, secret } = service.createRequest();
    expect(service.decide(authId, MEMBER.id, 'allow')).toBe('allowed');
    const res = await service.takeToken(authId, secret);
    expect(res).toEqual({
      status: 'allowed',
      token: 'tok-for-7',
      expiresAt: 1234567890,
      member: MEMBER,
    });
    expect(issueAgentMemberToken).toHaveBeenCalledTimes(1);
    expect(issueAgentMemberToken).toHaveBeenCalledWith(MEMBER.id);
  });

  it('同意后窗口内重复领取返回同一份凭据（agent 进程被杀后可重取）', async () => {
    const { service, issueAgentMemberToken } = build();
    const { authId, secret } = service.createRequest();
    service.decide(authId, MEMBER.id, 'allow');
    const first = await service.takeToken(authId, secret);
    now += 60 * 1000;
    const second = await service.takeToken(authId, secret);
    expect(second).toEqual(first);
    expect(issueAgentMemberToken).toHaveBeenCalledTimes(1);
  });

  it('同意后过了领取窗口：expired，且不再签发', async () => {
    const { service, issueAgentMemberToken } = build();
    const { authId, secret } = service.createRequest();
    service.decide(authId, MEMBER.id, 'allow');
    now += 3 * MINUTE;
    const res = await service.takeToken(authId, secret);
    expect((res as any).status).toBe('expired');
    expect(issueAgentMemberToken).not.toHaveBeenCalled();
  });

  it('拒绝：agent 得到 denied，永不签发', async () => {
    const { service, issueAgentMemberToken } = build();
    const { authId, secret } = service.createRequest();
    service.decide(authId, MEMBER.id, 'deny');
    const res = await service.takeToken(authId, secret);
    expect((res as any).status).toBe('denied');
    expect(issueAgentMemberToken).not.toHaveBeenCalled();
    expect(service.getInfo(authId)?.status).toBe('denied');
  });

  it('同意后私钥不对仍然拿不到：authId 与私钥缺一不可', async () => {
    const { service, issueAgentMemberToken } = build();
    const { authId } = service.createRequest();
    service.decide(authId, MEMBER.id, 'allow');
    const res = await service.takeToken(authId, '不是私钥');
    expect((res as any).status).toBe('not_found');
    expect(issueAgentMemberToken).not.toHaveBeenCalled();
  });

  it('决定是幂等的：同一人对同一决定重复提交不报错；改主意或换人则 409', () => {
    const { service } = build();
    const { authId } = service.createRequest();
    expect(service.decide(authId, MEMBER.id, 'allow')).toBe('allowed');
    expect(service.decide(authId, MEMBER.id, 'allow')).toBe('allowed'); // 双击 / 刷新重放
    expect(() => service.decide(authId, MEMBER.id, 'deny')).toThrow(ConflictException);
    expect(() => service.decide(authId, MEMBER.id + 1, 'allow')).toThrow(ConflictException);
  });

  it('超过 10 分钟未处理：agent 轮询明确得到 expired，记录随即清除', async () => {
    const { service, issueAgentMemberToken } = build();
    const { authId, secret } = service.createRequest();
    now += 10 * MINUTE + 1000;
    const res = await service.takeToken(authId, secret);
    expect((res as any).status).toBe('expired');
    // 记录已清除：之后确认页读不到、决定报 404、再轮询是 not_found
    expect(service.getInfo(authId)).toBeNull();
    expect(() => service.decide(authId, MEMBER.id, 'allow')).toThrow(NotFoundException);
    expect(((await service.takeToken(authId, secret)) as any).status).toBe('not_found');
    expect(issueAgentMemberToken).not.toHaveBeenCalled();
  });

  it('用户先打开了已过期的确认页：记录被清，agent 再轮询得到 not_found（文案同样说明已过期）', async () => {
    const { service, issueAgentMemberToken } = build();
    const { authId, secret } = service.createRequest();
    now += 10 * MINUTE + 1000;
    expect(service.getInfo(authId)).toBeNull();
    expect(() => service.decide(authId, MEMBER.id, 'allow')).toThrow(NotFoundException);
    const res = (await service.takeToken(authId, secret)) as any;
    expect(res.status).toBe('not_found');
    expect(res.message).toContain('过期');
    expect(issueAgentMemberToken).not.toHaveBeenCalled();
  });

  it('同意与领取之间账号被禁用 / 删除：denied，不签发，记录清除', async () => {
    const issueAgentMemberToken = jest.fn(async () => {
      throw new Error('登录状态已失效，请重新登录');
    });
    const { service } = build(issueAgentMemberToken);
    const { authId, secret } = service.createRequest();
    service.decide(authId, MEMBER.id, 'allow');
    const res = await service.takeToken(authId, secret);
    expect((res as any).status).toBe('denied');
    expect(JSON.stringify(res)).not.toContain('tok-for');
    expect(service.getInfo(authId)).toBeNull();
  });

  it('不存在的授权请求：确认页读不到、决定报 404', () => {
    const { service } = build();
    const ghost = '11111111-1111-4111-8111-111111111111';
    expect(service.getInfo(ghost)).toBeNull();
    expect(() => service.decide(ghost, MEMBER.id, 'allow')).toThrow(NotFoundException);
  });

  it('同时存活的请求有上限：超出后淘汰最早的', () => {
    const { service } = build();
    const first = service.createRequest('first');
    for (let i = 0; i < 1000; i++) service.createRequest();
    expect(service.getInfo(first.authId)).toBeNull();
  });
});
