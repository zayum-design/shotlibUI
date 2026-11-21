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
};
