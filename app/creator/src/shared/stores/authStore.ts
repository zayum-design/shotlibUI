/**
 * 认证 Store（开源版会员体系）
 *
 * 与商业版的差异：
 * - 无短信登录 / 无注册（账号只能由超级管理员在「添加会员」中创建）
 * - 无积分/订阅体系：member.score 恒为无限（保留字段口径，避免生成前的积分校验误拦）
 *
 * 登录态来源：后端下发 member_token cookie（httpOnly=false，前端读出后以
 * Authorization: Bearer 头发送，跨端口代理场景也一定到）。
 * 页面刷新后靠 GET /api/auth/me 恢复登录态；该请求 401 属于正常未登录。
 */
import { create } from 'zustand';
import { setUserIdResolver } from '../utils/userScopedStorage';
import { setUserIdResolverForIDB } from '../utils/indexedDbStorage';
import { authApi, toMemberProfile, type MemberProfile } from '../api/authApi';
import { clearAuthToken, setAuthToken } from '../config/api';

export type { MemberProfile };

interface AuthState {
  member: MemberProfile | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  loginModalOpen: boolean;
  kickMessage: string | null;

  // Actions
  init: () => Promise<void>;
  /** 重新拉取登录态（票据兑换后 cookie 就绪时用；不做幂等缓存） */
  syncSession: () => Promise<boolean>;
  logout: () => Promise<void>;
  setMember: (member: MemberProfile | null) => void;
  refreshMember: () => Promise<void>;
  loginByPassword: (username: string, password: string) => Promise<void>;
  /** 修改当前会员自己的密码 */
  changePassword: (oldPassword: string, newPassword: string) => Promise<void>;
  /** 开源版无短信通道 */
  loginBySms: (phone: string, code: string) => Promise<void>;
  /** 开源版无注册入口 */
  register: (phone: string, code: string, password: string, inviteCode?: string) => Promise<void>;
  openLoginModal: () => void;
  closeLoginModal: () => void;
  handleAuthInvalid: (reason: string) => Promise<void>;
  clearKickMessage: () => void;
  startAuthWatch: () => void;
}

/** 路由跳转注入（App 挂载时注册，供 openLoginModal 使用） */
let navigateFn: ((path: string) => void) | null = null;

/** 注册路由跳转函数（由 App 在挂载时调用） */
export function setAuthNavigate(fn: (path: string) => void): void {
  navigateFn = fn;
}

/** init 幂等锁：多路由挂载只发一次 /api/auth/me */
let initPromise: Promise<void> | null = null;

/** 清掉浏览器里的登录态 cookie（后端 logout 已清，这里兜底防残留） */
function clearTokenCookie(): void {
  try {
    document.cookie = 'member_token=; Max-Age=0; path=/';
  } catch {
    /* ignore */
  }
}

export const useAuthStore = create<AuthState>((set, get) => {
  // 注册 userId resolver，供 userScopedStorage 和 IndexedDB 使用
  const resolver = () => useAuthStore.getState().member?.id ?? null;
  setUserIdResolver(resolver);
  setUserIdResolverForIDB(resolver);

  return {
    member: null,
    isAuthenticated: false,
    // 初始为 loading：数据加载方（如 WorkflowPage）需等登录态落定后再用
    // userScopedStorage 取数，否则会读到 sl_uguest_ 前缀（取不到自己的数据）
    isLoading: true,
    loginModalOpen: false,
    kickMessage: null,

    init: async () => {
      if (!initPromise) {
        initPromise = authApi
          .me()
          .then((res) => {
            if (res?.success && res.data) {
              set({
                member: toMemberProfile(res.data),
                isAuthenticated: true,
                isLoading: false,
              });
            } else {
              set({ member: null, isAuthenticated: false, isLoading: false });
            }
          })
          .catch(() => {
            // 401 = 未登录（正常状态）；网络错误同理按未登录处理，登录页会给出提示
            set({ member: null, isAuthenticated: false, isLoading: false });
          });
      }
      return initPromise;
    },

    syncSession: async () => {
      try {
        const res = await authApi.me();
        if (res?.success && res.data) {
          set({
            member: toMemberProfile(res.data),
            isAuthenticated: true,
            isLoading: false,
          });
          return true;
        }
      } catch {
        // 未登录（401）或网络错误
      }
      set({ member: null, isAuthenticated: false, isLoading: false });
      return false;
    },

    logout: async () => {
      try {
        await authApi.logout();
      } catch (e) {
        console.warn('[authStore] 退出登录接口调用失败，仍按本地清理处理:', e);
      }
      clearTokenCookie();
      clearAuthToken();
      set({ member: null, isAuthenticated: false, isLoading: false, kickMessage: null });
      // 登出后整页刷新：清掉项目/工作流/任务队列等内存态，
      // 避免下一个登录用户看到上一个用户的残留数据
      window.location.assign('/');
    },

    setMember: (member) => {
      set({ member, isAuthenticated: !!member, isLoading: false });
    },

    refreshMember: async () => {
      if (!get().isAuthenticated) return;
      try {
        const res = await authApi.me();
        if (res?.success && res.data) {
          set({ member: toMemberProfile(res.data) });
        }
      } catch {
        // 刷新失败不主动登出（401 会由全局事件统一处理）
      }
    },

    loginByPassword: async (username: string, password: string) => {
      const res = await authApi.login(username, password);
      if (!res?.success || !res.data?.member) {
        throw new Error(res?.message || '登录失败，请重试');
      }
      set({
        member: toMemberProfile(res.data.member),
        isAuthenticated: true,
        isLoading: false,
        kickMessage: null,
      });
      // 兜底存一份 token 到 localStorage：cookie 在明文 origin 等场景会存不住，
      // 只靠 cookie 会导致「登录成功又弹回登录页」
      setAuthToken(res.data.token);
    },

    loginBySms: async () => {
      throw new Error('开源版不包含短信登录功能');
    },

    changePassword: async (oldPassword: string, newPassword: string) => {
      if (!oldPassword) throw new Error('请输入原密码');
      if (!newPassword || newPassword.length < 6) {
        throw new Error('新密码至少 6 位');
      }
      if (oldPassword === newPassword) {
        throw new Error('新密码不能与原密码相同');
      }
      const res = await authApi.changePassword(oldPassword, newPassword);
      if (!res?.success) {
        throw new Error(res?.message || '密码修改失败');
      }
    },

    register: async () => {
      throw new Error('开源版不包含注册功能，请联系管理员添加会员');
    },

    openLoginModal: () => {
      // 开源版登录是独立页面（/login），不是弹窗
      navigateFn?.('/login');
    },

    closeLoginModal: () => set({ loginModalOpen: false }),

    handleAuthInvalid: async (reason: string) => {
      // 未登录态下的 401（如启动时 /me 探测）不处理，避免重复登出与提示抖动
      if (!get().isAuthenticated) return;
      clearTokenCookie();
      clearAuthToken();
      set({
        member: null,
        isAuthenticated: false,
        kickMessage: reason || '登录状态已失效，请重新登录',
      });
    },

    clearKickMessage: () => set({ kickMessage: null }),

    startAuthWatch: () => {
      if (typeof window === 'undefined') return;
      if ((window as any).__shotlib_auth_watch_started) return;
      (window as any).__shotlib_auth_watch_started = true;
      // apiRequest / loggedFetch 收到 401 时派发该事件，统一在此强制登出
      window.addEventListener('shotlib:auth-invalid', (e: any) => {
        const reason = e?.detail?.message || '登录状态已失效，请重新登录';
        void useAuthStore.getState().handleAuthInvalid(reason);
      });
    },
  };
});
