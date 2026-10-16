/**
 * 认证 Store（开源版 stub，由 oss-sync 整文件替换）
 *
 * 开源版完全无登录：固定本地用户（id=1，积分无限），
 * 所有登录相关 action 均为 noop，userScopedStorage 的用户 ID 固定解析为 1。
 */
import { create } from 'zustand';
import { setUserIdResolver } from '../utils/userScopedStorage';
import { setUserIdResolverForIDB } from '../utils/indexedDbStorage';

/** 与商业版 MemberProfile 结构保持一致（本地定义，不依赖 auth.service） */
export interface MemberSubscription {
  planKey: string;
  planName: string;
  billingCycle: string;
  expiredAt: string;
  autoRenew: boolean;
  status: string;
}

export interface MemberProfile {
  id: number;
  mobile: string;
  username?: string;
  nickname?: string;
  avatar?: string;
  email?: string;
  status?: string;
  score?: number;
  balance?: number;
  gender?: 'male' | 'female' | 'unknown';
  birthday?: string | null;
  subscription?: MemberSubscription | null;
}

interface AuthState {
  member: MemberProfile | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  loginModalOpen: boolean;
  kickMessage: string | null;

  // Actions
  init: () => Promise<void>;
  logout: () => void;
  setMember: (member: MemberProfile | null) => void;
  refreshMember: () => Promise<void>;
  loginByPassword: (phone: string, password: string) => Promise<void>;
  loginBySms: (phone: string, code: string) => Promise<void>;
  register: (phone: string, code: string, password: string, inviteCode?: string) => Promise<void>;
  openLoginModal: () => void;
  closeLoginModal: () => void;
  handleAuthInvalid: (reason: string) => Promise<void>;
  clearKickMessage: () => void;
  startAuthWatch: () => void;
}

/** 固定本地用户（对应后端 OSS_LOCAL_MEMBER_ID，默认 1） */
const LOCAL_MEMBER: MemberProfile = {
  id: 1,
  mobile: '',
  nickname: '本地用户',
  score: Number.MAX_SAFE_INTEGER,
};

export const useAuthStore = create<AuthState>((set) => {
  // 注册 userId resolver，供 userScopedStorage 和 IndexedDB 使用
  const resolver = () => useAuthStore.getState().member?.id ?? null;
  setUserIdResolver(resolver);
  setUserIdResolverForIDB(resolver);

  return {
    member: LOCAL_MEMBER,
    isAuthenticated: true, // 开源版恒为已登录
    isLoading: false,
    loginModalOpen: false,
    kickMessage: null,

    init: async () => {
      // 开源版无登录态初始化
    },

    logout: () => {
      // 开源版无登出概念
    },

    setMember: (member) => {
      set({ member, isAuthenticated: true });
    },

    refreshMember: async () => {
      // 开源版无会员资料可刷新（积分预校验恒通过）
    },

    loginByPassword: async () => {
      throw new Error('开源版不包含登录功能');
    },

    loginBySms: async () => {
      throw new Error('开源版不包含登录功能');
    },

    register: async () => {
      throw new Error('开源版不包含注册功能');
    },

    openLoginModal: () => set({ loginModalOpen: false }),
    closeLoginModal: () => set({ loginModalOpen: false }),

    handleAuthInvalid: async () => {
      // 开源版无认证失效概念
    },

    clearKickMessage: () => set({ kickMessage: null }),

    startAuthWatch: () => {
      // 开源版无需登录状态监听
    },
  };
});
