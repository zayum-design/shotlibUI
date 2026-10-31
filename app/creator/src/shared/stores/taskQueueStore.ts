import { create } from 'zustand';
import {
  createLlmTask,
  updateLlmTask,
  deleteLlmTask,
  clearCompletedLlmTasks,
  clearAllLlmTasks,
  queryLlmTasks,
  type LlmTask,
} from '../api/taskHistoryApi';
import { useProjectStore } from './projectStore';
import { loggedFetch, getMemberTokenFromCookie } from '../config/api';
import { userStorage } from '../utils/userScopedStorage';

const STORAGE_KEY = 'shotlib_task_queue';
const MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 小时后清理已完成/失败任务

/**
 * 模型显示短名:去掉厂商/品牌前缀,让任务历史标签可区分同族变体。
 * 例:「[ShotLib] MiniMax H3 参考生视频 优化版」→「参考生视频 优化版」。
 * 仅做前缀剥离,不维护映射表——名称仍以 model.json 为唯一事实源,避免词表漂移。
 */
export function shortModelLabel(name: string): string {
  const stripped = name
    .replace(/^\[[^\]]*\]\s*/, '') // [ShotLib] 之类方括号前缀
    .replace(/^(MiniMax H3|Qwen[- ]?Image)\s*/i, '') // 品牌名前缀
    .trim();
  return stripped || name;
}

/** 将后端 LlmTask 转换为前端 TaskEntry */
function backendTaskToEntry(task: LlmTask): TaskEntry {  const createdAt = new Date(task.created_at).getTime();
  const updatedAt = new Date(task.updated_at).getTime();

  // 从 response_data 和 resource_urls 构造 result
  const result: Record<string, unknown> = { ...(task.response_data || {}) };
  if (task.resource_urls && task.resource_urls.length > 0) {
    result._resourceUrls = task.resource_urls;
  }

  // 页面刷新后，后端的 running/polling 任务实际上已不可恢复，标记为 failed
  // 避免 stale 的 running 任务导致前端按钮永久禁用。
  // 细分:带 jobId/videoJobId/videoTaskId 的保留 failed(recoverInterruptedTasks
  // 可凭 ID 查 Bull/远端续跑);无任务ID 的(取消时未落库 ID/早期中断)映射为 cancelled——
  // 它们永远无法恢复,展示成失败只会每次刷新都制造「任务中断」噪音残留
  let status = task.status;
  let error = task.error_message || undefined;
  if (status === 'running' || status === 'polling') {
    const req = (task.request_data || {}) as Record<string, unknown>;
    const hasRecoverableId = !!(
      req.jobId ||
      req.videoJobId ||
      req.videoTaskId ||
      req.taskId
    );
    if (hasRecoverableId) {
      status = 'failed';
      error = '页面刷新，任务中断';
      console.log(`[backendTaskToEntry] 后端行#${task.id} ${task.task_type} running→failed(带任务ID,可恢复续跑)`);
    } else {
      status = 'cancelled';
      error = '页面刷新前中断（无任务ID，不可恢复）';
      console.log(`[backendTaskToEntry] 后端行#${task.id} ${task.task_type} ${task.status}→cancelled(无任务ID,不可恢复,不再显示中断失败)`);
    }
  }

  return {
    id: `backend-${task.id}`,
    type: task.task_type as TaskType,
    name: task.task_name || task.task_type,
    status,
    createdAt: Number.isNaN(createdAt) ? Date.now() : createdAt,
    updatedAt: Number.isNaN(updatedAt) ? Date.now() : updatedAt,
    pollCount: 0,
    prompt: task.prompt || undefined,
    result: Object.keys(result).length > 0 ? result : undefined,
    error,
    // 后端落库的 model_id 映射回 modelVariant——否则刷新恢复的历史条目丢失模型标签
    modelVariant: task.model_id || undefined,
    metadata: {
      backendId: task.id,
      projectId: task.project_id || undefined,
      subId: task.sub_id || undefined,
      projectType: task.project_type,
      ...(task.request_data || {}),
    },
  };
}

/** 从 result 中提取资源 URL 列表 */
function extractResourceUrls(result: unknown): string[] {
  if (!result || typeof result !== 'object') return [];
  const r = result as Record<string, unknown>;

  // 优先使用已有的 _resourceUrls
  if (Array.isArray(r._resourceUrls) && r._resourceUrls.length > 0) {
    return r._resourceUrls as string[];
  }

  const urls: string[] = [];
  if (Array.isArray(r.portraitImages) && r.portraitImages.length > 0) {
    urls.push(...(r.portraitImages as any[]).map((img) => img.imageUrl || img).filter(Boolean));
  }
  if (Array.isArray(r.imageUrls)) urls.push(...(r.imageUrls as string[]));
  if (typeof r.imageUrl === 'string' && r.imageUrl) urls.push(r.imageUrl);
  if (typeof r.url === 'string' && r.url) urls.push(r.url);
  if (Array.isArray(r.videoUrls)) urls.push(...(r.videoUrls as string[]));
  if (typeof r.videoUrl === 'string' && r.videoUrl) urls.push(r.videoUrl);
  if (Array.isArray(r.audioUrls)) urls.push(...(r.audioUrls as string[]));
  if (typeof r.audioUrl === 'string' && r.audioUrl) urls.push(r.audioUrl);

  return urls.filter(Boolean);
}

/** 从 localStorage 恢复任务列表（经 userStorage 按用户隔离，避免换账号后读到其他用户的任务） */
function loadPersistedTasks(): TaskEntry[] {
  try {
    const raw = userStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: TaskEntry[] = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    const now = Date.now();
    // 批量队列预创建的「排队中」条目：其队列仍以 running 状态持久化在 localStorage
    // （刷新后由 resumeBatchVideoQueueIfNeeded 确认续跑）时，条目保持 pending 交由队列结算，
    // 不能按旧语义「pending 无执行上下文」误标失败——否则恢复时抽屉堆满"排队任务取消"假失败
    const batchEntryIds = new Set<string>();
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith('shotlib:batch-video-queue:')) continue;
        const q = JSON.parse(localStorage.getItem(key) || 'null');
        if (q?.v === 1 && q.status === 'running' && q.taskEntryIds) {
          for (const id of Object.values(q.taskEntryIds)) {
            if (typeof id === 'string') batchEntryIds.add(id);
          }
        }
      }
    } catch {}
    return parsed
      .filter((t) => {
        // 过期清理：已完成/失败超 24h 丢弃（仅清理无后端 ID 的本地任务）
        if (
          (t.status === 'completed' || t.status === 'failed') &&
          now - t.updatedAt > MAX_AGE_MS &&
          !t.metadata?.backendId
        ) {
          return false;
        }
        return true;
      })
      .map((t) => {
        // 刷新后 running/polling 中断，标记为失败
        if (t.status === 'running' || t.status === 'polling') {
          return { ...t, status: 'failed' as TaskStatus, error: '页面刷新，任务中断', updatedAt: now };
        }
        // 刷新后 pending 也标记为失败（无执行上下文）；
        // 例外：仍属 running 批量队列的排队条目——队列恢复续跑后会接管结算
        if (t.status === 'pending' && !batchEntryIds.has(t.id)) {
          return { ...t, status: 'failed' as TaskStatus, error: '页面刷新，排队任务取消', updatedAt: now };
        }
        return t;
      });
  } catch {
    return [];
  } finally {
    // 排障追踪：每次从 localStorage 恢复任务条目后，打印携带 videoTaskId 的条目
    // （导入「不载入视频」复活问题：残留条目从哪个标签页写回，看这里的 episodeIds）
    try {
      const raw = userStorage.getItem(STORAGE_KEY);
      if (raw) {
        const list = JSON.parse(raw) as TaskEntry[];
        const withTaskId = (list || []).filter((t) => t.type === 'episode-video' && t.metadata?.videoTaskId);
        if (withTaskId.length > 0) {
          // eslint-disable-next-line no-console
          console.warn(`[LOAD-TRACE] 任务条目持久化层含 videoTaskId 的条目 ${withTaskId.length} 条:`, withTaskId.map((t) => `${t.name} ep=${String(t.metadata?.episodeId || t.metadata?.subId || '?').slice(0, 8)} taskId=${String(t.metadata?.videoTaskId).slice(0, 8)} status=${t.status} err=${t.error || '-'}`));
        }
      }
    } catch { /* 追踪失败忽略 */ }
  }
}

/** 保存任务到 localStorage（经 userStorage 按用户隔离） */
function saveTasksToLocalStorage(tasks: TaskEntry[]) {
  try {
    userStorage.setItem(STORAGE_KEY, JSON.stringify(tasks));
  } catch {}
}

export type TaskType =
  | 'script-generate'
  | 'script-parse'
  | 'script-review'
  | 'asset-review'
  | 'episode-review'
  | 'character-avatar'
  | 'character-views'
  | 'character-fullbody'
  | 'character-portrait'
  | 'character-expand'
  | 'scene-image'
  | 'prop-image'
  | 'episode-generate'
  | 'episode-shots-regeneration'
  | 'episode-video'
  | 'minimaxh3-ir'
  | 'first-frame'
  | 'last-frame'
  | 'frame-expand'
  | 'shot-reference'
  | 'shot-generation'
  | 'music-generate'
  | 'lyrics-generate'
  | 'mv2-script'
  | 'mv2-asset-prompts'
  | 'mv2-analyze-lyrics'
  | 'mv2-avatar'
  | 'mv2-portrait'
  | 'mv2-views'
  | 'mv2-scene'
  | 'mv2-shot'
  | 'mv2-video'
  | 'voice-design'
  | 'dialogue-audio'
  | 'project-save'
  | 'ad2-brief'
  | 'ad2-analyze'
  | 'ad2-image'
  | 'ad2-video'
  | 'generate-image'
  | 'generate-video'
  | 'canvas-image'
  | 'canvas-text'
  | 'canvas-video'
  | 'canvas-audio';

export type TaskStatus = 'pending' | 'running' | 'polling' | 'completed' | 'failed' | 'cancelled';

export interface TaskEntry {
  id: string;
  type: TaskType;
  name: string; // 任务名称，如"生成剧本: xxx"
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
  progress?: number; // 0-100
  pollCount: number; // 轮询次数
  result?: unknown;
  error?: string;
  metadata?: Record<string, unknown>; // 额外信息，如 jobId, episodeId 等
  modelVariant?: string; // 模型 variant ID，用于并发控制
  prompt?: string; // 生成提示词
}

interface TaskQueueState {
  tasks: TaskEntry[];
  isTaskPanelOpen: boolean;
  isUserTaskPanelOpen: boolean;
  /**
   * 后端历史任务载入状态：刷新后本地任务立即恢复，但后端历史任务需异步拉取，
   * 期间任务抽屉据此显示「正在载入」提示，避免用户误以为任务丢失
   */
  historyLoading: boolean;
  /** 后端历史任务是否已完成首次载入（无论成功与否） */
  historyLoaded: boolean;
  /** 视频任务重试回调（由具体页面注册，例如即时创作页/短剧工作流页） */
  retryVideoTaskHandler?: (task: TaskEntry) => void | Promise<void>;
  /** H3 Context-IR 优化任务重试回调（由短剧工作流注册）：失败 IR 条目的「重试」按钮 */
  retryIrTaskHandler?: (task: TaskEntry) => void | Promise<void>;
  /** 图片任务重试回调（由短剧工作流注册）：失败图片条目的「重试」按钮(优先续轮询取回,不重复计费) */
  retryImageTaskHandler?: (task: TaskEntry) => void | Promise<void>;
  /** 批量生成队列「跳过」回调（由短剧工作流注册）：运行中视频条目跳过并继续下一任务 */
  skipVideoTaskHandler?: (task: TaskEntry) => void | Promise<void>;
  /** 模型 id → 显示短名 的注册表（各模块 loadModels 时注册；未命中回退原始 id） */
  modelNameMap: Record<string, string>;

  // Actions
  addTask: (task: Omit<TaskEntry, 'id' | 'createdAt' | 'updatedAt' | 'pollCount'>) => string;
  updateTask: (id: string, updates: Partial<Omit<TaskEntry, 'id' | 'createdAt'>>) => void;
  completeTask: (id: string, result?: unknown, durationMs?: number) => void;
  failTask: (id: string, error: string, durationMs?: number) => void;
  removeTask: (id: string) => void;
  /** 取消队列中尚未提交模型的任务（pending 或并发守卫排队中）；返回是否取消成功 */
  cancelTask: (id: string) => Promise<{ success: boolean; message: string }>;
  clearCompleted: () => void;
  clearAll: () => void;
  incrementPollCount: (id: string) => void;
  toggleTaskPanel: () => void;
  setTaskPanelOpen: (open: boolean) => void;
  setUserTaskPanelOpen: (open: boolean) => void;
  setRetryVideoTaskHandler: (handler?: (task: TaskEntry) => void | Promise<void>) => void;
  setRetryIrTaskHandler: (handler?: (task: TaskEntry) => void | Promise<void>) => void;
  setRetryImageTaskHandler: (handler?: (task: TaskEntry) => void | Promise<void>) => void;
  setSkipVideoTaskHandler: (handler?: (task: TaskEntry) => void | Promise<void>) => void;
  /** 注册模型显示名（合并式，多模块可先后注册；同名 id 后注册覆盖） */
  registerModelNames: (entries: Array<{ id: string; name?: string }>) => void;
}

/** 根据任务类型推断项目类型 */
function inferProjectType(type: TaskType): string {
  if (type.startsWith('drama-')) return 'drama';
  if (type.startsWith('music-') || type === 'lyrics-generate') return 'music';
  if (type.startsWith('mv2-')) return 'mv2';
  if (type.startsWith('novel-')) return 'novel';
  if (type.startsWith('canvas-')) return 'infinite-canvas';
  // drama 核心类型（不以 drama- 开头但属于 drama 项目）
  if (
    type === 'script-generate' || type === 'script-parse' || type === 'script-review' || type === 'asset-review' || type === 'episode-review' ||
    type.startsWith('character-') || type.startsWith('scene-') ||
    type.startsWith('episode-') || type.startsWith('shot-') ||
    type === 'first-frame' || type === 'last-frame' || type === 'frame-expand' ||
    type === 'voice-design' || type === 'dialogue-audio'
  ) return 'drama';
  return 'unknown';
}

export const useTaskQueueStore = create<TaskQueueState>((set, get) => ({
  tasks: loadPersistedTasks(),
  modelNameMap: {},
  isTaskPanelOpen: false,
  isUserTaskPanelOpen: false,
  historyLoading: false,
  historyLoaded: false,

  addTask: (task) => {
    const id = `${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
    const now = Date.now();
    const newTask: TaskEntry = {
      ...task,
      id,
      createdAt: now,
      updatedAt: now,
      pollCount: 0,
    };
    set((state) => ({ tasks: [...state.tasks, newTask] }));

    // 异步保存到后端，失败不影响前端状态
    const meta = newTask.metadata || {};

    // 自动获取 projectId：优先使用 metadata 中传入的，否则从全局变量或 projectStore 获取
    let projectId = meta.projectId as string | undefined;
    if (!projectId && typeof window !== 'undefined') {
      const winPid = (window as any).__shotlib_current_project_id;
      if (winPid && winPid !== 'default') {
        projectId = winPid;
      }
    }
    if (!projectId) {
      try {
        projectId = useProjectStore.getState().currentProjectId || undefined;
      } catch {
        // projectStore 未加载时忽略
      }
    }

    // 瞬时 UI 任务（如 project-save）不需要持久化到后端
    if (newTask.type !== 'project-save') {
      const requestData: Record<string, unknown> = {
        prompt: newTask.prompt,
        modelVariant: newTask.modelVariant,
        ...meta,
      };
      createLlmTask({
        project_type: (meta.projectType as string) || inferProjectType(newTask.type),
        project_id: projectId,
        sub_id: meta.subId as string | undefined,
        task_type: newTask.type,
        task_name: newTask.name,
        prompt: newTask.prompt,
        request_data: requestData,
        model_id: newTask.modelVariant,
      })
        .then((backendTask) => {
          if (backendTask) {
            set((state) => ({
              tasks: state.tasks.map((t) =>
                t.id === id
                  ? { ...t, metadata: { ...t.metadata, backendId: backendTask.id } }
                  : t
              ),
            }));
            // IR cached/skipped 可能在建单返回前已结算:补写快速终态,防后端历史残留 running。
            // 仅限 IR,其他任务类型的建单/恢复行为不变;若用户已重新发起,最新 running 不回写旧终态。
            const latest = get().tasks.find((t) => t.id === id);
            if (
              newTask.type === 'minimaxh3-ir' &&
              latest &&
              ['completed', 'failed', 'cancelled'].includes(latest.status)
            ) {
              const status = latest.status as 'completed' | 'failed' | 'cancelled';
              updateLlmTask(backendTask.id, {
                status,
                response_data:
                  status === 'completed' && typeof latest.result === 'object' && latest.result !== null
                    ? (latest.result as Record<string, unknown>)
                    : undefined,
                error_message: latest.error,
              })
                .then(() => {
                  console.log(`[addTask] IR快速终态补写完成 taskId=${id} backendId=${backendTask.id} status=${status}`);
                })
                .catch((e) => {
                  console.warn(`[addTask] IR快速终态补写失败 backendId=${backendTask.id}: ${e?.message}`);
                });
            }
          }
        })
        .catch(() => {
          // 静默处理，不阻塞前端任务
        });
    }

    return id;
  },

  updateTask: (id, updates) => {
    // 防御性合并:episode-video 条目的 metadata.episodeId 若被调用方以「陈旧快照 spread 出空
    // metadata」的方式整体替换(双任务根因:batchVideoQueue 衍生分支曾用 addTask 前的旧 tq.tasks
    // find 新条目失败,spread undefined 得 {stage}),此处自动改为浅合并,保住 episodeId 等关键字段
    if (updates.metadata) {
      const before = get().tasks.find((t) => t.id === id);
      if (
        before?.type === 'episode-video' &&
        before.metadata?.episodeId &&
        !(updates.metadata as Record<string, unknown>).episodeId
      ) {
        updates = { ...updates, metadata: { ...before.metadata, ...updates.metadata } };
      }
    }
    set((state) => ({
      tasks: state.tasks.map((t) =>
        t.id === id ? { ...t, ...updates, updatedAt: Date.now() } : t
      ),
    }));
    // 置 cancelled 时同步后端(与 cancelTask/completeTask/failTask 的回写通道对齐):
    // 后端 processor 不回写 llm_tasks,若只改本地,停止批量后行停留 running,
    // 刷新后被 backendTaskToEntry 载入成「页面刷新,任务中断」失败残留
    if (updates.status === 'cancelled') {
      const task = get().tasks.find((t) => t.id === id);
      const backendId = task?.metadata?.backendId as number | undefined;
      if (backendId) {
        console.log(`[updateTask] cancelled 落库 ${task?.name}(backendId=${backendId}) → 后端行 running→cancelled`);
        updateLlmTask(backendId, {
          status: 'cancelled',
          error_message: typeof updates.error === 'string' ? updates.error : '已手动取消',
        }).catch((e) => {
          console.warn(`[updateTask] cancelled 落库失败(backendId=${backendId},忽略): ${e?.message}`);
        });
      } else {
        console.log(`[updateTask] cancelled ${task?.name} 无 backendId(条目尚未落库),仅本地生效`);
      }
    }
  },

  completeTask: (id, result, durationMs) => {
    set((state) => ({
      tasks: state.tasks.map((t) =>
        t.id === id
          ? { ...t, status: 'completed' as TaskStatus, result, updatedAt: Date.now(), progress: 100 }
          : t
      ),
    }));

    const task = get().tasks.find((t) => t.id === id);
    const backendId = task?.metadata?.backendId as number | undefined;
    if (backendId) {
      const resourceUrls = extractResourceUrls(result);
      updateLlmTask(backendId, {
        status: 'completed',
        response_data: typeof result === 'object' && result !== null ? (result as Record<string, unknown>) : undefined,
        ...(resourceUrls.length > 0 ? { resource_urls: resourceUrls } : {}),
        ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
      }).catch(() => {});
    }
  },

  failTask: (id, error, durationMs) => {
    set((state) => ({
      tasks: state.tasks.map((t) =>
        t.id === id
          ? { ...t, status: 'failed' as TaskStatus, error, updatedAt: Date.now() }
          : t
      ),
    }));

    const task = get().tasks.find((t) => t.id === id);
    const backendId = task?.metadata?.backendId as number | undefined;
    if (backendId) {
      updateLlmTask(backendId, {
        status: 'failed',
        error_message: error,
        ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
      }).catch(() => {});
    }
  },

  removeTask: (id) => {
    const task = get().tasks.find((t) => t.id === id);
    const backendId = task?.metadata?.backendId as number | undefined;

    set((state) => ({
      tasks: state.tasks.filter((t) => t.id !== id),
    }));

    // 调用后端软删除
    if (backendId) {
      deleteLlmTask(backendId).catch(() => {});
    }
  },

  cancelTask: async (id) => {
    const task = get().tasks.find((t) => t.id === id);
    if (!task) return { success: false, message: '任务不存在' };

    // 仅允许取消「未提交模型」的任务：pending（未开始）或并发守卫排队中（queued）
    const queueInfo = task.metadata?.queue as { state?: string } | undefined;
    const isCancellable =
      task.status === 'pending' || queueInfo?.state === 'queued';
    if (!isCancellable) {
      return { success: false, message: '任务已开始生成，无法取消' };
    }

    // Bull jobId：视频任务存 videoJobId，其他异步任务存 jobId
    const jobId = (task.metadata?.videoJobId || task.metadata?.jobId) as
      | string
      | undefined;
    if (jobId) {
      try {
        const resp = await loggedFetch(`/api/creator/queue/job/${jobId}/cancel`, {
          method: 'POST',
          source: 'api-request',
        });
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          // 400/404 = 后端任务已结束/不存在(典型:页面刷新恢复出来的陈旧条目)——
          // 视为已终结,落穿到下方本地置 cancelled + 落库,把「已结束」当失败
          // 弹错会让条目状态永远得不到同步,恢复循环里反复出现(任务错乱,2026-10-20)
          if (resp.status !== 400 && resp.status !== 404) {
            return {
              success: false,
              message: json?.message || '任务已开始生成，无法取消',
            };
          }
          console.info(
            `[cancelTask] 后端任务已结束/不存在(${resp.status}),本地同步置 cancelled: taskId=${id} jobId=${jobId}`,
          );
        }
      } catch {
        return { success: false, message: '取消请求失败，请稍后重试' };
      }
    }

    // 本地标记取消：轮询循环以 status !== 'polling' 为终止条件，自动停止
    set((state) => ({
      tasks: state.tasks.map((t) =>
        t.id === id
          ? { ...t, status: 'cancelled' as TaskStatus, updatedAt: Date.now() }
          : t,
      ),
    }));

    // 同步后端任务历史状态（与 completeTask/failTask 同一通道）
    const backendId = task.metadata?.backendId as number | undefined;
    if (backendId) {
      updateLlmTask(backendId, { status: 'cancelled' }).catch(() => {});
    }

    return { success: true, message: '任务已取消' };
  },

  clearCompleted: () => {
    const completedBackendIds = get()
      .tasks.filter((t) => t.status === 'completed')
      .map((t) => t.metadata?.backendId as number)
      .filter(Boolean);

    set((state) => ({
      tasks: state.tasks.filter((t) => t.status !== 'completed'),
    }));

    // 调用后端批量软删除
    if (completedBackendIds.length > 0) {
      clearCompletedLlmTasks().catch(() => {});
    }
  },

  clearAll: () => {
    const hasBackendTasks = get().tasks.some((t) => t.metadata?.backendId);
    set({ tasks: [] });

    // 调用后端批量软删除
    if (hasBackendTasks) {
      clearAllLlmTasks().catch(() => {});
    }
  },

  incrementPollCount: (id) => {
    set((state) => ({
      tasks: state.tasks.map((t) =>
        t.id === id
          ? { ...t, pollCount: t.pollCount + 1, updatedAt: Date.now(), status: 'polling' as TaskStatus }
          : t
      ),
    }));
  },

  toggleTaskPanel: () => {
    set((state) => ({ isTaskPanelOpen: !state.isTaskPanelOpen }));
  },

  setTaskPanelOpen: (open) => {
    set({ isTaskPanelOpen: open });
  },

  setUserTaskPanelOpen: (open) => {
    set({ isUserTaskPanelOpen: open });
  },

  setRetryVideoTaskHandler: (handler) => {
    set({ retryVideoTaskHandler: handler });
  },

  setRetryIrTaskHandler: (handler) => {
    set({ retryIrTaskHandler: handler });
  },

  setRetryImageTaskHandler: (handler) => {
    set({ retryImageTaskHandler: handler });
  },

  setSkipVideoTaskHandler: (handler) => {
    set({ skipVideoTaskHandler: handler });
  },

  registerModelNames: (entries) => {
    if (!Array.isArray(entries) || entries.length === 0) return;
    const additions: Record<string, string> = {};
    for (const m of entries) {
      if (m?.id && m?.name) additions[m.id] = shortModelLabel(m.name);
    }
    if (Object.keys(additions).length === 0) return;
    set({ modelNameMap: { ...get().modelNameMap, ...additions } });
  },
}));

// 每次 tasks 变化自动持久化到 localStorage
useTaskQueueStore.subscribe((state) => {
  saveTasksToLocalStorage(state.tasks);
});

// ===== fixes-20261024-1 dev 诊断埋点 =====
// 定位「Maximum update depth exceeded」:IR 条目在途结算轮询(每 3s 一拍写 tasks)期间
// 页面崩溃,批量场景同样中招。记录 tasks 连续变更链——相邻两次变更间隔 <100ms 记为同一段
// 突发并逐条打调用栈首行(来源函数),单段突发 ≥25 条即高度疑似同步渲染环路,整段输出到
// 控制台;崩后可在控制台执行 __tqTrace() 取最后一段链路。定位收敛后本段可整段移除。
const TQ_TRACE_BURST_LIMIT = 40;
let tqTraceSeq = 0;
let tqTraceBurst: Array<{ n: number; stack: string; at: number }> = [];
let tqTraceLastAt = 0;
if (import.meta.env.DEV) {
  (window as any).__tqTrace = () => tqTraceBurst;
  useTaskQueueStore.subscribe((state, prev) => {
    if (state.tasks === prev.tasks) return;
    const now = Date.now();
    if (now - tqTraceLastAt > 100) tqTraceBurst = [];
    tqTraceLastAt = now;
    tqTraceBurst.push({
      n: ++tqTraceSeq,
      stack: (new Error().stack || '').split('\n').slice(2, 6).join(' <- '),
      at: now,
    });
    if (tqTraceBurst.length <= TQ_TRACE_BURST_LIMIT) {
      const last = tqTraceBurst[tqTraceBurst.length - 1];
      console.log(`[tqTrace] #${last.n} burst=${tqTraceBurst.length} ${last.stack}`);
    }
    if (tqTraceBurst.length === 25) {
      console.error('[tqTrace] ⚠️ 单段突发已 25 条,疑似同步渲染环路,链路:', tqTraceBurst);
    }
  });
}

/** 页面加载后尝试从后端恢复中断的任务 */
async function recoverInterruptedTasks() {
  const state = useTaskQueueStore.getState();
  const interruptedTasks = state.tasks.filter(
    (t) =>
      t.status === 'failed' &&
      t.error === '页面刷新，任务中断' &&
      (t.metadata?.jobId || t.metadata?.videoJobId),
  );

  if (interruptedTasks.length === 0) return;

  for (const task of interruptedTasks) {
    const jobId = (task.metadata!.jobId || task.metadata!.videoJobId) as string;
    const isVideoJob = !!task.metadata?.videoJobId && !task.metadata?.jobId;
    try {
      // 修复：统一使用与 resumeBullVideoPolling / aiJobApi 相同的队列端点
      const resp = await loggedFetch(`/api/creator/queue/job/${jobId}`, {
        source: 'api-request',
      });
      const json = await resp.json();

      const jobData = json?.data?.data || json?.data;
      const jobState = jobData?.state;
      console.log(`[recoverInterruptedTasks] ${task.name} jobId=${jobId.slice(0, 8)}… 后端状态=${jobState || '(未知)'} → ${jobState === 'completed' ? '完成结算' : jobState === 'failed' ? '失败结算' : jobState ? '恢复轮询' : '保持failed'}`);

      if (jobState === 'completed') {
        const result = jobData?.result?.data;
        if (isVideoJob && result?.taskId) {
          // 视频 Bull 任务完成，拿到 videoTaskId，继续交给 checkPendingVideoTasks 处理
          useTaskQueueStore.getState().updateTask(task.id, {
            status: 'polling',
            error: undefined,
            metadata: { ...task.metadata, videoTaskId: result.taskId },
          });
        } else {
          useTaskQueueStore.getState().completeTask(task.id, jobData?.result);
        }
      } else if (jobState === 'failed') {
        useTaskQueueStore.getState().updateTask(task.id, {
          status: 'failed',
          error: jobData?.failedReason || '后端任务执行失败',
        });
      } else if (jobState === 'active' || jobState === 'waiting' || jobState === 'delayed') {
        // 任务仍在后端队列中，恢复为 polling 状态
        // 视频任务的后续轮询由 checkPendingVideoTasks 接管
        useTaskQueueStore.getState().updateTask(task.id, {
          status: 'polling',
          error: undefined,
        });
      }
      // 其他状态（如不存在）保持 failed
    } catch {
      // 网络错误则保持 failed 状态，不做变更
    }
  }
}

// store 初始化后延迟执行恢复（仅在已登录时执行，避免未登录请求 401）
setTimeout(() => {
  if (getMemberTokenFromCookie()) {
    recoverInterruptedTasks();
  }
}, 500);

/** 后端历史任务载入中守卫：init 定时器/登录监听/用户切换等多入口可能并发触发，去重防重复请求 */
let loadingBackendTasks = false;
/** 本会话是否已对历史任务加载失败做过一次重试（防无限重试） */
let backendTasksRetried = false;

/** 从后端加载历史任务并合并到本地 */
async function loadBackendTasks() {
  // 未登录时直接跳过，避免产生 401 噪音
  if (!getMemberTokenFromCookie()) return;
  if (loadingBackendTasks) return;

  loadingBackendTasks = true;
  useTaskQueueStore.setState({ historyLoading: true });
  try {
    const result = await queryLlmTasks({ limit: 100 });
    if (!result.success || result.data.length === 0) return;

    const state = useTaskQueueStore.getState();
    const existingBackendIds = new Set(
      state.tasks
        .map((t) => t.metadata?.backendId as number | undefined)
        .filter((id): id is number => typeof id === 'number')
    );

    const newEntries = result.data
      .filter((bt) => !existingBackendIds.has(bt.id))
      // 过滤瞬时任务类型（project-save 等不应持久化的 UI 任务）
      .filter((bt) => bt.task_type !== 'project-save')
      .map(backendTaskToEntry);

    // 排障追踪：后端历史合并进来的 episode-video 条目（含 videoTaskId 的打印）
    {
      const withTaskId = newEntries.filter((t) => t.type === 'episode-video' && (t.metadata?.videoTaskId || t.metadata?.videoJobId || t.metadata?.jobId));
      if (withTaskId.length > 0) {
        // eslint-disable-next-line no-console
        console.warn(`[LOAD-TRACE] 后端历史合并 episode-video 条目 ${newEntries.filter((t) => t.type === 'episode-video').length} 条（其中带任务ID ${withTaskId.length} 条）:`, withTaskId.map((t) => `${t.name} status=${t.status} taskId=${String(t.metadata?.videoTaskId || '').slice(0, 8) || '-'}`));
      }
    }

    if (newEntries.length > 0) {
      useTaskQueueStore.setState((s) => ({
        tasks: [...s.tasks, ...newEntries].sort((a, b) => b.createdAt - a.createdAt),
      }));
    }
  } catch {
    // 后端加载失败不影响本地使用；重启窗口（空 502）等瞬态失败 5s 后重试一次，
    // 避免任务历史"无缘无故不载入"（防无限重试：仅一次）
    if (!backendTasksRetried) {
      backendTasksRetried = true;
      setTimeout(() => { void loadBackendTasks(); }, 5000);
    }
  } finally {
    loadingBackendTasks = false;
    useTaskQueueStore.setState({ historyLoading: false, historyLoaded: true });
  }
}

// store 初始化后延迟加载后端历史任务（仅在已登录时执行）
setTimeout(() => {
  if (getMemberTokenFromCookie()) {
    loadBackendTasks();
  }
}, 800);

// 监听用户登录事件：登录成功后重新拉取后端历史任务（避免未登录时的 401 噪音）
let prevAuthenticated = !!getMemberTokenFromCookie();
setInterval(() => {
  const currentAuthenticated = !!getMemberTokenFromCookie();
  if (currentAuthenticated && !prevAuthenticated) {
    // 从未登录变为登录，触发加载
    recoverInterruptedTasks();
    loadBackendTasks();
  }
  prevAuthenticated = currentAuthenticated;
}, 1000);

// 用户 ID 就绪/切换时，按当前用户前缀重新加载本地持久化任务。
// store 模块初始化时 authStore 的 userIdResolver 可能尚未注册（读到 guest 前缀），
// 或同浏览器刚切换过账号——两种情况下都要以「当前用户」为准重新水合，防止读到他人任务。
let prevScopeUserId: number | null | undefined = undefined;
setInterval(() => {
  // 延迟 import 避免与 authStore 的潜在循环依赖
  void import('./authStore').then(({ useAuthStore }) => {
    const uid = useAuthStore.getState().member?.id ?? null;
    if (uid === prevScopeUserId) return;
    prevScopeUserId = uid;
    if (uid == null) return;
    // 用当前用户的持久化数据覆盖内存中的任务列表（guest/旧用户数据不可信）
    useTaskQueueStore.setState({ tasks: loadPersistedTasks() });
    recoverInterruptedTasks();
    loadBackendTasks();
  });
}, 1000);

// 便捷 hook：获取活跃任务数量
export const useActiveTaskCount = () =>
  useTaskQueueStore((state) => state.tasks.filter((t) => t.status === 'pending' || t.status === 'running' || t.status === 'polling').length);

/** 获取指定 variant 正在运行/轮询中的任务数（并发占用） */
export function getRunningCountByVariant(variantId: string): number {
  return useTaskQueueStore.getState().tasks.filter(
    (t) => t.modelVariant === variantId && (t.status === 'running' || t.status === 'polling'),
  ).length;
}

/** 检查 variant 是否还能提交新任务 */
export function canSubmitForVariant(variantId: string, maxConcurrency: number): boolean {
  return getRunningCountByVariant(variantId) < maxConcurrency;
}

/** 获取指定 variant 的活跃任务数 */
export const useVariantActiveCount = (variantId: string) =>
  useTaskQueueStore((state) =>
    state.tasks.filter(
      (t) => t.modelVariant === variantId && (t.status === 'pending' || t.status === 'running' || t.status === 'polling'),
    ).length,
  );
