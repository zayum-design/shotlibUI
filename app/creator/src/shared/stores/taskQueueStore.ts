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
import { loggedFetch } from '../config/api';
import { userStorage } from '../utils/userScopedStorage';
import { workerSleep } from '../utils/workerTimer';
import { useAuthStore } from './authStore';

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
  // 仅标记「后端仍在途、但前端没有任何任务ID」的刷新中断行。
  // 视频恢复凭这个结构化标记接回 job-by-episode；手动取消的原行不经过此分支，不会被误恢复。
  let refreshInterrupted = false;
  if (status === 'running' || status === 'polling') {
    const req = (task.request_data || {}) as Record<string, unknown>;
    const hasRecoverableId = !!(
      req.jobId ||
      req.videoJobId ||
      req.videoTaskId ||
      req.remoteTaskId ||
      req.taskId
    );
    if (hasRecoverableId) {
      // 音乐任务：后端队列还在跑（ComfyUI 串行排队，可能等很久）→ 直接置 polling，
      // 由 loadBackendTasks 合并后立即续轮询，不必等 recoverInterruptedTasks 的二次扫描。
      if (task.task_type === 'music-generate' || task.task_type === 'music-prompt-generate') {
        status = 'polling';
        error = undefined;
        console.log(
          `[backendTaskToEntry] 后端行#${task.id} ${task.task_type} running→polling(带任务ID,合并后续轮询)`,
        );
      } else {
        status = 'failed';
        error = '页面刷新，任务中断';
        console.log(`[backendTaskToEntry] 后端行#${task.id} ${task.task_type} running→failed(带任务ID,可恢复续跑)`);
      }
    } else {
      status = 'cancelled';
      error = '页面刷新前中断（无任务ID，不可恢复）';
      refreshInterrupted = true;
      console.log(`[backendTaskToEntry] 后端行#${task.id} ${task.task_type} ${task.status}→cancelled(无任务ID,不可恢复,不再显示中断失败)`);
    }
  }

  // 历史「陈旧行自愈」误杀行的恢复通道（2026-11-03 防重根治第三轮）：
  // 旧防重把每次提交刚建的 running 行误判陈旧置 cancelled（行#3586/3591/3593 等），
  // 但 Bull job 可能仍在 delayed/active 在途（stable 实测片段18/19）。
  // 必须与「手动取消」区分：手动取消行不进反查（避免误复活）；误杀行凭
  // error_message 前缀识别，打 refreshInterrupted 标记，走既有
  // cancelled+refreshInterrupted → job-by-episode 反查接管——在途则续跑结算，
  // 已完成/失败按真实状态落终态，查无 job 走 markUnrecoverable。
  if (
    status === 'cancelled' &&
    task.task_type === 'episode-video' &&
    typeof task.error_message === 'string' &&
    task.error_message.startsWith('陈旧行自愈')
  ) {
    refreshInterrupted = true;
    console.log(`[backendTaskToEntry] 后端行#${task.id} 陈旧行自愈误杀行 → 标记 refreshInterrupted,进入反查接管`);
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
      ...(refreshInterrupted ? { refreshInterrupted: true } : {}),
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
      // 登录隔离：只认当前用户前缀下的批量队列（与 batchVideoQueue.storageKey 同口径）
      const scope = `${userStorage.getUserPrefix()}shotlib:batch-video-queue:`;
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith(scope)) continue;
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
  | 'episode-compose'
  | 'minimaxh3-ir'
  | 'first-frame'
  | 'last-frame'
  | 'frame-expand'
  | 'shot-reference'
  | 'shot-generation'
  | 'music-generate'
  | 'music-prompt-generate'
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
  /** 图片任务重试回调（由短剧工作流注册）：失败图片条目的「重试」按钮(优先续轮询取回,不重复计费)。
   *  opts.auto=true 为刷新自动恢复路径：静默、且禁止二级重投（避免未经确认的重复计费） */
  retryImageTaskHandler?: (task: TaskEntry, opts?: { auto?: boolean }) => void | Promise<void>;
  /** 批量生成队列「跳过」回调（由短剧工作流注册）：运行中视频条目跳过并继续下一任务 */
  skipVideoTaskHandler?: (task: TaskEntry) => void | Promise<void>;
  /** 模型 id → 显示短名 的注册表（各模块 loadModels 时注册；未命中回退原始 id） */
  modelNameMap: Record<string, string>;

  // Actions
  addTask: (task: Omit<TaskEntry, 'id' | 'createdAt' | 'updatedAt' | 'pollCount'>) => string;
  updateTask: (id: string, updates: Partial<Omit<TaskEntry, 'id' | 'createdAt'>>) => void;
  /**
   * 把队列 jobId 绑到任务条目，并**回写后端任务行的 request_data**
   *
   * 为什么必须回写后端行：页面刷新后任务条目来自后端 `llm_tasks` 历史，
   * 只有后端行里带了 jobId，恢复逻辑才能凭它反查队列任务并**续轮询**，
   * 否则任务会被判成「刷新即终止」。后端 update 对 request_data 做**合并**
   * （见 creator-llm-task.service.ts 的 update），这里只写增量字段即可。
   */
  attachJobId: (taskId: string, jobId: string) => void;
  /**
   * 绑定**远端任务 ID**（ComfyUI prompt_id / Suno taskId）并回写后端任务行
   *
   * 与视频任务同款：远端 ID 拿到后，历史任务条目上显示「任务」chip（可复制），
   * 用户能直观看到「已提交到 ComfyUI 队列 / 正在执行」。
   * ComfyUI 音乐单队列串行，排队可能十几分钟，早点亮出 prompt_id 很重要。
   */
  attachRemoteTaskId: (taskId: string, remoteTaskId: string, kind?: string) => void;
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
  setRetryImageTaskHandler: (handler?: (task: TaskEntry, opts?: { auto?: boolean }) => void | Promise<void>) => void;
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
    type === 'voice-design' || type === 'dialogue-audio' ||
    // H3 Context-IR 优化（pilot 与 PC 共用同一类型；此前落库 project_type='unknown'，
    // 按 project_type 过滤时 IR 任务会被归错类，2026-11-07 对齐）
    type === 'minimaxh3-ir'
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

    // 自动获取 projectId：优先使用 metadata 中传入的，否则从全局变量或 projectStore 获取。
    // 除后端落库外同步写入本地条目 metadata——刷新恢复时 recoverOrphanQueueTasks
    // 凭 metadata.projectId 反查 jobs-by-project 找回丢失 jobId 的任务
    const meta = task.metadata || {};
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

    const newTask: TaskEntry = {
      ...task,
      metadata: projectId ? { ...meta, projectId } : meta,
      id,
      createdAt: now,
      updatedAt: now,
      pollCount: 0,
    };
    set((state) => ({ tasks: [...state.tasks, newTask] }));

    // 异步保存到后端，失败不影响前端状态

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
            // 竞态兜底：绑定 jobId 时后端行可能还没建出来（backendId 未回填），
            // 这里把当时已知的 jobId 补写进后端行 —— 否则刷新后任务无法恢复续轮询。
            const pendingJobId = get().tasks.find((t) => t.id === id)?.metadata
              ?.jobId as string | undefined;
            if (pendingJobId) {
              updateLlmTask(backendTask.id, {
                request_data: { jobId: pendingJobId },
              })
                .then((res) => {
                  // 返回 null = 没落库 ⇒ 打 warn 便于排障（别静默吞掉）
                  if (!res) {
                    console.warn(
                      `[addTask] jobId 补写未生效(backendId=${backendTask.id},返回空)`,
                    );
                  }
                })
                .catch((e) => {
                  console.warn(
                    `[addTask] jobId 补写失败(backendId=${backendTask.id},忽略): ${e?.message}`,
                  );
                });
            }
            // 建单返回前条目已结算的「终态补写」：POST /llm-tasks 是异步的，条目可能先于
            // 建单响应就到达终态（同步直返任务、IR cached/skipped 命中缓存等）。
            // 此时 metadata.backendId 尚未回填 → completeTask/failTask 取不到 backendId
            // → 后端行永远停在 running，另一端（PC/pilot 互看）载入时被判成
            // 「页面刷新，任务中断」——两端任务面板就此不一致（2026-11-07 实测）。
            // 故此处对**所有任务类型**补写终态（原先只对 minimaxh3-ir 生效）。
            // 若用户已重新发起（最新状态为在途），不回写旧终态。
            const latest = get().tasks.find((t) => t.id === id);
            if (
              latest &&
              ['completed', 'failed', 'cancelled'].includes(latest.status)
            ) {
              const status = latest.status as 'completed' | 'failed' | 'cancelled';
              // 资源 URL 同步补写：否则另一端载入该行时拿不到产物地址（面板卡片只显示「已完成」）
              const fastResourceUrls = status === 'completed' ? extractResourceUrls(latest.result) : [];
              updateLlmTask(backendTask.id, {
                status,
                response_data:
                  status === 'completed' && typeof latest.result === 'object' && latest.result !== null
                    ? (latest.result as Record<string, unknown>)
                    : undefined,
                ...(fastResourceUrls.length > 0 ? { resource_urls: fastResourceUrls } : {}),
                error_message: latest.error ?? (status === 'cancelled' ? '已手动取消' : undefined),
              })
                .then(() => {
                  console.log(`[addTask] 建单竞态终态补写完成 taskId=${id} type=${newTask.type} backendId=${backendTask.id} status=${status}`);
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

  attachJobId: (taskId: string, jobId: string) => {
    const task = get().tasks.find((t) => t.id === taskId);
    if (!task) return;
    const backendId = task.metadata?.backendId as number | undefined;
    set((state) => ({
      tasks: state.tasks.map((t) =>
        t.id === taskId
          ? {
              ...t,
              metadata: { ...(t.metadata || {}), jobId: String(jobId) },
              updatedAt: Date.now(),
            }
          : t,
      ),
    }));
    if (!backendId) {
      // 后端任务行还没建出来（addTask 落库 promise 未回填 backendId）：
      // 稍后重试几次，避免 jobId 丢失导致刷新后任务不可恢复。
      let tries = 0;
      const retry = () => {
        tries += 1;
        const t = get().tasks.find((x) => x.id === taskId);
        const bid = t?.metadata?.backendId as number | undefined;
        if (bid) {
          updateLlmTask(bid, { request_data: { jobId: String(jobId) } })
            .then((res) => {
              if (!res) {
                console.warn(
                  `[attachJobId] jobId 落库未生效(backendId=${bid},返回空)`,
                );
              }
            })
            .catch((e) => {
              console.warn(
                `[attachJobId] jobId 落库失败(backendId=${bid},忽略): ${e?.message}`,
              );
            });
          return;
        }
        if (tries < 10) setTimeout(retry, 500);
      };
      setTimeout(retry, 500);
      return;
    }
    // 回写后端行：后端 update 对 request_data 做**合并**，这里只写增量字段
    updateLlmTask(backendId, {
      request_data: { jobId: String(jobId) },
    }).catch((e) => {
      console.warn(
        `[attachJobId] jobId 落库失败(backendId=${backendId},忽略): ${e?.message}`,
      );
    });
  },

  attachRemoteTaskId: (taskId: string, remoteTaskId: string, kind?: string) => {
    const task = get().tasks.find((t) => t.id === taskId);
    if (!task) return;
    const backendId = task.metadata?.backendId as number | undefined;
    const cur = task.metadata?.remoteTaskId as string | undefined;
    // 已经是同一个远端 ID 且已回写过 → 不重复写库（轮询每 3~5s 一次，避免刷库）
    if (cur === remoteTaskId && task.metadata?.remoteTaskPersisted) return;
    set((state) => ({
      tasks: state.tasks.map((t) =>
        t.id === taskId
          ? {
              ...t,
              metadata: {
                ...(t.metadata || {}),
                remoteTaskId,
                ...(kind ? { remoteTaskKind: kind } : {}),
              },
              updatedAt: Date.now(),
            }
          : t,
      ),
    }));
    const persist = (bid: number) => {
      updateLlmTask(bid, {
        request_data: {
          remoteTaskId,
          ...(kind ? { remoteTaskKind: kind } : {}),
        },
      })
        .then((res) => {
          // ⚠️ 只有**真的落库成功**才置 remoteTaskPersisted=true：
          //    该标记是上面短路守卫的判据（同一个远端 ID 不再重复写库），
          //    写库失败却置真 ⇒ 后续每次轮询都被跳过 ⇒ remoteTaskId 永远落不进后端行。
          if (!res) {
            console.warn(
              `[attachRemoteTaskId] 远端任务ID落库未生效(backendId=${bid},返回空)`,
            );
            return;
          }
          set((state) => ({
            tasks: state.tasks.map((t) =>
              t.id === taskId
                ? {
                    ...t,
                    metadata: { ...(t.metadata || {}), remoteTaskPersisted: true },
                  }
                : t,
            ),
          }));
        })
        .catch((e) => {
          console.warn(
            `[attachRemoteTaskId] 远端任务ID落库失败(backendId=${bid},忽略): ${e?.message}`,
          );
        });
    };
    if (backendId) {
      persist(backendId);
      return;
    }
    // 后端行还没建出来：稍后重试，避免刷新后丢失远端 ID
    let tries = 0;
    const retry = () => {
      tries += 1;
      const t = get().tasks.find((x) => x.id === taskId);
      const bid = t?.metadata?.backendId as number | undefined;
      if (bid) {
        persist(bid);
        return;
      }
      if (tries < 10) setTimeout(retry, 500);
    };
    setTimeout(retry, 500);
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

  /**
   * 清除全部历史任务（2026-11-18 扩为「清空缓存中的所有任务」）：
   * ① 内存任务列表（subscribe 自动写回 localStorage → 本地缓存清空）
   * ② 批量队列的持久化缓存（shotlib:batch-video-queue:*）——不清的话刷新后
   *    批量队列复活、任务条目重新出现，用户会认为「清除全部没生效」
   * ③ 通知业务层停掉正在跑的批量队列（内存态）——否则下一拍 persist 又把缓存写回来
   * ④ 后端历史行软删除（**无条件调用**：本地列表为空不代表后端没有行，
   *    例如换设备/清过 localStorage 后后端仍有历史）
   */
  clearAll: () => {
    // ① 清空内存列表
    set({ tasks: [] });

    // ③ 先通知业务层停止批量队列（它会 persist('stopped')，所以必须早于 ② 清缓存）
    try {
      window.dispatchEvent(new CustomEvent('shotlib:clear-all-task-history'));
    } catch { /* 非浏览器环境忽略 */ }

    // ② 清掉批量队列的持久化缓存（登录隔离：只清当前用户前缀下的队列缓存）
    try {
      const scope = `${userStorage.getUserPrefix()}shotlib:batch-video-queue:`;
      const stale: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith(scope)) continue;
        stale.push(key);
      }
      for (const key of stale) localStorage.removeItem(key);
      console.log(`[clearAll] 已清除批量队列持久化缓存 ${stale.length} 项`);
      // 登录隔离迁移兜底（2026-11-26）：历史上批量队列用无前缀裸 key 存储
      // （会跨用户复活他人队列），改造后新代码只读带 sl_u{uid}_ 前缀的 key，
      // 旧裸 key 成为死数据——顺手清掉（无法区分归属，一律视为垃圾）。
      const legacyStale: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || key.startsWith('sl_u')) continue; // 带前缀的活数据不动
        // 旧裸 key 一律视为垃圾（归属不明，可能混着其他用户在本机的数据）
        if (key.startsWith('shotlib:batch-video-queue:') || key === 'pilot_current_project') {
          legacyStale.push(key);
        }
      }
      for (const key of legacyStale) localStorage.removeItem(key);
      if (legacyStale.length > 0) {
        console.log(`[clearAll] 已清理旧版无前缀批量队列缓存 ${legacyStale.length} 项`);
      }
    } catch { /* 缓存清理失败不影响主流程 */ }

    // ④ 后端历史行软删除
    clearAllLlmTasks().catch((e) => {
      console.warn(`[clearAll] 后端历史清除失败（本地已清空）: ${e?.message}`);
    });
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
    // 图片类条目：委托 retryImageTaskHandler 结算（产物提取 + 按 kind 写回卡片）；
    // generic 只结算抽屉卡不写回卡片，道具/场景图会永远转圈。无注册 handler 回落通用路径
    const imageHandler = useTaskQueueStore.getState().retryImageTaskHandler;
    if (IMAGE_WRITE_BACK_TYPES.has(task.type) && imageHandler) {
      console.log(
        `[recoverInterruptedTasks] ${task.name}(${task.type}) 图片类条目 → 委托 retryImageTaskHandler(auto)`,
      );
      try {
        await imageHandler(task, { auto: true });
      } catch (e: any) {
        console.warn(
          `[recoverInterruptedTasks] 图片类条目委托失败，保持 failed: ${e?.message || e}`,
        );
      }
      continue;
    }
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
        // 音乐任务（ComfyUI 队列串行，可能还在跑/排队）：本页续轮询到终态，
        // 不接管的话条目会一直停在"生成中"。
        if (task.type === 'music-generate' || task.type === 'music-prompt-generate') {
          void resumeMusicPolling(task.id, jobId);
        }
      }
      // 其他状态（如不存在）保持 failed
    } catch {
      // 网络错误则保持 failed 状态，不做变更
    }
  }
}

/**
 * 按任务条目 id 查后端任务行（队列 job 失效时的兜底数据源）
 *
 * worker 完成/失败时会把终态回写进行（后端 completeByJobId），
 * 前端 PUT 也会更新行 → 行是可靠终态来源。
 */
async function fetchLlmTaskRowFallback(
  entryId: string,
): Promise<{
  status?: string;
  responseData?: Record<string, unknown>;
  errorMessage?: string;
} | null> {
  try {
    const entry = useTaskQueueStore.getState().tasks.find((t) => t.id === entryId);
    const backendId = entry?.metadata?.backendId as number | undefined;
    // 队列记录已失效，但条目上有 ComfyUI prompt_id → 直接反查 ComfyUI 产物
    // （ComfyUI 早已完成、只是队列记录被清理的情况）
    const remoteTaskId = entry?.metadata?.remoteTaskId as string | undefined;
    if (remoteTaskId) {
      try {
        const { recoverMusicByPromptApi } = await import(
          '@/modules/create/drama/workflow/api/musicApi'
        );
        const res = await recoverMusicByPromptApi({
          promptId: remoteTaskId,
          // modelVariant 是 TaskEntry 的**顶层字段**（不是 metadata）——
          // 取 metadata 会恒为 undefined → 后端按默认 ACE 适配器解析 MiniMax 产物 → 取不到音频
          modelId: (entry?.modelVariant as string) || undefined,
          projectId: (entry?.metadata?.projectId as string) || undefined,
        });
        // apiRequest 返回 { success, data } —— data 里才是 { result }
        if (res?.success && Array.isArray(res?.data?.result)) {
          const audios = res.data.result;
          if (audios.length > 0) {
            return {
              status: 'completed',
              responseData: { result: audios },
            };
          }
        }
      } catch {
        // ComfyUI 不可达/无记录 → 继续走任务行兜底
      }
    }
    if (!backendId) return null;
    const { getLlmTaskApi } = await import('@/shared/api/taskHistoryApi');
    const res = await getLlmTaskApi(backendId);
    if (!res?.success || !res.data) return null;
    const row = res.data as any;
    return {
      status: row.status,
      responseData: row.response_data,
      errorMessage: row.error_message || undefined,
    };
  } catch {
    return null;
  }
}

/**
 * 音乐任务续轮询（页面刷新后接管仍在队列中的音乐生成任务）
 *
 * ComfyUI 单队列串行，音乐任务可能排队较久；刷新后凭后端行里的 jobId
 * 反查队列任务并继续轮询到终态，避免条目永远停在"生成中"。
 */
async function resumeMusicPolling(taskId: string, jobId: string): Promise<void> {
  try {
    const { pollJobStatus } = await import(
      '@/modules/create/drama/workflow/api/aiJobApi'
    );
    const res = await pollJobStatus<any>(jobId, {
      interval: 5000,
      // ComfyUI 队列串行，排队 + 生成可能很久
      maxWaitTime: 45 * 60 * 1000,
      // 传条目 id：轮询中拿到远端任务 ID（ComfyUI prompt_id）时写回条目 + 回写后端行
      taskEntryId: taskId,
    });
    if (res.success) {
      useTaskQueueStore.getState().completeTask(taskId, res.data);
      return;
    }
    // 队列 job 已失效 → 查任务历史行兜底（worker 完成时会回写行）
    const fallback = await fetchLlmTaskRowFallback(taskId);
    if (fallback?.status === 'completed') {
      useTaskQueueStore.getState().completeTask(taskId, fallback.responseData);
      return;
    }
    if (fallback?.status === 'failed') {
      useTaskQueueStore
        .getState()
        .failTask(taskId, fallback.errorMessage || '音乐生成失败');
      return;
    }
    useTaskQueueStore
      .getState()
      .failTask(taskId, res.error || '音乐生成失败');
  } catch (e: any) {
    console.warn(`[resumeMusicPolling] 续轮询失败: ${e?.message || e}`);
  }
}

/**
 * 任务条目 type → Bull job name 对照（jobs-by-project 无 jobId 恢复匹配用）。
 * 覆盖 LLM 文本任务与图片/首帧/尾帧任务（视频任务走 checkPendingVideoTasks 的
 * job-by-episode 双路探测，不在此通道）。
 * 共用同一 job name 的条目（script-generate 双名、scene-image/prop-image 同名）
 * 按时间窗就近匹配，同窗撞车时任一命中、另一条保持 failed。
 * 注意：generate-image 图片任务的 memberId/projectId 在 job.data.request 里
 * （processing 包装形态），后端 jobs-by-project 已做归一化取值。
 */
const JOB_NAME_BY_TASK_TYPE: Partial<Record<TaskType, string[]>> = {
  'script-generate': ['generate-script', 'generate-creative-idea'],
  'script-parse': ['parse-script'],
  'script-review': ['review-script'],
  'asset-review': ['review-assets'],
  'episode-review': ['review-episodes'],
  'episode-generate': ['generate-episode'],
  'episode-shots-regeneration': ['regenerate-episode-shots'],
  // ===== 图片/帧任务（图片类结算委托 retryImageTaskHandler 写回，见 IMAGE_WRITE_BACK_TYPES） =====
  'scene-image': ['generate-image'],
  'prop-image': ['generate-image'],
  'character-avatar': ['generate-avatar'],
  'character-views': ['generate-views'],
  'character-portrait': ['generate-portrait'],
  'first-frame': ['generate-first-frame'],
  'last-frame': ['generate-last-frame'],
};

/**
 * 图片类 type：找回后须委托 retryImageTaskHandler 结算（产物提取 + 按 kind 写回
 * workflowStore 卡片）。generic 的 completeTask 只结算抽屉卡，不写回卡片，
 * 道具/场景图会永远转圈（imageResume 模块头注释的已知坑）。
 * character-fullbody/character-expand 未纳入：其 Bull name 归属待核实，缺匹配只是
 * 不恢复（保持 failed），不会错结算。
 */
const IMAGE_WRITE_BACK_TYPES = new Set<TaskType>([
  'scene-image',
  'prop-image',
  'character-avatar',
  'character-views',
  'character-portrait',
]);

/**
 * 无 jobId 条目与 job 入队时间戳的匹配窗。
 * 前窗放宽到 5 分钟：条目 createdAt 是客户端时钟、job.timestamp 是服务器时钟，
 * 两端时钟漂移会吃掉前窗；建单先于提交的网络耗时也在此吸收。后窗覆盖排队窗口。
 */
const ORPHAN_MATCH_BEFORE_MS = 5 * 60 * 1000;
const ORPHAN_MATCH_AFTER_MS = 15 * 60 * 1000;

/**
 * 「刷新前中断」的通用标记文案(共享层契约,与任务类型无关)
 *
 * 共享层对所有任务类型一视同仁:刷新时把在途条目判死,只有这两种文案:
 * - 本地持久化副本(loadPersistedTasks):running/polling → failed「页面刷新，任务中断」
 * - 后端历史合并副本(backendTaskToEntry):running/polling → cancelled「页面刷新前中断（无任务ID，不可恢复）」
 *
 * ⚠️ 共享层**不感知任务类型**:某些任务的真实状态可能并不在前端(如执行体在服务端、
 * 可经该任务自己的状态端点取真值)。这类「任务专属的可恢复判定」由各业务模块自行识别并接管
 * (识别本集合 → 复活条目 → 用该任务自己的状态端点按真值结算),共享层不感知其存在。
 */
export const REFRESH_INTERRUPTED_ERRORS = new Set([
  '页面刷新，任务中断',
  '页面刷新前中断（无任务ID，不可恢复）',
]);

/**
 * 第二遍恢复：无 jobId 的文本队列任务凭 projectId + 任务名 + 提交时间窗找回。
 * 覆盖「提交响应未返回就刷新/关浏览器」的窗口——任务实际已入队但前端未拿到 jobId，
 * loadPersistedTasks 只能标 failed；本函数按业务键反查 jobs-by-project 重新接续：
 * 已完成/已失败直接结算；仍在跑则补记 jobId 并起有界续轮询直到终态。
 */
async function recoverOrphanQueueTasks() {
  // 两类可恢复载体：
  // 1) 本地条目：running/polling 刷新被判死（error=页面刷新，任务中断）
  // 2) 后端载入条目：backendTaskToEntry 对「无任务ID」的 running 行映射为 cancelled
  //    （error=页面刷新前中断（无任务ID，不可恢复））——jobs-by-project 通道打通后它们同样可找回
  const entries = useTaskQueueStore.getState().tasks.filter(
    (t) =>
      REFRESH_INTERRUPTED_ERRORS.has(t.error || '') &&
      !t.metadata?.jobId &&
      !t.metadata?.videoJobId &&
      typeof t.metadata?.projectId === 'string' &&
      JOB_NAME_BY_TASK_TYPE[t.type],
  );
  if (entries.length === 0) return;

  // 每个 projectId 只查一次；已被其他条目认领的 jobId 不再重复结算
  const jobsCache = new Map<string, any[]>();
  const usedJobIds = new Set<string>();
  for (const t of useTaskQueueStore.getState().tasks) {
    const jid = t.metadata?.jobId || t.metadata?.videoJobId;
    if (typeof jid === 'string' && jid) usedJobIds.add(jid);
  }

  for (const entry of entries) {
    const projectId = entry.metadata!.projectId as string;
    const jobNames = JOB_NAME_BY_TASK_TYPE[entry.type]!;
    try {
      let jobs = jobsCache.get(projectId);
      if (!jobs) {
        const resp = await loggedFetch(
          `/api/creator/queue/jobs-by-project/${encodeURIComponent(projectId)}`,
          { source: 'api-request' },
        );
        const json = await resp.json().catch(() => null);
        jobs = (json?.data?.data ?? json?.data ?? []) as any[];
        jobsCache.set(projectId, jobs);
      }
      // 决策链日志：匹配条件 = 任务名一致 + 未被认领 + 时间窗内，取时间戳最近者
      const candidates = (jobs || [])
        .filter((j) => jobNames.includes(j?.name) && !usedJobIds.has(String(j.jobId)))
        .filter((j) => {
          const dt = Number(j.timestamp) - entry.createdAt;
          return dt >= -ORPHAN_MATCH_BEFORE_MS && dt <= ORPHAN_MATCH_AFTER_MS;
        })
        .sort(
          (a, b) =>
            Math.abs(Number(a.timestamp) - entry.createdAt) -
            Math.abs(Number(b.timestamp) - entry.createdAt),
        );
      const job = candidates[0];
      if (!job) {
        console.log(
          `[recoverOrphanQueueTasks] ${entry.name}(${entry.type}) 项目${String(projectId).slice(0, 8)} 无匹配 job(names=${jobNames.join('/')}, 候选${(jobs || []).filter((j) => jobNames.includes(j?.name)).length}条) → 保持 failed`,
        );
        continue;
      }
      usedJobIds.add(String(job.jobId));
      const dtSec = Math.round((Number(job.timestamp) - entry.createdAt) / 1000);
      console.log(
        `[recoverOrphanQueueTasks] ${entry.name}(${entry.type}) 找回 job=${String(job.jobId).slice(0, 8)} state=${job.state} 入队时间差=${dtSec}s`,
      );
      // 图片类条目：先把 jobId 补进 metadata，再委托 retryImageTaskHandler 统一结算——
      // completed/在途/失败三种状态都由 handler 覆盖（产物提取 + 按 kind 写回卡片），
      // generic 的 completeTask 只结算抽屉卡，道具/场景卡片会永远转圈
      const imageHandler = useTaskQueueStore.getState().retryImageTaskHandler;
      if (IMAGE_WRITE_BACK_TYPES.has(entry.type) && imageHandler) {
        useTaskQueueStore.getState().updateTask(entry.id, {
          error: undefined,
          metadata: { ...entry.metadata, jobId: String(job.jobId) },
        });
        const fresh = useTaskQueueStore.getState().tasks.find((t) => t.id === entry.id);
        if (fresh) {
          try {
            await imageHandler(fresh, { auto: true });
          } catch (e: any) {
            console.warn(
              `[recoverOrphanQueueTasks] 图片类条目委托失败，回落通用结算: ${e?.message || e}`,
            );
          }
        }
        continue;
      }
      if (job.state === 'completed') {
        useTaskQueueStore.getState().completeTask(entry.id, job.result);
      } else if (job.state === 'failed') {
        useTaskQueueStore.getState().updateTask(entry.id, {
          status: 'failed',
          error: job.failedReason || '后端任务执行失败',
          metadata: { ...entry.metadata, jobId: String(job.jobId) },
        });
      } else if (job.state === 'active' || job.state === 'waiting' || job.state === 'delayed') {
        // 任务仍在后端队列：恢复 polling 态并补记 jobId；起有界续轮询直到终态
        //（文本队列任务无视频链路的 resumeBullVideoPolling 接管，必须自带续跑，
        //  否则恢复成 polling 后无人驱动，永远停在中途态）
        useTaskQueueStore.getState().updateTask(entry.id, {
          status: 'polling',
          error: undefined,
          metadata: { ...entry.metadata, jobId: String(job.jobId) },
        });
        void settleRecoveredJob(entry.id, String(job.jobId));
      }
      // 其他状态（不存在/未知）保持 failed
    } catch (e: any) {
      console.warn(`[recoverOrphanQueueTasks] ${entry.name} 反查失败: ${e?.message}`);
    }
  }
}

/** 续轮询有界上限：与提交路径 pollJobStatus 的 60 分钟一致 */
const RECOVER_POLL_INTERVAL = 5000;
const RECOVER_POLL_MAX_MS = 60 * 60 * 1000;

/**
 * 恢复出的在途 job 的续跑循环：每 5s 查一次 Bull 状态，终态结算条目。
 * workerSleep 走 Web Worker 定时器，后台 tab 隐藏 ≥5min 不被 Chrome 节流成 1 分钟一拍。
 * 条目被用户删除/取消（状态不再是 polling）即停止，避免幽灵轮询。
 */
async function settleRecoveredJob(entryId: string, jobId: string) {
  const start = Date.now();
  while (Date.now() - start < RECOVER_POLL_MAX_MS) {
    await workerSleep(RECOVER_POLL_INTERVAL);
    const entry = useTaskQueueStore.getState().tasks.find((t) => t.id === entryId);
    if (!entry || entry.status !== 'polling') return; // 条目已删除/取消/被他处结算
    try {
      const resp = await loggedFetch(`/api/creator/queue/job/${jobId}`, {
        source: 'api-request',
      });
      const json = await resp.json().catch(() => null);
      const jobData = json?.data?.data || json?.data;
      const state = jobData?.state;
      if (state === 'completed') {
        useTaskQueueStore.getState().completeTask(entryId, jobData?.result);
        console.log(`[settleRecoveredJob] job=${jobId.slice(0, 8)} 完成结算 entry=${entryId}`);
        return;
      }
      if (state === 'failed') {
        useTaskQueueStore.getState().updateTask(entryId, {
          status: 'failed',
          error: jobData?.failedReason || '后端任务执行失败',
        });
        console.log(`[settleRecoveredJob] job=${jobId.slice(0, 8)} 失败结算 entry=${entryId}`);
        return;
      }
      if (state !== 'active' && state !== 'waiting' && state !== 'delayed') return; // job 不存在
    } catch {
      // 网络瞬断：下一拍重试
    }
  }
  useTaskQueueStore.getState().updateTask(entryId, {
    status: 'failed',
    error: '恢复后轮询超时',
  });
}

/**
 * 统一恢复入口：串行执行带ID恢复与无ID反查。
 * 多入口（本地初始化/后端历史合并/登录/用户切换）并发触发时，运行中的请求只登记一次
 * 后续复跑；这样历史合并期间新增的条目也一定会在下一遍被看到，且不会重复启动图片结算。
 */
let recoveryRun: Promise<void> | null = null;
let recoveryPending = false;
/** 刷新恢复（导出供外部触发） */
export async function recoverAllTasks(): Promise<void> {
  if (recoveryRun) {
    recoveryPending = true;
    console.log('[recoverAllTasks] 恢复进行中，登记一次后续复跑');
    return recoveryRun;
  }
  recoveryRun = (async () => {
    let round = 0;
    do {
      recoveryPending = false;
      round += 1;
      console.log(`[recoverAllTasks] 开始第${round}遍恢复（带ID → 无ID反查）`);
      await recoverInterruptedTasks();
      await recoverOrphanQueueTasks();
    } while (recoveryPending);
  })().finally(() => {
    recoveryRun = null;
  });
  return recoveryRun;
}

// store 初始化后延迟执行恢复（仅在已登录时执行，避免未登录请求 401）
setTimeout(() => {
  if (useAuthStore.getState().isAuthenticated) {
    void recoverAllTasks();
  }
}, 500);

/** 后端历史任务载入中守卫：init 定时器/登录监听/用户切换等多入口可能并发触发，去重防重复请求 */
let loadingBackendTasks = false;
/** 本会话是否已对历史任务加载失败做过一次重试（防无限重试） */
let backendTasksRetried = false;

/** 从后端加载历史任务并合并到本地（导出供外部触发，如 pilot 模块挂载/手动刷新） */
export async function loadBackendTasks() {
  // 未登录时直接跳过，避免产生 401 噪音
  if (!useAuthStore.getState().isAuthenticated) return;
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

    // ★音乐任务续轮询：**遍历所有本地条目**，而不是只遍历 newEntries ——
    //   刷新后 localStorage 里已有同 backendId 的条目 → 不进 newEntries →
    //   若只扫 newEntries，这些「刷新前就在途」的条目没人接管 → 永久停在"生成中…"。
    //   （症状：批量生成 9 条，刷新后前几条一直显示"生成中…"，已结算的正常。）
    {
      const all = useTaskQueueStore.getState().tasks;
      for (const entry of all) {
        if (
          entry.type !== 'music-generate' &&
          entry.type !== 'music-prompt-generate'
        ) {
          continue;
        }
        // 只接管**仍在途**的条目；已完成/失败的不重复轮询
        // （否则每次打开页面都变成 3N 次写库，且 completed_at 被刷成 now ⇒ 列表排序跳动）
        if (entry.status !== 'running' && entry.status !== 'polling') continue;
        const jobId = entry.metadata?.jobId as string | undefined;
        if (!jobId) continue;
        console.log(
          `[loadBackendTasks] 音乐任务续轮询 ${entry.name} status=${entry.status} jobId=${jobId.slice(0, 8)}…`,
        );
        void resumeMusicPolling(entry.id, jobId);
      }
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
    // 本地500ms恢复可能早于本次历史合并；无论成功/空列表/失败，都在此再串行检查一遍。
    // 若本地恢复仍在跑，recoverAllTasks 会登记后续复跑，不会漏掉刚合并的后端条目。
    await recoverAllTasks();
  }
}

// store 初始化后延迟加载后端历史任务
//
// ⚠️ 不能只在 800ms 时判一次 isAuthenticated：刷新后 auth init（/api/auth/me）可能还没回来，
// 那一次判空就**永久跳过**后端历史加载 → 任务行留在"页面刷新，任务中断"的 failed 状态，
// 刷新后既拿不到历史、也触发不了恢复续轮询（音乐任务看起来就是"刷新即终止"）。
// 故改为：等待登录态就绪（最多 60s）再加载，且登录态变化时立即补一次。
async function waitAuthThenLoadBackendTasks(): Promise<void> {
  for (let i = 0; i < 60; i++) {
    if (useAuthStore.getState().isAuthenticated) {
      await loadBackendTasks();
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.warn('[loadBackendTasks] 等待登录态超时(60s)，跳过后端历史加载');
}
setTimeout(() => {
  void waitAuthThenLoadBackendTasks();
}, 300);

// 登录态由未登录→已登录时立即补一次（不依赖上面的轮询时序）
try {
  useAuthStore.subscribe((state, prev) => {
    if (state.isAuthenticated && !prev.isAuthenticated) {
      void loadBackendTasks();
      void recoverAllTasks();
    }
  });
} catch {
  // 老版本 zustand 无 subscribe 时忽略（上面的等待轮询已覆盖）
}

// 监听用户登录事件：登录成功后重新拉取后端历史任务（避免未登录时的 401 噪音）
let prevAuthenticated = useAuthStore.getState().isAuthenticated;
setInterval(() => {
  const currentAuthenticated = useAuthStore.getState().isAuthenticated;
  if (currentAuthenticated && !prevAuthenticated) {
    // 从未登录变为登录，触发本地恢复与后端历史加载（历史结束后还会统一复跑）
    void recoverAllTasks();
    void loadBackendTasks();
  }
  prevAuthenticated = currentAuthenticated;
}, 1000);

// 用户 ID 就绪/切换时，按当前用户前缀重新加载本地持久化任务。
// authStore 静态引入已在首次 loadPersistedTasks 前注册 userIdResolver；
// 后续真实登录/换号仍在这里按 member.id 重新水合，避免读到他人任务。
let prevScopeUserId = useAuthStore.getState().member?.id ?? null;
setInterval(() => {
  const uid = useAuthStore.getState().member?.id ?? null;
  if (uid === prevScopeUserId) return;
  prevScopeUserId = uid;
  if (uid == null) return;
  // 用当前用户的持久化数据覆盖内存中的任务列表（guest/旧用户数据不可信）
  useTaskQueueStore.setState({ tasks: loadPersistedTasks() });
  void recoverAllTasks();
  void loadBackendTasks();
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

/**
 * 查找某片段当前**在途**的视频任务（pending/running/polling）。
 *
 * 「重新生成」前置自检（2026-11-18）：片段已有在途任务时再次提交会被后端防重
 * 拦截（429，该片段已有视频生成任务在运行），前端随后只能把在途旧任务接管回
 * 本次条目——用户观感是「重新生成直接生成成功」（用的其实是上一轮的视频），
 * 且同片段多出一条重复条目。故手动点「重新生成」前先用它自检。
 *
 * 注意：批量生成队列会**提前**为片段建 pending 条目再调用 generateEpisodeVideo，
 * 因此该自检只能放在**用户手动点击**的入口（PC/手机端卡片），不能放进
 * generateEpisodeVideo 内部（会把批量队列自己拦死）。
 */
export function findActiveVideoTask(episodeId: string): TaskEntry | undefined {
  if (!episodeId) return undefined;
  return useTaskQueueStore.getState().tasks.find(
    (t) =>
      t.type === 'episode-video' &&
      (t.metadata?.episodeId === episodeId || t.metadata?.subId === episodeId) &&
      (t.status === 'pending' || t.status === 'running' || t.status === 'polling'),
  );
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
