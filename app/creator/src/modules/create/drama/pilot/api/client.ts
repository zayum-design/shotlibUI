/**
 * API 客户端（pilot 版 fetch 封装）
 *
 * 剥层语义复制自 app/creator/src/shared/services/projectSyncRaw.ts:48-70 的 unpack：
 * 后端响应统一经 ResponseInterceptor 包 {code,message,data:{success,data}}，
 * 这里兼容「已剥 / 未剥」两种形态，统一返回 ApiResponse 形状。
 *
 * 与 creator 的 shared/config/api.ts 差异：
 * - 认证头：cookie member_token（creator 登录态，手机扫码免登票据兑换后种的跨端口 cookie）；
 *   开源版已启用全站强制登录，**没有任意非空 token 直通**这回事，取不到 cookie 就是未登录
 *   （后端返 401，前端由 PilotPage 的登录门接管）
 * - 无 logStore 依赖，仅 console.log
 */

import { getAuthToken } from '@/shared/config/api';
import { resolveRequestTimeout } from '@/shared/utils/modelTimeout';
import type { ApiResponse } from '../contracts/types';

// API 路径前缀 - 从环境变量读取（空串走 vite 代理相对路径）
export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '';

// 默认请求超时时间（毫秒），与 creator 的 API_TIMEOUT 一致
export const API_TIMEOUT = 180000;

/** 认证头：cookie member_token（creator 同源）；取不到即未登录，由后端 401 兜住 */
function authToken(): string {
  return getAuthToken() || '';
}

// 请求配置
export interface RequestConfig {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: unknown;
  /** 超时时间（毫秒），默认 180000 */
  timeoutMs?: number;
}

/**
 * 构建完整 URL：替换 {id} 等路径参数 + 追加 query。
 * （路径参数替换语义复制自 creator shared/config/api.ts 的 buildUrl，并扩展 query 支持）
 * @param endpoint 端点路径（如 /api/creator/episode/{id}/video）
 * @param params 路径参数（{id} 占位替换）；未被占位消费的键转为 query string
 */
export function buildUrl(
  endpoint: string,
  params?: Record<string, string | number | boolean | undefined>,
): string {
  let url = endpoint;
  const query: string[] = [];

  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      const placeholder = `{${key}}`;
      if (url.includes(placeholder)) {
        url = url.replace(placeholder, String(value));
      } else {
        query.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
      }
    }
  }
  if (query.length > 0) {
    url += (url.includes('?') ? '&' : '?') + query.join('&');
  }

  // 拼接 API 基础 URL
  if (API_BASE_URL) {
    try {
      return new URL(url, API_BASE_URL).href;
    } catch {
      // 如果 URL 构造函数失败，则简单拼接
      const base = API_BASE_URL.endsWith('/') ? API_BASE_URL.slice(0, -1) : API_BASE_URL;
      const path = url.startsWith('/') ? url : '/' + url;
      return base + path;
    }
  }

  return url;
}

/**
 * 统一剥层：把后端各种响应形态归一为 ApiResponse。
 * （语义复制自 projectSyncRaw.ts 的 unpack，扩展：无 success 包装时视作原始 data）
 * 1. {code, message, data}（ResponseInterceptor 未剥）→ 取 data
 * 2. data 层含 success 字段 → 保持 {success,data,message?,error?}
 * 3. data 层无 success 字段（如 image-processing 同步直返 {images...}）→ 包成 {success:true,data}
 */
function unwrap<T>(json: unknown): ApiResponse<T> {
  if (!json || typeof json !== 'object') {
    return { success: false, data: undefined as T, error: '响应格式错误' };
  }

  let payload: unknown = json;
  const outer = json as Record<string, unknown>;
  if ('code' in outer && outer.data !== undefined) {
    payload = outer.data;
  }

  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const inner = payload as Record<string, unknown>;
    if ('success' in inner) {
      return {
        success: Boolean(inner.success),
        data: inner.data as T,
        message: typeof inner.message === 'string' ? inner.message : undefined,
        error: typeof inner.error === 'string' ? inner.error : undefined,
      };
    }
    // 原始 data（无 success 包装）：视作成功直返
    return { success: true, data: payload as T };
  }

  if (Array.isArray(payload)) {
    return { success: true, data: payload as T };
  }

  return { success: false, data: undefined as T, error: '响应格式错误' };
}

/**
 * 从请求体推断模型 ID（用于模型级超时预算：慢速模型按后端声明的预算放宽）
 */
function extractModelId(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const bodyObj = body as Record<string, unknown>;
  if ('model' in bodyObj && typeof bodyObj.model === 'string') return bodyObj.model;
  if ('modelId' in bodyObj && typeof bodyObj.modelId === 'string') return bodyObj.modelId;
  return undefined;
}

/**
 * 通用请求函数。
 * - 注入 Authorization: Bearer pilot-local
 * - JSON 序列化 body
 * - AbortController 超时（默认 180000，可覆盖）
 * - HTTP 非 2xx 或 success===false 时 throw Error(message||error||'请求失败')
 */
export async function apiRequest<T>(
  url: string,
  config: RequestConfig = {},
): Promise<ApiResponse<T>> {
  const { method = 'GET', headers = {}, body, timeoutMs = API_TIMEOUT } = config;

  // 模型级超时预算：慢速模型（本机 oMLX 推理）按后端声明的 requestTimeoutMs 预算放宽
  const effectiveTimeoutMs = resolveRequestTimeout(extractModelId(body), timeoutMs);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), effectiveTimeoutMs);

  const targetUrl = buildUrl(url);

  try {
    const response = await fetch(targetUrl, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken()}`,
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      // 尝试读取后端返回的错误消息
      let errorMessage = `HTTP ${response.status}: ${response.statusText}`;
      try {
        const errorData = await response.json();
        if (
          errorData &&
          typeof errorData === 'object' &&
          'message' in errorData &&
          errorData.message
        ) {
          errorMessage = String(errorData.message);
        }
      } catch {
        // 如果无法解析 JSON，保持默认错误消息
      }
      console.error(`[pilot-api] 请求失败 ${method} ${targetUrl}: ${errorMessage}`);
      throw Object.assign(new Error(errorMessage), { status: response.status });
    }

    const json = await response.json();
    const result = unwrap<T>(json);

    if (result.success === false) {
      const errMsg = result.error || result.message || '请求失败';
      console.error(`[pilot-api] 业务失败 ${method} ${targetUrl}: ${errMsg}`);
      throw new Error(errMsg);
    }

    return result;
  } catch (error) {
    clearTimeout(timeoutId);
    if (error instanceof Error) {
      if (error.name === 'AbortError') {
        throw new Error('请求超时');
      }
      throw error;
    }
    throw new Error('未知错误');
  }
}
