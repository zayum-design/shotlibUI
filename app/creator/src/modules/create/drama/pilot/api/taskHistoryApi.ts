/**
 * 任务历史 API（与 PC 版共用后端 /api/creator/llm-tasks，pilot 任务面板历史同步）
 * 结构对照 creator src/shared/api/taskHistoryApi.ts
 */
import { apiRequest } from './client'

export interface LlmTask {
  id: number
  user_id: number
  project_type: string
  project_id: string | null
  sub_id: string | null
  task_type: string
  task_name: string | null
  status: 'running' | 'polling' | 'completed' | 'failed' | 'cancelled'
  prompt: string | null
  request_data: Record<string, unknown> | null
  response_data: Record<string, unknown> | null
  resource_urls: string[] | null
  error_message: string | null
  model_id: string | null
  credits_used: number
  duration_ms: number | null
  created_at: string
  updated_at: string
  completed_at: string | null
}

export interface QueryLlmTaskParams {
  project_type?: string
  project_id?: string
  status?: string
  task_type?: string
  page?: number
  limit?: number
}

/** GET /api/creator/llm-tasks 查询任务历史 */
export async function queryLlmTasksApi(params: QueryLlmTaskParams = {}): Promise<{ success: boolean; data: LlmTask[]; total: number }> {
  const query = new URLSearchParams()
  if (params.project_type) query.set('project_type', params.project_type)
  if (params.project_id) query.set('project_id', params.project_id)
  if (params.status) query.set('status', params.status)
  if (params.task_type) query.set('task_type', params.task_type)
  if (params.page) query.set('page', String(params.page))
  if (params.limit) query.set('limit', String(params.limit))
  const qs = query.toString()
  console.log('[pilot-api] GET /api/creator/llm-tasks', qs)
  // 注意：pilot client 的 unwrap 见到内层 {success,data,total} 会再剥一层——
  // 泛型直接用 LlmTask[]（res.data 即数组），total 从 res.message 不可得故省略
  const res = await apiRequest<LlmTask[]>(`/api/creator/llm-tasks${qs ? `?${qs}` : ''}`, { method: 'GET' })
  return { success: res.success, data: res.data ?? [], total: res.data?.length ?? 0 }
}

/** POST /api/creator/llm-tasks 建任务记录（返回含 id 的行） */
export async function createLlmTaskApi(dto: {
  project_type: string
  project_id?: string
  sub_id?: string
  task_type: string
  task_name?: string
  request_data?: Record<string, unknown>
  model_id?: string
}): Promise<LlmTask | null> {
  console.log('[pilot-api] POST /api/creator/llm-tasks type:', dto.task_type)
  // unwrap 已剥至内层 data（LlmTask 行）
  const res = await apiRequest<LlmTask>('/api/creator/llm-tasks', { method: 'POST', body: dto })
  return res.data ?? null
}

/** PUT /api/creator/llm-tasks/:id 更新任务记录（终态落库） */
export async function updateLlmTaskApi(
  taskId: number,
  dto: {
    status?: string
    error_message?: string
    duration_ms?: number
    /**
     * 请求上下文（整列替换）。
     * 回写远端 videoTaskId / jobId 用它——后端 checkDuplicateVideoTask 的远端核验
     * 与刷新后 backendTaskToEntry 的「可恢复」判定都靠它（见 creator 同款实现
     * workflowStore.episode.video.ts syncEpisodeVideoRemoteIds）。
     */
    request_data?: Record<string, unknown>
    response_data?: Record<string, unknown>
  },
): Promise<boolean> {
  console.log('[pilot-api] PUT /api/creator/llm-tasks/{id} id:', taskId, 'status:', dto.status)
  try {
    const res = await apiRequest<Record<string, unknown>>(`/api/creator/llm-tasks/${taskId}`, { method: 'PUT', body: dto })
    return res.success
  } catch {
    return false
  }
}

/** DELETE /api/creator/llm-tasks/:id 删除历史条目 */
export async function deleteLlmTaskApi(taskId: number): Promise<boolean> {
  console.log('[pilot-api] DELETE /api/creator/llm-tasks/{id} id:', taskId)
  try {
    const res = await apiRequest<Record<string, unknown>>(`/api/creator/llm-tasks/${taskId}`, { method: 'DELETE' })
    return res.success
  } catch {
    return false
  }
}
