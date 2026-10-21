/**
 * ComfyUI HTTP API 封装:/prompt 提交、/history 查询、/queue 查询、/upload/image 参考图上传
 *
 * 移植自 shotlib 开源实现(src/ai/providers/comfyui/comfyui-api.ts),
 * 前端 providerFetch 改为由适配器注入的 fetcher(走 BaseAdapter.fetchWithTimeout,
 * 复用现有请求日志面板)。
 *
 * 文档: https://docs.comfy.org/development/comfyui-server/comms_routes
 */
import type { ComfyWorkflowTemplate } from './comfyui-workflow';

/** fetch 封装类型(fetchWithTimeout 兼容) */
export type Fetcher = (
  url: string,
  options?: RequestInit & { timeout?: number },
) => Promise<Response>;

/**
 * 在 baseUrl 后拼接请求路径。
 *
 * COMFYUI_BASE_URL 允许携带鉴权 query(如算家云等托管网关要求 `?api_key=xxx`),
 * 此时直接写 `${baseUrl}/prompt` 会把路径拼进 query 串里(`http://host?api_key=.../prompt`),
 * 导致 404/401——路径必须插在 query 之前。
 */
export function joinComfyUrl(baseUrl: string, path: string): string {
  const qIndex = baseUrl.indexOf('?');
  if (qIndex === -1) return `${baseUrl}${path}`;
  return `${baseUrl.slice(0, qIndex)}${path}${baseUrl.slice(qIndex)}`;
}

export interface ComfyPromptResponse {
  /** 任务 id(即 history 查询键) */
  prompt_id: string;
  /** 队列序号 */
  number: number;
  /** 节点错误(校验失败时返回) */
  node_errors?: Record<string, unknown>;
}

export interface ComfyOutputFile {
  filename: string;
  subfolder: string;
  type: string; // 'output' | 'temp' | 'input'
}

/** history 接口里单个任务的完整记录 */
export interface ComfyHistoryEntry {
  prompt: unknown;
  outputs?: Record<
    string,
    {
      images?: ComfyOutputFile[];
      gifs?: ComfyOutputFile[];
      audio?: unknown[];
      [key: string]: unknown;
    }
  >;
  status: {
    status_str: 'success' | 'error' | string;
    completed: boolean;
    /** 执行失败时的异常详情数组(格式不稳定,取文本用) */
    messages?: unknown[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** 提交工作流,返回 prompt_id */
export async function submitPrompt(
  fetcher: Fetcher,
  baseUrl: string,
  workflow: ComfyWorkflowTemplate,
): Promise<ComfyPromptResponse> {
  const resp = await fetcher(joinComfyUrl(baseUrl, '/prompt'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: workflow }),
    timeout: 60000,
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`ComfyUI 提交失败 HTTP ${resp.status}: ${text.slice(0, 500)}`);
  }
  const data = (await resp.json()) as ComfyPromptResponse;
  if (data.node_errors && Object.keys(data.node_errors).length > 0) {
    throw new Error(
      `ComfyUI 工作流校验失败: ${JSON.stringify(data.node_errors).slice(0, 500)}`,
    );
  }
  return data;
}

/** 查询任务记录;不存在(仍在队列/已被取消删除)返回 undefined */
export async function getPromptHistory(
  fetcher: Fetcher,
  baseUrl: string,
  promptId: string,
): Promise<ComfyHistoryEntry | undefined> {
  const resp = await fetcher(
    joinComfyUrl(baseUrl, `/history/${encodeURIComponent(promptId)}`),
    { method: 'GET', timeout: 30000 },
  );
  if (!resp.ok) {
    if (resp.status === 404) return undefined;
    const text = await resp.text().catch(() => '');
    throw new Error(`ComfyUI 查询失败 HTTP ${resp.status}: ${text.slice(0, 300)}`);
  }
  const data = (await resp.json()) as Record<string, ComfyHistoryEntry>;
  return data[promptId];
}

/**
 * 查询服务器是否已安装指定节点类(GET /object_info/{class})。
 * 未知节点返回 404 或空对象,均视为未安装;请求异常同样视为未安装(调用方走降级路径)。
 */
export async function hasClassNode(
  fetcher: Fetcher,
  baseUrl: string,
  classType: string,
): Promise<boolean> {
  return (await probeClassNode(fetcher, baseUrl, classType)).installed;
}

export interface ClassNodeProbe {
  installed: boolean;
  /** 探测细节,供日志区分「404 路由不存在」「200 空对象=未注册」「请求异常」三种情形 */
  detail: string;
}

/** 带探测详情版本的 hasClassNode(诊断日志用,行为一致) */
export async function probeClassNode(
  fetcher: Fetcher,
  baseUrl: string,
  classType: string,
): Promise<ClassNodeProbe> {
  try {
    const resp = await fetcher(
      joinComfyUrl(baseUrl, `/object_info/${encodeURIComponent(classType)}`),
      { method: 'GET', timeout: 10000 },
    );
    if (!resp.ok) {
      return { installed: false, detail: `HTTP ${resp.status}` };
    }
    const text = await resp.text();
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return { installed: false, detail: `响应非 JSON(长度 ${text.length})` };
    }
    const installed =
      typeof data === 'object' && data !== null && classType in data;
    return {
      installed,
      detail: installed
        ? '节点已注册'
        : `HTTP 200 但响应无该类(空对象或未注册,响应长度 ${text.length})`,
    };
  } catch (error) {
    return {
      installed: false,
      detail: `请求异常: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** ComfyUI 队列状态 */
export interface ComfyQueueStatus {
  queue_running: Array<[number, string, unknown]>;
  queue_pending: Array<[number, string, unknown]>;
}

/** 查询 prompt_id 是否仍在 ComfyUI 队列(running/pending)中 */
export async function isPromptInQueue(
  fetcher: Fetcher,
  baseUrl: string,
  promptId: string,
): Promise<boolean> {
  const resp = await fetcher(joinComfyUrl(baseUrl, '/queue'), {
    method: 'GET',
    timeout: 30000,
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`ComfyUI 查询队列失败 HTTP ${resp.status}: ${text.slice(0, 300)}`);
  }
  const data = (await resp.json()) as ComfyQueueStatus;
  const inRunning = (data.queue_running || []).some((item) => item[1] === promptId);
  const inPending = (data.queue_pending || []).some((item) => item[1] === promptId);
  return inRunning || inPending;
}

/** 上传参考图到 ComfyUI input 目录,返回可供 LoadImage 引用的文件名 */
export async function uploadImage(
  fetcher: Fetcher,
  baseUrl: string,
  blob: Blob,
  filename: string,
): Promise<string> {
  const form = new FormData();
  form.append('image', blob, filename);
  form.append('type', 'input');
  form.append('overwrite', 'true');
  const resp = await fetcher(joinComfyUrl(baseUrl, '/upload/image'), {
    method: 'POST',
    body: form,
    timeout: 120000,
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`ComfyUI 图片上传失败 HTTP ${resp.status}: ${text.slice(0, 300)}`);
  }
  const data = (await resp.json()) as { name?: string };
  if (!data.name) throw new Error('ComfyUI 图片上传未返回文件名');
  return data.name;
}

/** 拼 /view 下载地址 */
export function buildViewUrl(baseUrl: string, file: ComfyOutputFile): string {
  const q = new URLSearchParams({
    filename: file.filename,
    subfolder: file.subfolder || '',
    type: file.type || 'output',
  });
  // baseUrl 可能自带鉴权 query(如 ?api_key=xxx),须合并到同一 query 串,而非各拼各的
  const qIndex = baseUrl.indexOf('?');
  if (qIndex === -1) return `${baseUrl}/view?${q.toString()}`;
  return `${baseUrl.slice(0, qIndex)}/view?${baseUrl.slice(qIndex + 1)}&${q.toString()}`;
}

/**
 * 从 history 记录收集全部产物文件的 /view 地址
 *
 * onlyTypes: 限定收集的文件类型(ComfyOutputFile.type,如 ['output'])。
 * 视频链路必须传 ['output']——衍生任务的 LoadVideo 节点会把输入侧参考视频
 * (type=input)也记录进 history outputs,不过滤会被当成第二个产物转存,
 * 前端把参考视频(上一片段)归档成历史,占位出现 2 个视频(实测根因)。
 * 图片链路缺省不过滤(保持原行为)。
 */
export function collectOutputUrls(
  baseUrl: string,
  entry: ComfyHistoryEntry,
  onlyTypes?: string[],
): string[] {
  const urls: string[] = [];
  for (const outputs of Object.values(entry.outputs || {})) {
    const files = [...(outputs.images || []), ...(outputs.gifs || [])];
    for (const f of files) {
      if (onlyTypes && !onlyTypes.includes(f.type || 'output')) continue;
      urls.push(buildViewUrl(baseUrl, f));
    }
  }
  return urls;
}

/** 从 history 的执行错误消息里提取人类可读文本 */
export function extractHistoryError(entry: ComfyHistoryEntry): string {
  const messages = entry.status?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return entry.status?.status_str || '执行失败';
  }
  const parts: string[] = [];
  for (const item of messages) {
    // 形如 ["execution_error", { exception_message, node_id, ... }]
    if (Array.isArray(item) && item[1] && typeof item[1] === 'object') {
      const detail = item[1] as Record<string, unknown>;
      const msg =
        (typeof detail.exception_message === 'string' && detail.exception_message) ||
        (typeof detail.message === 'string' && detail.message);
      if (msg) parts.push(msg);
    }
  }
  // 兜底（fixes-20261021-06）：无 exception_message 的事件（如 execution_interrupted）
  // 只取事件名做短状态摘要——原始事件流 JSON 体积大且不可读，走 extra.errorDetail
  // 透传给前端「查看详情」弹窗展示，不再塞进用户直接可见的错误文案
  const eventNames = messages
    .filter((item): item is unknown[] => Array.isArray(item) && typeof item[0] === 'string')
    .map((item) => String((item as unknown[])[0]));
  return parts.join('; ') || (eventNames.length ? `执行失败(${eventNames.join(', ')})` : '执行失败');
}
