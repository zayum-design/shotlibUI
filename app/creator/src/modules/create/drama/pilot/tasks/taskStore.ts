import { create } from 'zustand'
import type { JobQueueInfo } from '@/modules/create/drama/pilot/contracts/types'
import { getJobStatusApi, cancelQueueJobApi } from '@/modules/create/drama/pilot/api/queueApi'
import { workerSleep } from '@/shared/utils/workerTimer'
import { createLlmTaskApi, updateLlmTaskApi } from '@/modules/create/drama/pilot/api/taskHistoryApi'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'
import { resolveRequestTimeout } from '@/shared/utils/modelTimeout'
import { queryVideoTaskStatusApi } from '@/modules/create/drama/pilot/api/episodeApi'

/**
 * pilot 独立任务系统（全新实现，未引用 creator taskQueueStore）。
 * 兼容三种提交形态：
 *  ① Bull 队列：submit 返回 data.jobId → GET /queue/job/:id 轮询（3s，含排队位次/ETA）
 *  ② 同步直返：submit 直接返回产物（无队列回退场景）
 *  ③ 视频两阶段：先 Bull jobId 挖远端 taskId，再 GET /episode/:id/video-task/:taskId 轮询（10s）
 * 轮询一律 workerSleep（防后台 tab 节流，来源：creator shared/utils/workerTimer.ts）。
 */

/**
 * pilot 任务机制 = creator 任务机制（用户要求两边一套）：
 * 本文件是 creator useTaskQueueStore 的适配层——
 * - store 状态/动作全部代理到 creator store（同一 tasks 数组、同一 llm-tasks 后端表、
 *   同一套刷新恢复/历史合并/IR 续跑机制），PC 与 pilot 任务天然双向同步；
 * - addTask 注入 pilot 项目 id（creator 靠 metadata.projectId 推断，pilot 项目不在 creator projectStore）
 *   并做类型映射（episode-ir→minimaxh3-ir / compose→episode-video）；
 * - runTask/runVideoTask/pollBullJob/cancelTask 保留 pilot 实现（提交与轮询流程不变），
 *   内部经适配层读写 creator store。
 */
import { useTaskQueueStore, type TaskEntry, type TaskStatus } from '@/shared/stores/taskQueueStore'

export type { TaskEntry, TaskStatus }

/** pilot 任务类型（调用方口径）→ creator TaskType */
function mapType(t: string): string {
  if (t === 'episode-ir') return 'minimaxh3-ir'
  // 整集合成独立成类型：此前映射到 episode-video，面板上会显示成「片段视频」（与 PC 不一致）
  if (t === 'compose') return 'episode-compose'
  return t
}

/** pilot 建单入参（type 用 pilot 口径，内部映射为 creator 类型） */
export interface PilotTaskInput {
  type: string
  name: string
  status: TaskStatus
  /** 模型 id（对齐 PC：面板显示模型短名标签 + 后端 model_id 落库，刷新后标签仍在） */
  modelVariant?: string
  /** 生成提示词（对齐 PC：面板结果区展示提示词） */
  prompt?: string
  metadata?: Record<string, unknown>
}

interface PilotTaskState {
  tasks: TaskEntry[]
  panelOpen: boolean
  setPanelOpen: (open: boolean) => void
  addTask: (t: PilotTaskInput) => string
  updateTask: (id: string, patch: Partial<Omit<TaskEntry, 'id' | 'createdAt'>>) => void
  /** 终态结算（回写后端 llm_tasks：completed/failed 不走 updateTask，否则后端行永远 running） */
  completeTask: (id: string, result?: unknown, durationMs?: number) => void
  failTask: (id: string, error: string, durationMs?: number) => void
  removeTask: (id: string) => void
  clearFinished: () => void
}

/** 稳定动作集（adapt 每次返回新对象但函数引用恒定，避免选择器重渲染） */
const actions = {
  setPanelOpen: (open: boolean) => useTaskQueueStore.getState().setUserTaskPanelOpen(open),
  addTask: (t: PilotTaskInput) => {
    const projectId = usePilotStore.getState().projectId ?? undefined
    // subId 必须与 PC 口径一致（=片段/实体 id）：后端 llm_tasks 的 sub_id 是
    // checkDuplicateVideoTask 防重/陈旧自愈的查询键；缺了会导致 ① pilot 重复提交后端不拦、
    // ② pilot 提交时把同片段 PC 在途行误判陈旧自愈（error='陈旧行自愈'）
    const meta = t.metadata ?? {}
    const subId = (meta.episodeId as string | undefined) ?? (meta.subId as string | undefined)
    return useTaskQueueStore.getState().addTask({
      ...t,
      type: mapType(t.type),
      metadata: { ...meta, projectId, subId },
    } as Omit<TaskEntry, 'id' | 'createdAt' | 'updatedAt' | 'pollCount'>)
  },
  updateTask: (id: string, patch: Partial<Omit<TaskEntry, 'id' | 'createdAt'>>) =>
    useTaskQueueStore.getState().updateTask(id, patch),
  // 终态必须走 completeTask/failTask：共享层这两个动作会把终态回写后端 llm_tasks，
  // 而 updateTask 只改本地（仅 cancelled 分支回写）——pilot 此前只用 updateTask，
  // 导致后端行永远停在 running，另一端（PC/pilot 互看）载入即判「任务中断」，两端完全不一致。
  completeTask: (id: string, result?: unknown, durationMs?: number) =>
    useTaskQueueStore.getState().completeTask(id, result, durationMs),
  failTask: (id: string, error: string, durationMs?: number) =>
    useTaskQueueStore.getState().failTask(id, error, durationMs),
  removeTask: (id: string) => useTaskQueueStore.getState().removeTask(id),
  clearFinished: () => useTaskQueueStore.getState().clearCompleted(),
}

const adapt = (cs: ReturnType<typeof useTaskQueueStore.getState>): PilotTaskState => ({
  tasks: cs.tasks,
  panelOpen: cs.isUserTaskPanelOpen,
  ...actions,
})

// useSyncExternalStore 要求 getSnapshot 结果稳定缓存：creator state 对象仅在 set 时换引用，
// 以 cs 为键缓存适配结果——同一次渲染周期内多次调用返回同一对象（防 Maximum update depth 崩溃）
let cachedSource: ReturnType<typeof useTaskQueueStore.getState> | null = null
let cachedState: PilotTaskState | null = null
const adaptCached = (cs: ReturnType<typeof useTaskQueueStore.getState>): PilotTaskState => {
  if (!cachedState || cachedSource !== cs) {
    cachedSource = cs
    cachedState = adapt(cs)
  }
  return cachedState
}

/** hook 形态：useTaskStore((s) => s.xxx) 或 useTaskStore() 取整个状态；getState/subscribe 兼容既有调用 */
export const useTaskStore = Object.assign(
  function useTaskStoreImpl<T>(selector?: (s: PilotTaskState) => T): T | PilotTaskState {
    return useTaskQueueStore((cs) => {
      const st = adaptCached(cs)
      return selector ? selector(st) : st
    })
  },
  {
    getState: (): PilotTaskState => adaptCached(useTaskQueueStore.getState()),
    subscribe: useTaskQueueStore.subscribe,
  },
) as {
  (): PilotTaskState
  <T>(selector: (s: PilotTaskState) => T): T
  getState: () => PilotTaskState
  subscribe: typeof useTaskQueueStore.subscribe
}

const { addTask, updateTask, completeTask, failTask } = actions

/**
 * 更新条目 metadata 时保留既有字段（对齐 PC 的
 * `metadata: { ...tasks.find(...)?.metadata, xxx }` 写法）。
 * 共享 updateTask 对非 episode-video 类型是**整体替换** metadata，
 * 直接传 { jobId } 会把 projectId / episodeId / backendId 冲掉——
 * projectId 丢失后刷新恢复的「无 jobId 反查」找不到项目，backendId 丢失后终态回写后端取不到行。
 */
function patchMeta(taskId: string, patch: Record<string, unknown>) {
  const cur = useTaskStore.getState().tasks.find((t) => t.id === taskId)
  updateTask(taskId, { metadata: { ...(cur?.metadata ?? {}), ...patch } })
}

/**
 * 把远端任务 ID 回写后端 llm_tasks.request_data（2026-11-15 补齐，对齐 creator 同款实现）。
 *
 * 为什么必须有：
 * ① 后端 `checkDuplicateVideoTask` 的远端核验以 request_data 里的 taskId 为判据
 *    ⇒ 不回写则同片段重复提交**不被拦**（可能重复计费）；
 * ② 刷新页面后 `backendTaskToEntry` 凭「可恢复 ID」接续轮询
 *    ⇒ 不回写则已出片的片段被判「页面刷新，任务中断（不可恢复）」，成片拿不回。
 *
 * 后端 update 的 request_data 是**整列替换** ⇒ 以条目最新 metadata 为底合并，避免丢字段。
 */
async function syncRemoteIds(taskEntryId: string, ids: { videoTaskId?: string; videoJobId?: string }) {
  const entry = useTaskStore.getState().tasks.find((t) => t.id === taskEntryId)
  const backendId = entry?.metadata?.backendId as number | undefined
  if (!backendId) return // 建单 Promise 未回时跳过（与 completeTask 回写同口径）
  try {
    await updateLlmTaskApi(backendId, {
      request_data: {
        ...(entry?.metadata ?? {}),
        ...ids,
        // backendTaskToEntry 的可恢复 ID 认 jobId/videoJobId/videoTaskId/taskId 任一
        ...(ids.videoJobId ? { jobId: ids.videoJobId } : {}),
      },
    })
    console.log('[pilot-task] 远端任务 ID 已回写后端行:', backendId, JSON.stringify(ids))
  } catch (e) {
    console.warn('[pilot-task] 远端任务 ID 回写失败（不影响本次生成）:', e)
  }
}

/** 轮询 Bull job 到终态（completed 取 result.data；failed 取 failedReason）。上限 60 分钟（慢速模型按预算放宽）。 */
async function pollBullJob<T>(taskId: string, jobId: string): Promise<T> {
  const start = Date.now()
  // 慢速模型（本机 oMLX 推理实测整集剧本 28 分钟）按后端声明的 requestTimeoutMs
  // 预算放宽轮询上限，避免前端先放弃误报「任务轮询超时」
  const MAX_WAIT = resolveRequestTimeout(usePilotStore.getState().textModel, 60 * 60 * 1000)
  while (Date.now() - start < MAX_WAIT) {
    await workerSleep(3000)
    const cur = useTaskStore.getState().tasks.find((t) => t.id === taskId)
    if (cur) updateTask(taskId, { pollCount: cur.pollCount + 1 })
    const res = await getJobStatusApi(jobId)
    const job = res.data as { state?: string; result?: { data?: T }; failedReason?: string; queue?: JobQueueInfo }
    if (job.queue) patchMeta(taskId, { jobId, queue: job.queue, stage: job.queue.state === 'queued' ? `排队中（第${job.queue.position ?? '-'}位）` : undefined })
    console.log('[pilot-task] job 轮询:', jobId, job.state, job.queue ? `pos=${job.queue.position}` : '')
    if (job.state === 'completed') return job.result?.data as T
    if (job.state === 'failed') throw new Error(job.failedReason || '任务失败')
  }
  throw new Error('任务轮询超时（60 分钟）')
}

/**
 * 通用任务执行入口：自动判别形态①/②。
 * submit 返回 ApiResponse<any>：data.jobId 存在 → 形态①轮询；否则把 data 当产物返回。
 */
/** 供 IR 预热等自管理任务直接登记条目（addTask 返回 taskId，配合 updateTask 推进） */
export { addTask, updateTask, completeTask, failTask, patchMeta }

export async function runTask<T>(opts: {
  type: string
  name: string
  submit: () => Promise<{ success: boolean; data: any; error?: string; message?: string }>
  episodeId?: string
  /** 模型 id（对齐 PC：面板显示模型标签 + 后端 model_id 落库） */
  modelVariant?: string
  /** 提示词（对齐 PC：面板结果区展示） */
  prompt?: string
}): Promise<T> {
  const taskId = addTask({
    type: opts.type,
    name: opts.name,
    status: 'running',
    modelVariant: opts.modelVariant,
    prompt: opts.prompt,
    metadata: { episodeId: opts.episodeId },
  })
  const startedAt = Date.now()
  try {
    const res = await opts.submit()
    if (!res.success) throw new Error(res.error || res.message || '提交失败')
    const jobId = res.data?.jobId as string | undefined
    if (jobId) {
      updateTask(taskId, { status: 'polling' })
      patchMeta(taskId, { jobId })
      const data = await pollBullJob<T>(taskId, jobId)
      // 终态走 completeTask（回写后端 llm_tasks；只 updateTask 会让后端行永远 running）。
      // 落库的 result 用**轮询取到的产物**（data），不是提交响应（res.data 只是 {jobId,status}）
      completeTask(taskId, data, Date.now() - startedAt)
      return data
    }
    // 形态②：同步直返产物
    completeTask(taskId, res.data, Date.now() - startedAt)
    return res.data as T
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error('[pilot-task] 失败:', opts.type, msg)
    failTask(taskId, msg, Date.now() - startedAt)
    throw e
  }
}

/**
 * 视频两阶段任务：submit 返回 {taskId?} 或 {jobId?}。
 * 只有 jobId → 先轮询 Bull 挖远端 taskId（progress.taskId / result.data.taskId），
 * 再轮询 /episode/:id/video-task/:taskId（10s，上限约 3 小时）直到 videoUrl。
 */
export async function runVideoTask<T extends { videoUrl?: string; status?: string }>(opts: {
  episodeId: string
  episodeIndex: number
  name: string
  submit: () => Promise<{ success: boolean; data: any; error?: string; message?: string }>
  extraQuery?: Record<string, string | number | undefined>
  /** 模型 id（对齐 PC：面板模型标签 + 后端 model_id 落库） */
  modelVariant?: string
  /** 提交时锁定的分辨率快照（对齐 PC：面板显示「模型 · 分辨率」，不随页面后续设置漂移） */
  resolution?: string
}): Promise<T> {
  const taskId = addTask({
    type: 'episode-video',
    name: opts.name,
    status: 'running',
    modelVariant: opts.modelVariant,
    metadata: { episodeId: opts.episodeId, resolution: opts.resolution },
  })
  const startedAt = Date.now()
  try {
    const res = await opts.submit()
    if (!res.success) throw new Error(res.error || res.message || '提交失败')
    let videoTaskId = res.data?.taskId as string | undefined
    const jobId = res.data?.jobId as string | undefined
    if (!videoTaskId && jobId) {
      // 阶段1.5：轮询 Bull job 挖远端 taskId（首拍 3s 后每 5s）
      updateTask(taskId, { status: 'polling' })
      patchMeta(taskId, { jobId, stage: '排队/提交中' })
      const start = Date.now()
      while (!videoTaskId && Date.now() - start < 10 * 60 * 1000) {
        await workerSleep(videoTaskId === undefined && Date.now() - start < 5000 ? 3000 : 5000)
        const jobRes = await getJobStatusApi(jobId)
        const job = jobRes.data as { state?: string; progress?: { taskId?: string }; result?: { data?: { taskId?: string } }; failedReason?: string; queue?: JobQueueInfo }
        if (job.queue) patchMeta(taskId, { jobId, queue: job.queue })
        videoTaskId = job.progress?.taskId || job.result?.data?.taskId
        if (job.state === 'failed') throw new Error(job.failedReason || '视频任务提交失败')
        if (job.state === 'completed' && !videoTaskId) throw new Error('任务完成但未拿到 videoTaskId')
      }
      if (!videoTaskId) throw new Error('获取远端 taskId 超时')
    }
    if (!videoTaskId) throw new Error('提交响应缺少 taskId/jobId')
    // 回写远端 ID 到后端 llm_tasks（防重 + 刷新可恢复，见 syncRemoteIds 注释）
    void syncRemoteIds(taskId, { videoTaskId, videoJobId: jobId })
    // 阶段2：远端轮询
    updateTask(taskId, { status: 'polling' })
    patchMeta(taskId, { jobId, videoTaskId, stage: '生成中' })
    const COMPLETED = ['completed', 'success', 'succeeded', 'done']
    /** FAILED 容错重查次数：ComfyUI 执行中存在「queue 已移出、history 未写入」的查询空窗，
     *  会被后端误判「已取消或删除」；实测视频随后正常产出。failed 后延迟重查数次再判死 */
    let failRetries = 0
    for (let i = 0; i < 1080; i++) {
      await workerSleep(10000)
      const st = useTaskStore.getState().tasks.find((t) => t.id === taskId)
      if (!st || st.status === 'cancelled') throw new Error('任务已取消')
      updateTask(taskId, { pollCount: i + 1 })
      const stRes = await queryVideoTaskStatusApi(opts.episodeId, videoTaskId, opts.extraQuery)
      const data = stRes.data as unknown as T
      console.log('[pilot-task] 视频轮询:', videoTaskId, data?.status, `第${i + 1}次`)
      if (data?.videoUrl && COMPLETED.includes(data.status || '')) {
        patchMeta(taskId, { jobId, videoTaskId })
        // 终态走 completeTask（回写后端 llm_tasks；只 updateTask 会让后端行永远 running）
        completeTask(taskId, { videoUrl: data.videoUrl }, Date.now() - startedAt)
        return data
      }
      if (data?.status === 'failed') {
        if (failRetries < 5) {
          failRetries++
          patchMeta(taskId, { jobId, videoTaskId, stage: `状态异常，容错重查 ${failRetries}/5` })
          console.warn(`[pilot-task] 视频状态 failed，${failRetries}/5 次容错重查（ComfyUI 执行空窗可能误报）`)
          continue
        }
        throw new Error('视频生成失败（多次重查仍为失败）')
      }
      if (data?.status === 'timeout') throw new Error('视频生成timeout')
      // 非 failed 的正常中间态：重置容错计数
      failRetries = 0
    }
    throw new Error('视频轮询超时（3 小时）')
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error('[pilot-task] 视频任务失败:', msg)
    failTask(taskId, msg, Date.now() - startedAt)
    throw e
  }
}

/** 取消排队中的任务（仅 waiting/queued 态，与 creator 口径一致） */
export async function cancelTask(taskId: string) {
  const task = useTaskStore.getState().tasks.find((t) => t.id === taskId)
  if (!task) return
  const meta = task.metadata as { jobId?: string; queue?: { state?: string } } | undefined
  const jobId = meta?.jobId
  if (jobId && (task.status === 'pending' || task.status === 'polling' || meta?.queue?.state === 'queued')) {
    try {
      await cancelQueueJobApi(jobId)
    } catch (e) {
      console.warn('[pilot-task] 取消请求失败（可能已入执行）', e)
    }
  }
  updateTask(taskId, { status: 'cancelled' })
}
