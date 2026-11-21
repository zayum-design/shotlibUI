import { create } from 'zustand';
import type { Project, ProjectCategory, ProjectType, AspectRatio } from '../types/project';
import { projectSyncApi } from '../services/projectSync.service';
import { userStorage } from '../utils/userScopedStorage';
import { idbStorage } from '../utils/indexedDbStorage';

// 全局项目 ID 声明（供 music/novel 等非 workflow 模块使用）
// workflow 模块已迁移到 store 状态源，不再使用全局变量
declare global {
  interface Window {
    __shotlib_current_project_id?: string;
    __shotlib_current_episode_number?: number;
  }
}

/**
 * 清理项目在浏览器中的所有缓存数据（localStorage + IndexedDB）
 * 在项目删除时调用，防止已删除项目的数据残留在浏览器中
 */
async function cleanupProjectCache(projectId: string) {
  if (typeof window === 'undefined') return;

  // 需要清理的 key 片段（覆盖所有创作类型的缓存 key 模式）
  const keyFragments = [
    `shotlib_workflow_${projectId}`,
    `shotlib_episode_list_${projectId}`,
    `shotlib_instant_${projectId}`,
    `shotlib_music_${projectId}`,
    `shotlib_mv_${projectId}`,
    // 创意模块 step1 类型/主题选择缓存（短视频创意）
    `shotlib_creative_${projectId}`,
  ];

  // 1. 清理 localStorage（遍历所有 key，匹配项目 ID 相关的 key）
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && keyFragments.some((frag) => key.includes(frag))) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      localStorage.removeItem(key);
    }
    if (keysToRemove.length > 0) {
      console.log(`[projectStore] 清理 localStorage: ${keysToRemove.length} 条`);
    }
  } catch (e) {
    console.warn('[projectStore] 清理 localStorage 缓存失败:', e);
  }

  // 2. 清理 IndexedDB（遍历所有 key，匹配项目 ID 相关的 key）
  try {
    const { keys: idbKeys } = await import('idb-keyval');
    const allKeys = await idbKeys();
    const keysToRemove = allKeys.filter((key) => {
      if (typeof key !== 'string') return false;
      return keyFragments.some((frag) => key.includes(frag));
    }) as string[];
    for (const key of keysToRemove) {
      await idbStorage.removeItem(key);
    }
    if (keysToRemove.length > 0) {
      console.log(`[projectStore] 清理 IndexedDB: ${keysToRemove.length} 条`);
    }
  } catch (e) {
    console.warn('[projectStore] 清理 IndexedDB 缓存失败:', e);
  }

  console.log(`[projectStore] 已清理项目 ${projectId} 的浏览器缓存`);
}

/** 将后端项目记录映射为前端 Project */
function mapProject(p: any): Project {
  return {
    id: p.id,
    name: p.name,
    category: p.category as ProjectCategory,
    type: (p.type || 'script') as ProjectType,
    aspectRatio: (p.aspect_ratio || p.aspectRatio || '16:9') as AspectRatio,
    deletedAt: p.deleted_at,
    episodeCount: p.episode_count,
    totalDuration: p.total_duration,
    coverUrl: p.cover_url,
    description: p.description,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
  };
}

type ProjectState = {
  projects: Project[];
  trashedProjects: Project[];
  currentProjectId: string | null;
  isLoading: boolean;

  init: () => Promise<void>;
  createProject: (name: string, category: ProjectCategory, type: ProjectType, aspectRatio?: AspectRatio) => Promise<Project>;
  updateProject: (id: string, updates: Partial<Pick<Project, 'name' | 'aspectRatio'>>) => Promise<void>;
  deleteProject: (id: string) => Promise<void>;
  restoreProject: (id: string) => Promise<void>;
  purgeProject: (id: string) => Promise<void>;
  loadTrashedProjects: () => Promise<void>;
  setCurrentProject: (id: string | null) => void;
  getCurrentProject: () => Project | undefined;
};

export const useProjectStore = create<ProjectState>((set, get) => ({
  projects: [],
  trashedProjects: [],
  currentProjectId: null,
  isLoading: false,

  init: async () => {
    set({ isLoading: true });
    try {
      let allProjects: Project[] = [];

      const genericRes = await projectSyncApi.getProjects();
      if (genericRes.success) {
        const data = genericRes.data as any;
        const list = Array.isArray(data) ? data : data?.list || [];
        allProjects = allProjects.concat(list.map(mapProject));
      } else {
        console.warn('[projectStore] getProjects returned success=false:', (genericRes as any).message);
      }


      // 按 updatedAt 倒序排列
      allProjects.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

      set({ projects: allProjects, isLoading: false });
    } catch (e) {
      console.error('[projectStore] init failed:', e);
      set({ isLoading: false });
    }
  },

  createProject: async (name, category, type, aspectRatio = '16:9') => {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();

    // 乐观更新：先添加到本地
    const project: Project = {
      id,
      name,
      category,
      type,
      aspectRatio,
      createdAt: now,
      updatedAt: now,
    };

    if (typeof window !== 'undefined') {
      window.__shotlib_current_project_id = project.id;
    }

    set((state) => ({
      projects: [project, ...state.projects],
      currentProjectId: project.id,
    }));

    // 同步到后端
    try {
      if (category === 'music') {
        await projectSyncApi.createMusicProject({
          id,
          name,
          category,
          type,
          aspect_ratio: aspectRatio,
        });
      } else {
        await projectSyncApi.createProject({
          id,
          name,
          category,
          type,
          aspect_ratio: aspectRatio,
        });
      }

      // 项目创建成功后，自动创建第1个分集
      // drama 与 creative(短视频创意，单集成片) 共用同一分集机制，drama 行为不变
      if (category === 'drama' || category === 'creative') {
        try {
          const episodeRes = await projectSyncApi.createDramaEpisode({
            project_id: id,
            episode_number: 1,
            title: '第1集',
          });
          if (episodeRes.success && episodeRes.data?.id) {
            console.log(`[projectStore] 自动创建第1集成功: ${episodeRes.data.id}`);
            // 保存 episodeId 到缓存，供 WorkflowPage 使用。
            // ★ 必须用 userStorage（带用户前缀 sl_u{uid}_）：所有读取方
            //   （useEpisodeManager.getProjectEpisodeInfo / sync.load / sync.save）
            //   都用 userStorage 读同一个键名，此前这里写的是裸 localStorage
            //   → 写进了另一把钥匙，谁也读不到（死代码）。
            const key = `shotlib_episode_list_${id}`;
            const existing = (() => {
              try {
                const raw = userStorage.getItem(key);
                return raw ? JSON.parse(raw) : null;
              } catch { return null; }
            })();
            // 合并顺序：新建的 idMap 在前、既有映射在后（既有映射优先），
            // 避免 `...existing` 把刚建的第 1 集 id 用旧值覆盖掉
            userStorage.setItem(key, JSON.stringify({
              ...existing,
              episodes: Array.from(
                new Set<number>([1, ...((existing?.episodes as number[]) || [])]),
              ).sort((a, b) => a - b),
              currentEpisode: existing?.currentEpisode ?? 1,
              episodeIdMap: {
                1: episodeRes.data.id,
                ...((existing?.episodeIdMap as Record<string, string>) || {}),
              },
            }));
          }
        } catch (epErr) {
          console.error('[projectStore] 自动创建第1集失败:', epErr);
        }
      }

      return project;
    } catch (e) {
      console.error('[projectStore] createProject sync failed:', e);
      // 后端创建失败，回滚本地乐观更新
      set((state) => ({
        projects: state.projects.filter((p) => p.id !== id),
        currentProjectId: state.currentProjectId === id ? null : state.currentProjectId,
      }));
      if (typeof window !== 'undefined' && window.__shotlib_current_project_id === id) {
        window.__shotlib_current_project_id = undefined;
      }
      throw new Error('项目创建失败，请检查网络后重试');
    }
  },

  updateProject: async (id, updates) => {
    // 乐观更新本地
    set((state) => ({
      projects: state.projects.map((p) =>
        p.id === id ? { ...p, ...updates, updatedAt: new Date().toISOString() } : p
      ),
    }));

    // 同步到后端
    try {
      const project = get().projects.find((p) => p.id === id);
      if (project?.category === 'music') {
        await projectSyncApi.updateMusicProject(id, {
          name: updates.name,
          aspect_ratio: updates.aspectRatio,
        });
      } else {
        await projectSyncApi.updateProject(id, {
          name: updates.name,
          aspect_ratio: updates.aspectRatio,
        });
      }
    } catch (e) {
      console.error('[projectStore] updateProject sync failed:', e);
    }
  },

  deleteProject: async (id) => {
    const project = get().projects.find((p) => p.id === id);

    set((state) => {
      const newProjects = state.projects.filter((p) => p.id !== id);
      const newCurrentId = state.currentProjectId === id ? null : state.currentProjectId;
      return { projects: newProjects, currentProjectId: newCurrentId };
    });

    // 清理浏览器中的所有项目缓存数据（localStorage + IndexedDB）
    cleanupProjectCache(id).catch((e) => {
      console.warn('[projectStore] 清理项目缓存失败:', e);
    });

    // 同步到后端
    try {
      if (project?.category === 'music') {
        await projectSyncApi.deleteMusicProject(id);
      } else {
        await projectSyncApi.deleteProject(id);
      }
    } catch (e) {
      console.error('[projectStore] deleteProject sync failed:', e);
    }
  },

  loadTrashedProjects: async () => {
    try {
      const res = await projectSyncApi.getProjects('trashed');
      if (res.success) {
        const data = res.data as any;
        const list = Array.isArray(data) ? data : data?.list || [];
        set({ trashedProjects: list.map(mapProject) });
      } else {
        set({ trashedProjects: [] });
      }
    } catch (e) {
      console.error('[projectStore] loadTrashedProjects failed:', e);
      set({ trashedProjects: [] });
    }
  },

  restoreProject: async (id) => {
    try {
      await projectSyncApi.restoreProject(id);
      // 从回收站列表移除
      set((state) => ({
        trashedProjects: state.trashedProjects.filter((p) => p.id !== id),
      }));
      // 刷新 active 列表（恢复的项目应回到正常列表）
      await get().init();
    } catch (e) {
      console.error('[projectStore] restoreProject failed:', e);
      throw e;
    }
  },

  purgeProject: async (id) => {
    try {
      await projectSyncApi.purgeProject(id);
      set((state) => ({
        trashedProjects: state.trashedProjects.filter((p) => p.id !== id),
      }));
      // 清理浏览器中的项目缓存数据
      cleanupProjectCache(id).catch((e) => {
        console.warn('[projectStore] 清理项目缓存失败:', e);
      });
    } catch (e) {
      console.error('[projectStore] purgeProject failed:', e);
      throw e;
    }
  },

  setCurrentProject: (id) => {
    if (typeof window !== 'undefined') {
      // id 为 null 时清空全局标识(改回 undefined),避免 'default' 这种伪 id
      // 让其他模块的项目切换检测能够正确识别"无项目"状态,防止跨项目数据泄露
      window.__shotlib_current_project_id = id || undefined;
    }
    set({ currentProjectId: id });
  },

  getCurrentProject: () => {
    const state = get();
    return state.projects.find((p) => p.id === state.currentProjectId);
  },
}));
