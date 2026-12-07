/**
 * 认证 Store（开源版固定本地会员）
 *
 * 开源版无登录：member 固定为 uid=1，isAuthenticated 恒 true、isLoading 恒 false；
 * 所有网络/会话 action 为空操作。对外导出与接口形状保持不变，
 * userId resolver 仍固定返回 1，保证 userScopedStorage / IndexedDB 前缀为 sl_u1_。
 */
import { create } from 'zustand';
import { setUserIdResolver } from '../utils/userScopedStorage';
import { setUserIdResolverForIDB } from '../utils/indexedDbStorage';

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

interface AuthState {
  member: MemberProfile | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  loginModalOpen: boolean;
  kickMessage: string | null;

  // Actions（接口形状保持，开源版均为空操作）
  init: () => Promise<void>;
  syncSession: () => Promise<boolean>;
  logout: () => Promise<void>;
  setMember: (member: MemberProfile | null) => void;
  refreshMember: () => Promise<void>;
  loginByPassword: (username: string, password: string) => Promise<void>;
  changePassword: (oldPassword: string, newPassword: string) => Promise<void>;
  loginBySms: (phone: string, code: string) => Promise<void>;
  register: (phone: string, code: string, password: string, inviteCode?: string) => Promise<void>;
  openLoginModal: () => void;
  closeLoginModal: () => void;
  handleAuthInvalid: (reason: string) => Promise<void>;
  clearKickMessage: () => void;
  startAuthWatch: () => void;
}

/** 路由跳转注入：保留入口，开源版无登录跳转 */
export function setAuthNavigate(_fn: (path: string) => void): void {}

/** 固定本地会员（与原开源版 stub 一致，本地数据前缀保持 sl_u1_） */
const LOCAL_MEMBER: MemberProfile = {
  id: 1,
  username: 'local',
  isSuperAdmin: true,
  status: 'active',
  createdAt: null,
  score: Number.MAX_SAFE_INTEGER,
};

export const useAuthStore = create<AuthState>(() => {
  const resolver = () => LOCAL_MEMBER.id;
  setUserIdResolver(resolver);
  setUserIdResolverForIDB(resolver);

  return {
    member: LOCAL_MEMBER,
    isAuthenticated: true,
    isLoading: false,
    loginModalOpen: false,
    kickMessage: null,

    init: async () => {},
    syncSession: async () => true,
    logout: async () => {},
    setMember: (_member) => {},
    refreshMember: async () => {},
    loginByPassword: async () => {
      throw new Error('开源版无登录功能');
    },
    changePassword: async () => {},
    loginBySms: async () => {},
    register: async () => {},
    openLoginModal: () => {},
    closeLoginModal: () => {},
    handleAuthInvalid: async () => {},
    clearKickMessage: () => {},
    startAuthWatch: () => {},
  };
});
