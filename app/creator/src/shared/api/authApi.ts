/**
 * 会员认证 API（开源版会员体系）
 *
 * 后端：AuthModule（POST /api/auth/login、GET /api/auth/me、POST /api/auth/logout）
 *      + MemberAdminController（GET/POST /api/admin/members，超级管理员）
 *
 * apiRequest 会自动从 cookie 读 member_token 并塞进 Authorization 头，
 * 后端守卫据此识别当前会员（uid）。
 */
import { apiRequest } from '../config/api';

/** 会员资料（不含密码） */
export interface MemberProfile {
  id: number;
  username: string;
  isSuperAdmin: boolean;
  status: string;
  createdAt: string | null;
  /** 开源版无积分/订阅体系：恒为无限（保留商业版字段口径，避免积分校验误拦生成） */
  score: number;
  mobile?: string;
  nickname?: string;
}

/** 登录返回 */
export interface LoginResult {
  token: string;
  expiresAt: number;
  member: Omit<MemberProfile, 'score'>;
}

/**
 * agent 链接授权：确认页读到的授权请求信息（不含私钥）
 * status：pending 待确认 / allowed 已同意 / denied 已拒绝
 */
export interface AgentAuthInfo {
  /** 请求方自述（如 pilot-auto-run） */
  label: string;
  /** 人工核对码：与 AI 助手在对话里显示的一致才同意 */
  userCode: string;
  status: 'pending' | 'allowed' | 'denied';
  createdAt: number;
  expiresAt: number;
}

/** 统一响应结构（apiRequest 已解包后端 ResponseInterceptor 的双层包装） */
export interface ApiResult<T> {
  success: boolean;
  data: T;
  message?: string;
}

/** 把后端返回的会员资料补齐为前端 MemberProfile（补 score 等开源版口径字段） */
export function toMemberProfile(raw: Omit<MemberProfile, 'score'> & { score?: number }): MemberProfile {
  return {
    ...raw,
    // 开源版不扣积分：给一个足够大的值，避免生成前的积分校验误拦
    score: Number.MAX_SAFE_INTEGER,
  };
}

export const authApi = {
  /** 用户名 + 密码登录 */
  login(username: string, password: string) {
    return apiRequest<ApiResult<LoginResult>>('/api/auth/login', {
      method: 'POST',
      body: { username, password },
    });
  },

  /** 当前登录会员资料（未登录时后端返回 401） */
  me() {
    return apiRequest<ApiResult<Omit<MemberProfile, 'score'>>>('/api/auth/me');
  },

  /** 退出登录（后端清 member_token cookie） */
  logout() {
    return apiRequest<ApiResult<null>>('/api/auth/logout', { method: 'POST' });
  },

  /**
   * agent 链接授权：确认页读取授权请求信息（需登录态；不含私钥）。
   * 后端：GET /api/auth/agent/:authId；不存在 / 已过期返回 404
   */
  agentAuthInfo(authId: string) {
    return apiRequest<ApiResult<AgentAuthInfo>>(
      `/api/auth/agent/${encodeURIComponent(authId)}`,
    );
  },

  /**
   * agent 链接授权：当前登录会员在确认页「同意 / 拒绝」。
   * 同意后，发起请求的 AI 助手凭私钥取得与网页登录同口径的登录信息（账号 = 当前登录账号）
   */
  agentAuthDecide(authId: string, decision: 'allow' | 'deny') {
    return apiRequest<ApiResult<{ status: AgentAuthInfo['status'] }>>(
      `/api/auth/agent/${encodeURIComponent(authId)}/decide`,
      { method: 'POST', body: { decision } },
    );
  },

  /** 修改当前会员自己的密码 */
  changePassword(oldPassword: string, newPassword: string) {
    return apiRequest<ApiResult<null>>('/api/auth/change-password', {
      method: 'POST',
      body: { oldPassword, newPassword },
    });
  },

  /** 会员列表（超级管理员） */
  listMembers() {
    return apiRequest<ApiResult<Array<Omit<MemberProfile, 'score'>>>>(
      '/api/admin/members',
    );
  },

  /** 添加会员（超级管理员） */
  createMember(username: string, password: string) {
    return apiRequest<ApiResult<Omit<MemberProfile, 'score'>>>(
      '/api/admin/members',
      {
        method: 'POST',
        body: { username, password },
      },
    );
  },

  /** 禁用/启用会员（超级管理员;禁用后该账号所有登录态立即失效） */
  setMemberStatus(memberId: number, status: 'active' | 'disabled') {
    return apiRequest<ApiResult<Omit<MemberProfile, 'score'>>>(
      `/api/admin/members/${memberId}/status`,
      {
        method: 'PUT',
        body: { status },
      },
    );
  },

  /** 删除会员及其名下全部项目与关联数据（超级管理员;不可恢复） */
  deleteMember(memberId: number) {
    return apiRequest<ApiResult<null>>(`/api/admin/members/${memberId}`, {
      method: 'DELETE',
    });
  },
};
