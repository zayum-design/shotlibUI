import { create } from 'zustand';
import {
  fetchModelsApi,
  listSessionsApi,
  listProjectsApi,
  createProjectApi,
  renameProjectApi,
  deleteProjectApi,
  restoreProjectApi,
  purgeProjectApi,
  type ModelItem,
  type ProjectMeta,
} from '../api/generateApi';
import type { SessionMeta } from '../types';

/**
 * 项目级 store：管理"项目列表" + 当前项目（由 URL 注入）的会话列表 + 模型清单。
 * projectId 不再持久化到 localStorage，而是从路由 /create/generate/:projectId 读取。
 */
interface ProjectState {
  /** 当前项目ID（由 GeneratePage 从 URL 注入） */
  projectId: string | null;
  projects: ProjectMeta[];
  trashedProjects: ProjectMeta[];
  /** 当前项目的会话列表 */
  metas: SessionMeta[];
  trashedMetas: SessionMeta[];
  /** 图片模型清单（GET /api/creator/models 过滤 type=image） */
  imageModels: ModelItem[];
  /** 视频模型清单 */
  videoModels: ModelItem[];
  loadProjects: () => Promise<void>;
  loadTrashedProjects: () => Promise<void>;
  createProject: (name: string) => Promise<ProjectMeta>;
  renameProject: (id: string, name: string) => Promise<void>;
  deleteProject: (id: string) => Promise<void>;
  restoreProject: (id: string) => Promise<void>;
  purgeProject: (id: string) => Promise<void>;
  loadSessions: (pid: string) => Promise<void>;
  loadTrashedSessions: (pid: string) => Promise<void>;
  loadModels: () => Promise<void>;
  /** 由 Page 从 URL 注入当前 projectId */
  setProjectId: (pid: string) => void;
}

export const useGenerateProjectStore = create<ProjectState>((set, get) => ({
  projectId: null,
  projects: [],
  trashedProjects: [],
  metas: [],
  trashedMetas: [],
  imageModels: [],
  videoModels: [],

  loadProjects: async () => {
    try {
      const projects = await listProjectsApi();
      set({ projects });
    } catch (e) {
      console.error('[generateProjectStore] loadProjects failed:', e);
    }
  },

  loadTrashedProjects: async () => {
    try {
      const trashedProjects = await listProjectsApi('trashed');
      set({ trashedProjects });
    } catch (e) {
      console.error('[generateProjectStore] loadTrashedProjects failed:', e);
    }
  },

  createProject: async (name) => {
    const r = await createProjectApi(name);
    await get().loadProjects();
    const now = new Date().toISOString();
    return { id: r.id, name: r.name, sessionCount: 0, updatedAt: now, createdAt: now };
  },

  renameProject: async (id, name) => {
    await renameProjectApi(id, name);
    await get().loadProjects();
  },

  deleteProject: async (id) => {
    await deleteProjectApi(id);
    await get().loadProjects();
  },

  restoreProject: async (id) => {
    await restoreProjectApi(id);
    await get().loadProjects();
  },

  purgeProject: async (id) => {
    await purgeProjectApi(id);
    await get().loadProjects();
  },

  loadSessions: async (pid) => {
    try {
      const metas = await listSessionsApi(pid);
      set({ metas });
    } catch (e) {
      console.error('[generateProjectStore] loadSessions failed:', e);
    }
  },

  loadTrashedSessions: async (pid) => {
    try {
      const metas = await listSessionsApi(pid, 'trashed');
      set({ trashedMetas: metas });
    } catch (e) {
      console.error('[generateProjectStore] loadTrashedSessions failed:', e);
    }
  },

  loadModels: async () => {
    try {
      const { image, video } = await fetchModelsApi();
      set({ imageModels: image, videoModels: video });
    } catch (e) {
      console.error('[generateProjectStore] loadModels failed:', e);
    }
  },

  setProjectId: (pid) => set({ projectId: pid }),
}));
