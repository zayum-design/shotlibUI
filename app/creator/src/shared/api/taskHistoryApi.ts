import { apiRequest } from '../config/api';

export interface LlmTask {
  id: number;
  user_id: number;
  project_type: string;
  project_id: string | null;
  sub_id: string | null;
  task_type: string;
  task_name: string | null;
  status: 'running' | 'polling' | 'completed' | 'failed' | 'cancelled';
  prompt: string | null;
  request_data: Record<string, unknown> | null;
  response_data: Record<string, unknown> | null;
  resource_urls: string[] | null;
  error_message: string | null;
  model_id: string | null;
  credits_used: number;
  duration_ms: number | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface CreateLlmTaskDto {
  project_type: string;
  project_id?: string;
  sub_id?: string;
  task_type: string;
  task_name?: string;
  prompt?: string;
  request_data?: Record<string, unknown>;
  model_id?: string;
  credits_used?: number;
}

export interface UpdateLlmTaskDto {
  status?: 'running' | 'polling' | 'completed' | 'failed' | 'cancelled';
  response_data?: Record<string, unknown>;
  // 拿到远端 videoTaskId / Bull jobId 后回写（视频防重远端核验 + 刷新恢复依赖）
  request_data?: Record<string, unknown>;
  resource_urls?: string[];
  error_message?: string;
  duration_ms?: number;
}

export interface QueryLlmTaskParams {
  project_type?: string;
  project_id?: string;
  status?: string;
  task_type?: string;
  page?: number;
  limit?: number;
}

export interface LlmTaskListResult {
  success: boolean;
  data: LlmTask[];
  total: number;
}

export interface LlmTaskSingleResult {
  success: boolean;
  data: LlmTask;
}

/**
 * 创建 LLM 任务记录
 */
export async function createLlmTask(dto: CreateLlmTaskDto): Promise<LlmTask | null> {
  try {
    const result = await apiRequest<LlmTaskSingleResult>('/api/creator/llm-tasks', {
      method: 'POST',
      body: dto,
    });
    return result.success ? result.data : null;
  } catch (e) {
    console.error('[taskHistoryApi] create failed:', e);
    return null;
  }
}

/**
 * 更新 LLM 任务记录
 */
export async function updateLlmTask(taskId: number, dto: UpdateLlmTaskDto): Promise<LlmTask | null> {
  try {
    const result = await apiRequest<LlmTaskSingleResult>(`/api/creator/llm-tasks/${taskId}`, {
      method: 'PUT',
      body: dto,
    });
    return result.success ? result.data : null;
  } catch (e) {
    console.error('[taskHistoryApi] update failed:', e);
    return null;
  }
}

/**
 * 查询当前用户的 LLM 任务列表
 */
export async function queryLlmTasks(params: QueryLlmTaskParams = {}): Promise<LlmTaskListResult> {
  try {
    const query = new URLSearchParams();
    if (params.project_type) query.set('project_type', params.project_type);
    if (params.project_id) query.set('project_id', params.project_id);
    if (params.status) query.set('status', params.status);
    if (params.task_type) query.set('task_type', params.task_type);
    if (params.page) query.set('page', String(params.page));
    if (params.limit) query.set('limit', String(params.limit));

    const qs = query.toString();
    const url = '/api/creator/llm-tasks' + (qs ? `?${qs}` : '');

    return await apiRequest<LlmTaskListResult>(url, { method: 'GET' });
  } catch (e) {
    console.error('[taskHistoryApi] query failed:', e);
    return { success: false, data: [], total: 0 };
  }
}

/**
 * 删除单条 LLM 任务记录
 */
export async function deleteLlmTask(taskId: number): Promise<boolean> {
  try {
    const result = await apiRequest<{ success: boolean }>(`/api/creator/llm-tasks/${taskId}`, {
      method: 'DELETE',
    });
    return result.success;
  } catch (e) {
    console.error('[taskHistoryApi] delete failed:', e);
    return false;
  }
}

/**
 * 批量清除已完成的任务
 */
export async function clearCompletedLlmTasks(): Promise<boolean> {
  try {
    const result = await apiRequest<{ success: boolean }>('/api/creator/llm-tasks?action=clear-completed', {
      method: 'DELETE',
    });
    return result.success;
  } catch (e) {
    console.error('[taskHistoryApi] clearCompleted failed:', e);
    return false;
  }
}

/**
 * 清除全部任务
 */
export async function clearAllLlmTasks(): Promise<boolean> {
  try {
    const result = await apiRequest<{ success: boolean }>('/api/creator/llm-tasks?action=clear-all', {
      method: 'DELETE',
    });
    return result.success;
  } catch (e) {
    console.error('[taskHistoryApi] clearAll failed:', e);
    return false;
  }
}
