import { create } from 'zustand'
import type { JobQueueInfo } from '@/modules/create/drama/pilot/contracts/types'
import { getJobStatusApi, cancelQueueJobApi } from '@/modules/create/drama/pilot/api/queueApi'
import { workerSleep } from '@/shared/utils/workerTimer'
import { createLlmTaskApi, updateLlmTaskApi } from '@/modules/create/drama/pilot/api/taskHistoryApi'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'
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
  if (t === 'compose') return 'episode-video'
  return t
}

/** pilot 建单入参（type 用 pilot 口径，内部映射为 creator 类型） */
export interface PilotTaskInput {
  type: string
  name: string
  status: TaskStatus
  metadata?: Record<string, unknown>
}

interface PilotTaskState {
  tasks: TaskEntry[]
  panelOpen: boolean
  setPanelOpen: (open: boolean) => void
  addTask: (t: PilotTaskInput) => string
  updateTask: (id: string, patch: Partial<Omit<TaskEntry, 'id' | 'createdAt'>>) => void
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

const { addTask, updateTask } = actions

/** 轮询 Bull job 到终态（completed 取 result.data；failed 取 failedReason）。上限 60 分钟。 */
async function pollBullJob<T>(taskId: string, jobId: string): Promise<T> {
  const start = Date.now()
  const MAX_WAIT = 60 * 60 * 1000
  while (Date.now() - start < MAX_WAIT) {
    await workerSleep(3000)
    const cur = useTaskStore.getState().tasks.find((t) => t.id === taskId)
    if (cur) updateTask(taskId, { pollCount: cur.pollCount + 1 })
    const res = await getJobStatusApi(jobId)
    const job = res.data as { state?: string; result?: { data?: T }; failedReason?: string; queue?: JobQueueInfo }
    if (job.queue) updateTask(taskId, { metadata: { jobId, queue: job.queue, stage: job.queue.state === 'queued' ? `排队中（第${job.queue.position ?? '-'}位）` : undefined } })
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
export { addTask, updateTask }

export async function runTask<T>(opts: {
  type: string
  name: string
  submit: () => Promise<{ success: boolean; data: any; error?: string; message?: string }>
  episodeId?: string
}): Promise<T> {
  const taskId = addTask({ type: opts.type, name: opts.name, status: 'running', metadata: { episodeId: opts.episodeId } })
  try {
    const res = await opts.submit()
    if (!res.success) throw new Error(res.error || res.message || '提交失败')
    const jobId = res.data?.jobId as string | undefined
    if (jobId) {
      updateTask(taskId, { status: 'polling', metadata: { jobId, episodeId: opts.episodeId } })
      const data = await pollBullJob<T>(taskId, jobId)
      updateTask(taskId, { status: 'completed', metadata: { jobId, episodeId: opts.episodeId } })
      return data
    }
    // 形态②：同步直返产物
    updateTask(taskId, { status: 'completed', result: res.data })
    return res.data as T
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error('[pilot-task] 失败:', opts.type, msg)
    updateTask(taskId, { status: 'failed', error: msg })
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
}): Promise<T> {
  const taskId = addTask({ type: 'episode-video', name: opts.name, status: 'running', metadata: { episodeId: opts.episodeId } })
  try {
    const res = await opts.submit()
    if (!res.success) throw new Error(res.error || res.message || '提交失败')
    let videoTaskId = res.data?.taskId as string | undefined
    const jobId = res.data?.jobId as string | undefined
    if (!videoTaskId && jobId) {
      // 阶段1.5：轮询 Bull job 挖远端 taskId（首拍 3s 后每 5s）
      updateTask(taskId, { status: 'polling', metadata: { jobId, episodeId: opts.episodeId, stage: '排队/提交中' } })
      const start = Date.now()
      while (!videoTaskId && Date.now() - start < 10 * 60 * 1000) {
        await workerSleep(videoTaskId === undefined && Date.now() - start < 5000 ? 3000 : 5000)
        const jobRes = await getJobStatusApi(jobId)
        const job = jobRes.data as { state?: string; progress?: { taskId?: string }; result?: { data?: { taskId?: string } }; failedReason?: string; queue?: JobQueueInfo }
        if (job.queue) updateTask(taskId, { metadata: { jobId, episodeId: opts.episodeId, queue: job.queue } })
        videoTaskId = job.progress?.taskId || job.result?.data?.taskId
        if (job.state === 'failed') throw new Error(job.failedReason || '视频任务提交失败')
        if (job.state === 'completed' && !videoTaskId) throw new Error('任务完成但未拿到 videoTaskId')
      }
      if (!videoTaskId) throw new Error('获取远端 taskId 超时')
    }
    if (!videoTaskId) throw new Error('提交响应缺少 taskId/jobId')
    // 阶段2：远端轮询
    updateTask(taskId, { status: 'polling', metadata: { jobId, videoTaskId, episodeId: opts.episodeId, stage: '生成中' } })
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
        updateTask(taskId, { status: 'completed', result: data, metadata: { jobId, videoTaskId, episodeId: opts.episodeId } })
        return data
      }
      if (data?.status === 'failed') {
        if (failRetries < 5) {
          failRetries++
          updateTask(taskId, { metadata: { jobId, videoTaskId, episodeId: opts.episodeId, stage: `状态异常，容错重查 ${failRetries}/5` } })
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
    updateTask(taskId, { status: 'failed', error: msg })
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
