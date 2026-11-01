import { create } from 'zustand'
import type { JobQueueInfo } from '@/contracts/types'
import { getJobStatusApi, cancelQueueJobApi } from '@/api/queueApi'
import { workerSleep } from '@/contracts/workerTimer'
import { queryVideoTaskStatusApi } from '@/api/episodeApi'

/**
 * pilot 独立任务系统（全新实现，未引用 creator taskQueueStore）。
 * 兼容三种提交形态：
 *  ① Bull 队列：submit 返回 data.jobId → GET /queue/job/:id 轮询（3s，含排队位次/ETA）
 *  ② 同步直返：submit 直接返回产物（无队列回退场景）
 *  ③ 视频两阶段：先 Bull jobId 挖远端 taskId，再 GET /episode/:id/video-task/:taskId 轮询（10s）
 * 轮询一律 workerSleep（防后台 tab 节流，来源：creator shared/utils/workerTimer.ts）。
 */

export type TaskStatus = 'pending' | 'running' | 'polling' | 'completed' | 'failed' | 'cancelled'
export type TaskType =
  | 'script-generate' | 'script-review' | 'script-parse'
  | 'character-avatar' | 'character-views' | 'character-portrait'
  | 'scene-image' | 'prop-image'
  | 'episode-generate' | 'episode-video' | 'episode-ir'
  | 'compose'

export interface TaskEntry {
  id: string
  type: TaskType
  name: string
  status: TaskStatus
  createdAt: number
  updatedAt: number
  pollCount: number
  /** 扩展：jobId(Bull)/videoTaskId(远端)/queue(排队信息)/episodeId 等 */
  metadata: {
    jobId?: string
    videoTaskId?: string
    episodeId?: string
    stage?: string
    queue?: JobQueueInfo
  }
  error?: string
}

interface TaskStore {
  tasks: TaskEntry[]
  panelOpen: boolean
  setPanelOpen: (open: boolean) => void
  addTask: (t: Omit<TaskEntry, 'id' | 'createdAt' | 'updatedAt' | 'pollCount'>) => string
  updateTask: (id: string, patch: Partial<TaskEntry>) => void
  removeTask: (id: string) => void
  clearFinished: () => void
}

export const useTaskStore = create<TaskStore>((set) => ({
  tasks: [],
  panelOpen: false,
  setPanelOpen: (open) => set({ panelOpen: open }),
  addTask: (t) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
    const now = Date.now()
    set((s) => ({ tasks: [{ ...t, id, createdAt: now, updatedAt: now, pollCount: 0 }, ...s.tasks].slice(0, 100) }))
    console.log('[pilot-task] 建单:', t.type, t.name)
    return id
  },
  updateTask: (id, patch) =>
    set((s) => ({ tasks: s.tasks.map((t) => (t.id === id ? { ...t, ...patch, updatedAt: Date.now() } : t)) })),
  removeTask: (id) => set((s) => ({ tasks: s.tasks.filter((t) => t.id !== id) })),
  clearFinished: () => set((s) => ({ tasks: s.tasks.filter((t) => t.status !== 'completed' && t.status !== 'cancelled') })),
}))

const { addTask, updateTask } = useTaskStore.getState()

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
export async function runTask<T>(opts: {
  type: TaskType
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
    updateTask(taskId, { status: 'completed' })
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
    for (let i = 0; i < 1080; i++) {
      await workerSleep(10000)
      const st = useTaskStore.getState().tasks.find((t) => t.id === taskId)
      if (!st || st.status === 'cancelled') throw new Error('任务已取消')
      updateTask(taskId, { pollCount: i + 1 })
      const stRes = await queryVideoTaskStatusApi(opts.episodeId, videoTaskId, opts.extraQuery)
      const data = stRes.data as unknown as T
      console.log('[pilot-task] 视频轮询:', videoTaskId, data?.status, `第${i + 1}次`)
      if (data?.videoUrl && COMPLETED.includes(data.status || '')) {
        updateTask(taskId, { status: 'completed', metadata: { jobId, videoTaskId, episodeId: opts.episodeId } })
        return data
      }
      if (data?.status === 'failed' || data?.status === 'timeout') throw new Error(`视频生成${data.status}`)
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
  const jobId = task.metadata.jobId
  if (jobId && (task.status === 'pending' || task.status === 'polling' || task.metadata.queue?.state === 'queued')) {
    try {
      await cancelQueueJobApi(jobId)
    } catch (e) {
      console.warn('[pilot-task] 取消请求失败（可能已入执行）', e)
    }
  }
  updateTask(taskId, { status: 'cancelled' })
}
