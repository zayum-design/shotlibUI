/**
 * API 配置文件
 * 相对路径，通过 Vite 代理转发
 */

import { resolveRequestTimeout } from '../utils/modelTimeout';

// API 路径前缀 - 从环境变量读取
// 开发环境下使用相对路径 /api，Vite 代理会转发到 localhost:3000
// 生产环境下可设置 VITE_API_BASE_URL 为完整后端地址（如 https://api.shotlib.com）
// 若前后端同域，保持空字符串即可
export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || "";

// 请求超时时间（毫秒）
export const API_TIMEOUT = 180000;

// API 端点
export const API_ENDPOINTS = {
  // 剧本相关
  SCRIPT_GENERATE: "/api/creator/script/generate",
  SCRIPT_PARSE: "/api/creator/script/parse",
  SCRIPT_REVIEW: "/api/creator/script/review",
  SCRIPT_REVIEW_ASSETS: "/api/creator/script/review-assets",
  SCRIPT_REVIEW_EPISODES: "/api/creator/script/review-episodes",
  SCRIPT_REWRITE_PROMPT: "/api/creator/script/rewrite-prompt",

  // 角色图像相关
  CHARACTER_AVATAR: "/api/creator/character/{id}/avatar",
  CHARACTER_VIEWS: "/api/creator/character/{id}/views",
  CHARACTER_VIEW_REGENERATE:
    "/api/creator/character/{characterId}/fullbody/{viewType}",
  CHARACTER_EXPAND_VIEW: "/api/creator/character/{id}/expand-view",
  CHARACTER_PORTRAIT: "/api/creator/character/{id}/portrait",

  // 音色设计
  VOICE_DESIGN: "/api/creator/voice/design",

  // 场景图像相关
  SCENE_IMAGE_GENERATE: "/api/creator/image-processing/generate",

  // 片段相关
  EPISODE_GENERATE: "/api/creator/episode/generate",
  EPISODE_GENERATE_SYNOPSIS: "/api/creator/episode/generate-synopsis",
  EPISODE_REGENERATE_SHOTS: "/api/creator/episode/regenerate-shots",
  EPISODE_REGENERATE_SHOTS_STREAM: "/api/creator/episode/regenerate-shots-stream",
  EPISODE_VIDEO: "/api/creator/episode/{id}/video",
  EPISODE_VIDEO_WITH_FRAMES: "/api/creator/episode/{id}/video-with-frames",
  EPISODE_VIDEO_WITH_REFERENCES:
    "/api/creator/episode/{id}/video-with-references",
  EPISODE_VIDEO_TASK: "/api/creator/episode/{id}/video-task/{taskId}",
  EPISODE_MINIMAXH3_IR_RESET: "/api/creator/episode/{id}/minimaxh3-ir-reset",
  EPISODE_MINIMAXH3_IR_DETAIL: "/api/creator/episode/{id}/minimaxh3-ir-detail",
  EPISODE_MINIMAXH3_IR_PREPROCESS: "/api/creator/episode/{id}/minimaxh3-ir-preprocess",
  EPISODE_MINIMAXH3_IR_CHECK_CACHE: "/api/creator/episode/minimaxh3-ir/check-cache",
  MINIMAXH3_IR_LOGS: "/api/creator/episode/minimaxh3-ir/logs",
  MINIMAXH3_IR_STATUS: "/api/creator/episode/minimaxh3-ir/status",
  MINIMAXH3_IR_EXPORT: "/api/creator/episode/minimaxh3-ir/export",
  MINIMAXH3_IR_IMPORT: "/api/creator/episode/minimaxh3-ir/import",
  EPISODE_FIRST_FRAME: "/api/creator/episode/{id}/first-frame",
  EPISODE_LAST_FRAME: "/api/creator/episode/{id}/last-frame",
  EPISODE_COMPOSE: "/api/creator/episode/compose",

  // 模型列表
  MODELS_LIST: "/api/creator/models",
  // 热门剧本
  HOT_SCRIPTS: "/api/creator/script/hot",
  // 电影风格（智能体类型）
  AGENT_TYPES: "/api/creator/script/agent-types",
  /** 画风按素材子分类的系统提示词（头像/形象照多视图/场景/道具 四段互不干扰） */
  ART_STYLE_HINTS: "/api/creator/script/art-style-hints",
  ART_STYLE_PROMPTS: "/api/creator/script/art-style-prompts",
  FUSE_STYLE: "/api/creator/script/fuse-style",
  // AI 技能
  SKILLS: "/api/creator/script/skills",
  // 剧本类型
  SCRIPT_GENRES: "/api/creator/script/genres",
  // 分集发展方向预设
  DEVELOPMENT_DIRECTIONS: "/api/creator/script/development-directions",

  // 用户素材管理
  USER_MATERIALS_LIST: "/api/creator/user-materials",
  USER_MATERIALS_REAL_PERSON_VERIFY_START:
    "/api/creator/user-materials/real-person/verify/start",
  USER_MATERIALS_REAL_PERSON_VERIFY_POLL:
    "/api/creator/user-materials/real-person/verify/poll",
  USER_MATERIALS_REAL_PERSON_VERIFY_COMPLETE:
    "/api/creator/user-materials/real-person/verify/complete",
  USER_MATERIALS_REAL_PERSON_EXISTING:
    "/api/creator/user-materials/real-person/verify/existing",
  USER_MATERIALS_REAL_PERSON_CREATE:
    "/api/creator/user-materials/real-person/create",
  USER_MATERIALS_DELETE: "/api/creator/user-materials/{id}",
} as const;

// 构建完整 URL
export const buildUrl = (
  endpoint: string,
  params?: Record<string, string>,
): string => {
  let url = endpoint;

  if (params) {
    Object.entries(params).forEach(([key, value]) => {
      url = url.replace(`{${key}}`, value);
    });
  }

  // 拼接 API 基础 URL
  if (API_BASE_URL) {
    // 使用 URL 构造函数确保正确的拼接
    try {
      return new URL(url, API_BASE_URL).href;
    } catch {
      // 如果 URL 构造函数失败，则简单拼接
      const base = API_BASE_URL.endsWith("/")
        ? API_BASE_URL.slice(0, -1)
        : API_BASE_URL;
      const path = url.startsWith("/") ? url : "/" + url;
      return base + path;
    }
  }

  return url;
};

// 请求配置
export interface RequestConfig {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: unknown;
  timeout?: number;
  /** 敏感请求(如会员个人密钥设定):不把 body/response 写进 logStore,防密钥留在前端日志面板 */
  redactLog?: boolean;
}

/**
 * 带日志的 fetch 配置。
 * 与 RequestConfig 区别：保留原始 fetch 的 RequestInit 能力（如 FormData），不解包响应。
 */
export interface LoggedFetchOptions extends RequestInit {
  /** 日志来源标识，默认 'api-request' */
  source?: string;
  /** 模型 ID，用于日志展示 */
  model?: string;
  /** 厂商 ID，用于日志展示 */
  vendor?: string;
  /** 超时时间（毫秒），默认 180000 */
  timeout?: number;
  /** 是否跳过读取响应体（用于 SSE 等流式响应） */
  skipResponseBody?: boolean;
}

// 从 cookie 读取 member_token（支持跨子域名/跨端口 SSO）
export function getMemberTokenFromCookie(): string | null {
  const match = document.cookie.match(new RegExp("(^| )member_token=([^;]+)"));
  return match ? decodeURIComponent(match[2]) : null;
}

/**
 * 登录 token 的本地兜底存储 key。
 *
 * 为什么需要：token 原本只存在 cookie 里，而 cookie 在某些环境会存不住——
 * 最典型是**明文 origin**（如 http://192.168.x.x:5177）下后端误加 Secure 标记，
 * 浏览器直接丢弃 cookie ⇒ 前端读不到 token ⇒ 登录后所有接口 401。
 * 兜底存一份到 localStorage，登录态不再单点依赖 cookie。
 */
const TOKEN_STORAGE_KEY = "shotlib_member_token";

/**
 * 读取登录 token：**cookie 优先**，localStorage 兜底
 *
 * ⚠️ 本段注释必须与实现保持一致（改实现前先改这里）：
 *   实现是「先读 member_token cookie，读不到再读 localStorage」。
 *
 * 为什么是 cookie 优先（2026-11-23 复审修正）：
 * - 后端 member-jwt.guard 的 extractToken 是「Authorization 头优先于 cookie」，
 *   所以前端塞进请求头的 token 决定实际身份。
 *   手机扫码免登路径：后端 tickets/redeem **只种 member_token cookie**，
 *   前端全程不写 localStorage ⇒ localStorage 里若留着旧 token（同一台设备换账号/旧登录），
 *   localStorage 优先 ⇒ 请求头带旧 token 覆盖新 cookie ⇒ 401 ⇒ 被强制登出，免登直接失效。
 * - 「过期 cookie 盖住新 token ⇒ 全站 401」这个风险在当前实现里不会发生：
 *   仓库里**没有**「刷新 token 后只写 localStorage」的流程 ——
 *   setAuthToken 只在登录成功时调用（与后端种 cookie 的是同一个 JWT），
 *   登出/登录失效时两处一起清 ⇒ 不会出现「cookie 是旧 token、localStorage 是新 token」的分叉；
 *   反过来若改成 localStorage 优先，就会把「localStorage 旧 token」盖住「cookie 新 token」
 *   （扫码免登 / 后端续期 cookie 的场景）→ 401 全站掉线。
 * - 保留 localStorage 兜底：cookie 在明文 origin 等场景会存不住（后端误加 Secure），
 *   只靠 cookie 会「登录成功又弹回登录页」。
 *   ⚠️ 兜底只在**取不到 cookie**时生效（cookie 缺失，而不是 cookie 已过期）。
 */
export function getAuthToken(): string | null {
  // cookie 优先：与后端种 cookie 的登录 / 扫码免登路径保持同一份身份
  const fromCookie = getMemberTokenFromCookie();
  if (fromCookie) return fromCookie;
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    /* ignore */
  }
  return null;
}

/** 写入/清除本地兜底 token */
export function setAuthToken(token: string | null): void {
  try {
    if (token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    /* ignore（隐私模式等场景 localStorage 不可用时只靠 cookie） */
  }
}

/** 清除本地兜底 token（登出 / 登录态失效时调用） */
export function clearAuthToken(): void {
  setAuthToken(null);
}

// 从嵌套响应中提取原始模型响应
function extractRawResponse(responseData: unknown): unknown {
  if (!responseData || typeof responseData !== "object") return undefined;
  const outer = responseData as Record<string, unknown>;
  const inner = outer.data;
  if (!inner || typeof inner !== "object") return undefined;
  const innerObj = inner as Record<string, unknown>;
  const metadata = innerObj.metadata;
  if (!metadata || typeof metadata !== "object") return undefined;
  return (metadata as Record<string, unknown>).rawResponse;
}

/**
 * 从请求体推断模型 ID
 * 用于日志展示 + 模型级超时预算（慢速模型按 model.json 声明的预算放宽超时）
 * 请求体可能是对象，也可能已是 JSON 字符串（SSE 场景）
 */
function extractModelId(body: unknown): string | undefined {
  if (!body) return undefined;
  if (typeof body === 'string') {
    const trimmed = body.trim();
    if (!trimmed.startsWith('{')) return undefined;
    try {
      return extractModelId(JSON.parse(trimmed));
    } catch {
      return undefined;
    }
  }
  if (typeof body !== 'object') return undefined;
  const bodyObj = body as Record<string, unknown>;
  if ('model' in bodyObj && typeof bodyObj.model === 'string') return bodyObj.model;
  if ('modelId' in bodyObj && typeof bodyObj.modelId === 'string') return bodyObj.modelId;
  return undefined;
}

// 通用请求函数
export async function apiRequest<T>(
  url: string,
  config: RequestConfig = {},
): Promise<T> {
  const { method = "GET", headers = {}, body, timeout = API_TIMEOUT, redactLog = false } = config;

  // 模型级超时预算：模型声明了更长的时长预算时按预算放宽（公共层不含厂商知识）
  const requestModelId = extractModelId(body);
  const effectiveTimeout = resolveRequestTimeout(requestModelId, timeout);

  // 自动注入认证头
  const token = getAuthToken();
  const authHeaders: Record<string, string> = {};
  if (token) {
    authHeaders["Authorization"] = `Bearer ${token}`;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), effectiveTimeout);

  // 记录请求开始
  const startTime = Date.now();
  let logId: string | undefined;

  // 解析为完整 URL：生产环境拼接 VITE_API_BASE_URL，开发环境保持相对路径走 Vite 代理
  const targetUrl = buildUrl(url);

  try {
    // 导入logStore（动态导入以避免循环依赖）
    const { useLogStore } = await import("../stores/logStore");
    const addLog = useLogStore.getState().addLog;

    // 从请求体推断模型信息
    const model = requestModelId;
    logId = `${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;

    addLog({
      level: "info",
      source: "api-request",
      model,
      url: targetUrl,
      method,
      // 敏感请求不记录 body(密钥不进前端日志面板)
      request: redactLog ? undefined : body,
      message: `开始 ${method} 请求到 ${targetUrl}`,
    });

    const response = await fetch(targetUrl, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      // 尝试读取后端返回的错误消息
      let errorMessage = `HTTP ${response.status}: ${response.statusText}`;
      let retryAfter: number | undefined;
      try {
        const errorData = await response.json();
        if (
          errorData &&
          typeof errorData === "object" &&
          "message" in errorData &&
          errorData.message
        ) {
          errorMessage = errorData.message;
        }
        // 429 速率限制：读取 retryAfter 信息
        if (response.status === 429 && errorData?.retryAfter) {
          retryAfter = errorData.retryAfter;
        }
      } catch {
        // 如果无法解析 JSON，保持默认错误消息
      }

      // 401 登录失效（被踢下线/JWT 过期/账号禁用）：派发全局事件，由 authStore 统一强制登出并弹登录框
      if (response.status === 401) {
        try {
          window.dispatchEvent(
            new CustomEvent('shotlib:auth-invalid', { detail: { message: errorMessage } }),
          );
        } catch { /* ignore */ }
      }

      // 423 项目创作锁：Skill 正在独占编辑，派发全局事件让两端切只读并提示
      if (response.status === 423) {
        try {
          window.dispatchEvent(
            new CustomEvent('shotlib:project-edit-locked', {
              detail: { message: errorMessage },
            }),
          );
        } catch { /* ignore */ }
      }

      // 503 维护模式:系统升级中,弹全屏升级遮罩(所有功能暂停),不作为普通错误抛出
      if (response.status === 503) {
        try {
          window.dispatchEvent(new CustomEvent('shotlib:maintenance'));
        } catch { /* ignore */ }
        // 维护期间挂起请求(不 reject 触发连环错误弹窗),遮罩恢复后会刷新页面
        await new Promise(() => { /* 挂起至页面刷新 */ });
      }

      // 429 自动重试：等待 retryAfter 秒后重试一次
      if (response.status === 429 && retryAfter && retryAfter > 0) {
        const waitMs = Math.min(retryAfter * 1000, 30000); // 最多等 30 秒
        addLog({
          level: "warning",
          source: "api-request",
          model,
          url: targetUrl,
          method,
          request: body,
          message: `429 速率限制，${retryAfter}s 后自动重试`,
          duration: Date.now() - startTime,
        });
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        // 递归重试一次
        return apiRequest<T>(url, config);
      }

      throw Object.assign(new Error(errorMessage), { status: response.status });
    }

    const responseData = await response.json();
    const duration = Date.now() - startTime;
    const rawResponse = extractRawResponse(responseData);

    // 记录成功响应
    addLog({
      level: "success",
      source: "api-request",
      model,
      url: targetUrl,
      method,
      request: redactLog ? undefined : body,
      response: redactLog ? undefined : responseData,
      rawResponse: redactLog ? undefined : rawResponse,
      message: `${method} 请求成功 (${duration}ms)`,
      duration,
    });

    // 自动解包后端 ResponseInterceptor 格式: { code, message, data: { success, data } }
    // 只对 creator controller 返回的 { success, data } 嵌套格式进行解包
    if (
      responseData &&
      typeof responseData === "object" &&
      "code" in responseData &&
      responseData.data !== undefined
    ) {
      const innerData = responseData.data;
      if (
        innerData &&
        typeof innerData === "object" &&
        "success" in innerData
      ) {
        return innerData as T;
      }
    }

    return responseData as T;
  } catch (error) {
    clearTimeout(timeoutId);
    const duration = Date.now() - startTime;

    // 记录错误
    if (logId) {
      const { useLogStore } = await import("../stores/logStore");
      const addLog = useLogStore.getState().addLog;

      // 从请求体推断模型信息
      let model: string | undefined;
      if (body && typeof body === "object" && body !== null) {
        const bodyObj = body as Record<string, unknown>;
        if ("model" in bodyObj && typeof bodyObj.model === "string") {
          model = bodyObj.model;
        } else if (
          "modelId" in bodyObj &&
          typeof bodyObj.modelId === "string"
        ) {
          model = bodyObj.modelId;
        }
      }
      addLog({
        level: "error",
        source: "api-request",
        model,
        url: targetUrl,
        method,
        request: redactLog ? undefined : body,
        error: error instanceof Error ? error.message : error,
        message: `${method} 请求失败: ${error instanceof Error ? error.message : "未知错误"}`,
        duration,
      });
    }

    if (error instanceof Error) {
      if (error.name === "AbortError") {
        throw new Error("请求超时");
      }
      throw error;
    }

    throw new Error("未知错误");
  }
}

/** 日志中的请求体摘要:FormData 记录字段与文件名,Blob 记录类型与大小,其余原样 */
function summarizeBodyForLog(body: unknown): unknown {
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    const summary: Record<string, unknown> = { __formData: true };
    formDataEntries(body).forEach(([key, value]) => {
      summary[key] =
        value instanceof File
          ? { file: value.name, size: value.size, type: value.type }
          : value;
    });
    return summary;
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return { __blob: true, size: body.size, type: body.type };
  }
  return body;
}

/** 兼容遍历 FormData 条目(env 无 FormData.entries 时降级) */
function formDataEntries(form: FormData): Array<[string, FormDataEntryValue]> {
  try {
    return Array.from(form.entries());
  } catch {
    return [];
  }
}

/**
 * 带日志的 fetch 封装。
 *
 * 与 apiRequest 的区别：
 * - 不解包后端 ResponseInterceptor 格式，保持原始 fetch 行为，调用方自行解析响应
 * - 保留 RequestInit 全部能力，支持 FormData、Blob 等非 JSON 请求体
 * - 自动注入 member_token 认证头
 * - 自动记录请求/响应日志到 LogPanel
 */
export async function loggedFetch(
  url: string,
  options: LoggedFetchOptions = {},
): Promise<Response> {
  const {
    source = "api-request",
    model,
    vendor,
    timeout = API_TIMEOUT,
    skipResponseBody,
    headers: customHeaders,
    ...rest
  } = options;

  const token = getAuthToken();
  const authHeaders: Record<string, string> = {};
  if (token) {
    authHeaders["Authorization"] = `Bearer ${token}`;
  }

  // 模型级超时预算：模型声明了更长的时长预算时按预算放宽（公共层不含厂商知识）
  const requestModelId = model ?? extractModelId(rest.body);
  const effectiveTimeout = resolveRequestTimeout(requestModelId, timeout);

  const targetUrl = buildUrl(url);
  const method = options.method || "GET";
  const startTime = Date.now();
  let logAdded = false;
  const requestForLog = summarizeBodyForLog(options.body);

  const { useLogStore } = await import("../stores/logStore");
  const addLog = useLogStore.getState().addLog;

  try {
    addLog({
      level: "info",
      source,
      model,
      vendor,
      url: targetUrl,
      method,
      request: requestForLog,
      message: `开始 ${method} 请求到 ${targetUrl}`,
    });
    logAdded = true;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), effectiveTimeout);

    const response = await fetch(targetUrl, {
      ...rest,
      headers: {
        ...authHeaders,
        ...(customHeaders || {}),
      } as HeadersInit,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    const duration = Date.now() - startTime;

    // 非流式响应：克隆并读取 JSON 用于日志展示；流式响应仅记录状态，不消费 body
    let responseData: unknown;
    if (!skipResponseBody) {
      const clonedResponse = response.clone();
      try {
        responseData = await clonedResponse.json();
      } catch {
        responseData = undefined;
      }
    }

    addLog({
      level: response.ok ? "success" : "error",
      source,
      model,
      vendor,
      url: targetUrl,
      method,
      request: requestForLog,
      response: skipResponseBody ? { stream: true, status: response.status } : responseData,
      message: response.ok
        ? `${method} 请求成功 (${duration}ms)`
        : `${method} 请求失败: HTTP ${response.status}`,
      duration,
    });

    // 401 登录失效：派发全局事件，由 authStore 统一强制登出（与 apiRequest 行为一致）
    if (response.status === 401) {
      let authErrorMessage = "登录状态已失效，请重新登录";
      try {
        const errorData = await response.clone().json();
        if (errorData && typeof errorData === "object" && errorData.message) {
          authErrorMessage = errorData.message;
        }
      } catch { /* ignore */ }
      try {
        window.dispatchEvent(
          new CustomEvent("shotlib:auth-invalid", { detail: { message: authErrorMessage } }),
        );
      } catch { /* ignore */ }
    }

    return response;
  } catch (error) {
    if (logAdded) {
      const duration = Date.now() - startTime;
      addLog({
        level: "error",
        source,
        model,
        vendor,
        url: targetUrl,
        method,
        request: requestForLog,
        error: error instanceof Error ? error.message : error,
        message: `${method} 请求失败: ${error instanceof Error ? error.message : "未知错误"}`,
        duration,
      });
    }

    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("请求超时");
    }
    throw error;
  }
}
