/**
 * 会员个人配置 Store(SaaS 模式)
 *
 * - 登录后由 UserMenu 触发一次 load():拿到 saasMode 决定右上角是否显示「设定」按钮
 * - values 只存内存,**不写 localStorage**(密钥不落浏览器存储;登出是整页刷新,天然清空)
 */
import { create } from "zustand";
import {
  memberEnvApi,
  type MemberEnvKeyMeta,
} from "../api/memberEnvApi";

interface MemberEnvState {
  saasMode: boolean;
  keys: MemberEnvKeyMeta[];
  /** 会员当前已保存的覆盖值(本人明文,仅内存) */
  values: Record<string, string>;
  loaded: boolean;
  loading: boolean;

  /** 拉取设定(幂等:loading 中重复调用直接返回) */
  load: () => Promise<void>;
  /** 保存设定(全量替换);失败抛错由调用方提示 */
  save: (values: Record<string, string>) => Promise<void>;
}

export const useMemberEnvStore = create<MemberEnvState>((set, get) => ({
  saasMode: false,
  keys: [],
  values: {},
  loaded: false,
  loading: false,

  load: async () => {
    if (get().loading) return;
    set({ loading: true });
    try {
      const res = await memberEnvApi.getSettings();
      if (res?.success) {
        set({
          saasMode: !!res.data?.saasMode,
          keys: res.data?.keys || [],
          values: res.data?.values || {},
          loaded: true,
        });
      } else {
        set({ loaded: true });
      }
    } catch (e) {
      console.warn("[memberEnvStore] 加载设定失败:", e);
      set({ loaded: true });
    } finally {
      set({ loading: false });
    }
  },

  save: async (values) => {
    const res = await memberEnvApi.saveSettings(values);
    if (!res?.success) {
      throw new Error(res?.message || "保存失败，请重试");
    }
    // 以后端清洗后的值为准(白名单外键被丢弃)
    set({ values: res.data?.values ?? values });
  },
}));
