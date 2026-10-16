import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface ApiPreviewState {
  apiPreviewEnabled: boolean;
  setApiPreviewEnabled: (enabled: boolean) => void;
}

export const useApiPreviewStore = create<ApiPreviewState>()(
  persist(
    (set) => ({
      // 调试功能，默认关闭——开启后每次生成会先弹 API 预览窗拦截流程，不应影响正常用户
      apiPreviewEnabled: false,
      setApiPreviewEnabled: (enabled) => set({ apiPreviewEnabled: enabled }),
    }),
    {
      name: 'shotlib_api_preview_enabled',
      // v2：v1 时代默认值为 true 且已持久化到大量浏览器，迁移时统一重置为 false，
      // 需要调试的用户可通过全局悬浮按钮的眼睛开关重新开启
      version: 2,
      migrate: () => ({ apiPreviewEnabled: false }),
      partialize: (state) => ({ apiPreviewEnabled: state.apiPreviewEnabled }),
    },
  ),
);

/** 非 React 环境获取 preview 状态 */
export function getApiPreviewEnabled(): boolean {
  return useApiPreviewStore.getState().apiPreviewEnabled;
}

/** 非 React 环境设置 preview 状态 */
export function setApiPreviewEnabled(enabled: boolean): void {
  useApiPreviewStore.getState().setApiPreviewEnabled(enabled);
}
