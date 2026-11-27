/**
 * 项目创作锁状态 Store（PC web / pilot 共用）
 *
 * - 打开项目时 load(projectId) 拉取锁状态；被锁则两端编辑区只读。
 * - 写请求吃到后端 423 时由 api.ts 派发全局事件，这里同步切只读。
 * - TTL 到期后 isLocked() 自动返回 false，无需刷新页面。
 */
import { create } from "zustand";
import {
  projectEditLockApi,
  type ProjectEditLockStatus,
} from "../api/projectEditLockApi";

interface ProjectEditLockState {
  projectId: string | null;
  locked: boolean;
  expiresAt: number | null;
  message: string | null;

  load: (projectId: string) => Promise<void>;
  clear: () => void;
  isLocked: () => boolean;
}

export const useProjectEditLockStore = create<ProjectEditLockState>((set, get) => ({
  projectId: null,
  locked: false,
  expiresAt: null,
  message: null,

  load: async (projectId) => {
    set({ projectId });
    try {
      const res = await projectEditLockApi.getStatus(projectId);
      const data: ProjectEditLockStatus | undefined = res?.data;
      set({
        locked: !!data?.locked,
        expiresAt: data?.expiresAt ?? null,
        message: data?.locked
          ? "项目正在由 Skill 创作中，当前为只读；完成后会自动恢复编辑"
          : null,
      });
    } catch {
      set({ locked: false, expiresAt: null, message: null });
    }
  },

  clear: () => set({ projectId: null, locked: false, expiresAt: null, message: null }),

  isLocked: () => {
    const { locked, expiresAt } = get();
    if (!locked) return false;
    if (expiresAt && expiresAt <= Date.now()) {
      set({ locked: false, expiresAt: null, message: null });
      return false;
    }
    return true;
  },
}));

if (typeof window !== "undefined") {
  window.addEventListener("shotlib:project-edit-locked", (event) => {
    const detail = (event as CustomEvent<{ message?: string }>).detail;
    useProjectEditLockStore.setState({
      locked: true,
      message: detail?.message || "项目正在由 Skill 创作中，当前为只读",
    });
  });
}
