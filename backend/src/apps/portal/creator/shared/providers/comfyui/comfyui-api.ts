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
import { ModelException } from '@/shared/ai/domain/exceptions/model.exception';

/** fetch 封装类型(fetchWithTimeout 兼容) */
export type Fetcher = (
  url: string,
  options?: RequestInit & { timeout?: number },
) => Promise<Response>;

/**
 * 把 ComfyUI node_errors 提取为可读摘要(一行一个「节点: 原因」)。
 * 透出真实缺失清单,杜绝「系统繁忙」式笼统文案掩盖配置问题
 * (2026-10-24 排障:换新实例缺 LoRA,真实原因被掩码,反复重试无意义)。
 */
export function summarizeNodeErrors(
  nodeErrors: Record<string, unknown> | undefined,
): string {
  if (!nodeErrors || typeof nodeErrors !== 'object') return '';
  const lines: string[] = [];
  for (const [node, info] of Object.entries(nodeErrors)) {
    const errors = (info as { errors?: unknown[] })?.errors;
    if (!Array.isArray(errors)) continue;
    for (const e of errors) {
      const detail =
        (e as { details?: unknown })?.details ||
        (e as { message?: unknown })?.message ||
        '';
      const line = `${node}: ${String(detail)}`.slice(0, 200);
      if (!lines.includes(line)) lines.push(line);
    }
  }
  return lines.join('; ').slice(0, 600);
}

/** 从 /prompt 响应体(成功或失败)中提取 node_errors(兼容 200 与 4xx 两种结构) */
function extractNodeErrors(bodyText: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(bodyText);
    return parsed?.error?.node_errors || parsed?.node_errors;
  } catch {
    return undefined;
  }
}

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
    // 2026-11-03 双任务修复:队列积压时(实测 queueNumber=83)/prompt 回执明显变慢,
    // 60s 误杀会把已受理的提交判成失败、触发重复提交——放宽到 120s
    // (公共层提交拍还有 600s 总预算+宽限窗兜底,不会无限挂)
    timeout: 120000,
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    // 4xx = 配置/请求类错误(缺模型文件、节点参数校验失败、api_key 无效等):
    // 重试、换实例均无意义,必须结构化标记 unrecoverable 并透出真实原因——
    // 裸 Error 会被路由层计入熔断,连续失败熔断器打开后统一抛「模型服务暂时过载」,
    // 最终被掩码成「系统繁忙」,配置问题看起来像瞬态故障,排障被严重误导
    // (2026-10-24 排障实录:换新 ComfyUI 实例缺 LoRA,HTTP 400 被吞成系统繁忙)
    if (resp.status >= 400 && resp.status < 500) {
      const nodeErrors = extractNodeErrors(text);
      const summary = nodeErrors
        ? summarizeNodeErrors(nodeErrors)
        : text.slice(0, 300);
      throw new ModelException(
        `ComfyUI 拒绝提交(HTTP ${resp.status})${summary ? `: ${summary}` : ''}`,
        'COMFYUI_SUBMIT_REJECTED',
        resp.status,
        false,
        { status: resp.status, nodeErrors, body: text.slice(0, 1000) },
      );
    }
    throw new Error(`ComfyUI 提交失败 HTTP ${resp.status}: ${text.slice(0, 500)}`);
  }
  const data = (await resp.json()) as ComfyPromptResponse;
  if (data.node_errors && Object.keys(data.node_errors).length > 0) {
    throw new ModelException(
      `ComfyUI 工作流校验失败: ${summarizeNodeErrors(data.node_errors)}`,
      'COMFYUI_WORKFLOW_VALIDATION',
      400,
      false,
      { nodeErrors: data.node_errors },
    );
  }
  return data;
}

/** object_info 缓存(baseUrl → {时间戳, 数据}),避免每次生成前重复拉取(该接口响应可达数 MB) */
const objectInfoCache = new Map<
  string,
  { at: number; data: Record<string, unknown> }
>();
const OBJECT_INFO_CACHE_MS = 5 * 60 * 1000;

/** 拉取服务器 object_info(带 5 分钟缓存) */
export async function getObjectInfo(
  fetcher: Fetcher,
  baseUrl: string,
): Promise<Record<string, unknown>> {
  const cached = objectInfoCache.get(baseUrl);
  if (cached && Date.now() - cached.at < OBJECT_INFO_CACHE_MS) {
    return cached.data;
  }
  const resp = await fetcher(joinComfyUrl(baseUrl, '/object_info'), {
    method: 'GET',
    timeout: 30000,
  });
  if (!resp.ok) {
    throw new Error(`ComfyUI object_info 查询失败 HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as Record<string, unknown>;
  objectInfoCache.set(baseUrl, { at: Date.now(), data });
  return data;
}

/** 模型文件扩展名(工作流 Loader 节点引用的权重文件) */
const MODEL_FILE_EXT = /\.(safetensors|ckpt|pt|pth|gguf|bin)$/i;

/** 提取工作流中引用的模型文件名(跳过 __占位符__) */
export function collectWorkflowModelFiles(
  workflow: ComfyWorkflowTemplate,
): string[] {
  const files = new Set<string>();
  for (const node of Object.values(workflow)) {
    for (const value of Object.values((node as any).inputs || {})) {
      if (
        typeof value === 'string' &&
        !value.startsWith('__') &&
        MODEL_FILE_EXT.test(value)
      ) {
        files.add(value);
      }
    }
  }
  return [...files];
}

/**
 * 提交前预检:工作流引用的模型文件是否存在于服务器。
 * ComfyUI /prompt 对缺失文件直接 400 拒绝,任务根本不进队列
 * (ComfyUI web 页面看不到任何任务,只显原始 node_errors),
 * 这里提前给出缺失清单(空数组 = 通过)。不区分 Loader 种类:
 * object_info 所有节点可选项的并集作为「服务器已有文件」白名单。
 */
export async function validateWorkflowModelFiles(
  fetcher: Fetcher,
  baseUrl: string,
  workflow: ComfyWorkflowTemplate,
): Promise<string[]> {
  const referenced = collectWorkflowModelFiles(workflow);
  if (referenced.length === 0) return [];
  const objectInfo = await getObjectInfo(fetcher, baseUrl);
  const available = new Set<string>();
  const collectOptions = (item: unknown) => {
    // object_info required 字段形态: [选项数组, 配置] 或嵌套数组(如 VAE pixel_space 档)
    if (!Array.isArray(item)) return;
    for (const entry of item) {
      if (typeof entry === 'string') available.add(entry);
      else if (Array.isArray(entry)) collectOptions(entry);
    }
  };
  for (const nodeInfo of Object.values(objectInfo)) {
    const required = (nodeInfo as any)?.input?.required;
    if (!required || typeof required !== 'object') continue;
    for (const field of Object.values(required)) {
      collectOptions(field);
    }
  }
  return referenced.filter((f) => !available.has(f));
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
/**
 * 释放 ComfyUI 已缓存的模型 + 回收内存（POST /free）
 *
 * 为什么必须有这一步（2026-11-23 图片 4K 两段式）：
 *   自建服务器只有**一个** ComfyUI 实例（生成 8800 / 超分 8899 只在本机分端口，
 *   平台侧走公网只能打到生成实例）。同一时刻 H3 生成权重（12.5GB）与
 *   RelayVSR 超分权重（9.4GB bf16）不能同驻 ⇒ 官方对接文档明确要求
 *   「把超分做成生成之后的独立一步，两步之间插一次 /free 就干净了」。
 *
 * 失败不致命：/free 只是回收，失败时下一段仍可尝试（只是显存更紧）。
 */
export async function freeComfyModels(
  fetcher: Fetcher,
  baseUrl: string,
): Promise<boolean> {
  try {
    const resp = await fetcher(joinComfyUrl(baseUrl, '/free'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
      timeout: 30000,
    });
    return resp.ok;
  } catch {
    return false;
  }
}

/**
 * 从 history 收集产物文件（含 filename/subfolder/type）
 *
 * 与 collectOutputUrls 分开：URL 给人看，文件名给机器用——
 * 4K 两段式的第二段要用 **LoadImageOutput** 读回第一段落在 output 目录的图，
 * 它需要的是「相对 output 根的路径」（subfolder/filename），不是 URL。
 */
export function collectOutputFiles(
  entry: ComfyHistoryEntry,
  onlyTypes?: string[],
): ComfyOutputFile[] {
  const files: ComfyOutputFile[] = [];
  for (const outputs of Object.values(entry.outputs || {})) {
    const items = [...(outputs.images || []), ...(outputs.gifs || [])];
    for (const f of items) {
      if (!f || typeof f !== 'object') continue;
      if (onlyTypes && !onlyTypes.includes(f.type || 'output')) continue;
      files.push(f);
    }
  }
  return files;
}

/**
 * 产物文件 → LoadImageOutput 可用的相对路径（subfolder/filename）
 * subfolder 为空时返回纯文件名。
 */
export function toOutputRelativePath(file: ComfyOutputFile): string {
  const sub = (file.subfolder || '').replace(/^[\\/]+|[\\/]+$/g, '');
  return sub ? `${sub}/${file.filename}` : file.filename;
}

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

/**
 * 从 history 记录收集音频产物(SaveAudioAdvanced 落在 outputs[node].audio)
 *
 * 与 collectOutputUrls 分开：图片/视频产物在 outputs[].images / .gifs，
 * 音频在 outputs[].audio（ComfyUI 的 AUDIO 输出类型），两者不可混用。
 */
export function collectAudioOutputUrls(
  baseUrl: string,
  entry: ComfyHistoryEntry,
  onlyTypes?: string[],
): string[] {
  const urls: string[] = [];
  for (const outputs of Object.values(entry.outputs || {})) {
    const files = (outputs.audio || []) as unknown as ComfyOutputFile[];
    for (const f of files) {
      if (!f || typeof f !== 'object') continue;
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
