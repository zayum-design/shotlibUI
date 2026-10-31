/**
 * 工作流同步 API
 */
import { buildUrl, apiRequest } from '@/shared/config/api';
import { workerSleep } from '@/shared/utils/workerTimer';

function getMemberTokenFromCookie(): string | null {
  const match = document.cookie.match(new RegExp('(^| )member_token=([^;]+)'));
  return match ? decodeURIComponent(match[2]) : null;
}

export interface SyncWorkflowRequest {
  workflowData: Record<string, any>;
}

export interface SyncWorkflowResponse {
  success: boolean;
  message: string;
  data?: {
    workflowPath: string;
    filesPath: string;
    savedImages: string[];
  };
}

/**
 * POST /api/creator/workspace/sync/{projectId}
 * 同步工作流到本地
 */
export async function syncWorkflowApi(
  projectId: string,
  workflowData: Record<string, any>,
  category?: string
): Promise<SyncWorkflowResponse> {
  const url = buildUrl('/api/creator/workspace/sync/{projectId}', { projectId });

  return apiRequest<SyncWorkflowResponse>(url, {
    method: 'POST',
    body: { workflowData, category },
  });
}

export interface SyncWorkflowToCloudRequest {
  provider: 'amazon' | 'aliyun';
  workflowData: Record<string, any>;
}

export interface SyncWorkflowToCloudResponse {
  success: boolean;
  message: string;
  data?: {
    uploaded: string[];
    failed: string[];
    urlMapping?: Record<string, string>;
    workflowData?: Record<string, any>;
  };
}

/**
 * POST /api/creator/workspace/cloud-sync/{projectId}
 * 同步工作流到云端
 */
export async function syncWorkflowToCloudApi(
  projectId: string,
  provider: 'amazon' | 'aliyun',
  workflowData: Record<string, any>,
  category?: string
): Promise<SyncWorkflowToCloudResponse> {
  const url = buildUrl('/api/creator/workspace/cloud-sync/{projectId}', { projectId });

  return apiRequest<SyncWorkflowToCloudResponse>(url, {
    method: 'POST',
    body: { provider, workflowData, category },
  });
}

/**
 * POST /api/creator/workspace/export-zip/{projectId}/start
 * + GET /api/creator/workspace/export-task/{taskId}/status
 * + GET /api/creator/workspace/export-task/{taskId}/download
 *
 * 异步三段式导出 zip（使用相对路径）。
 * 根因(2026-10-27):旧同步端点在单个请求内完成 120s+ 打包,零首字节触发
 * 浏览器 ~120s 超时断连(后端 ERR_STREAM_PREMATURE_CLOSE),导出必然失败。
 * 现改为:start 立即返回 taskId → 轮询 status 至 completed → GET 流式下载。
 * 每段连接都有即时字节,彻底消除零首字节窗口。
 */
export async function exportWorkflowZipApi(
  projectId: string,
  workflowData: Record<string, any>,
  category?: string
): Promise<void> {
  console.log(`[exportWorkflowZipApi] 发起异步导出 projectId=${projectId}, category=${category}`);
  console.log(`[exportWorkflowZipApi] workflowData 键:`, Object.keys(workflowData || {}));
  console.log(`[exportWorkflowZipApi] 请求体大小约:`, JSON.stringify({ workflowData, category }).length, 'chars');

  // ========== 第 1 段:发起导出任务(立即返回 taskId) ==========
  const startResult = await apiRequest<{
    success: boolean;
    message?: string;
    data?: { taskId: string; status: string };
  }>(
    buildUrl('/api/creator/workspace/export-zip/{projectId}/start', { projectId }),
    {
      method: 'POST',
      body: { workflowData, category },
      // start 只做任务登记(不打包),默认超时足够
    },
  );
  const taskId = startResult?.data?.taskId;
  if (!taskId) {
    console.error('[exportWorkflowZipApi] start 未返回 taskId:', startResult);
    throw new Error(startResult?.message || '发起导出失败:未返回任务ID');
  }
  console.log(`[exportWorkflowZipApi] 任务已创建 taskId=${taskId}`);

  // ========== 第 2 段:轮询任务状态 ==========
  // workerSleep:Chrome 对隐藏≥5min 的页面把主线程 timer 降为 1 次/分钟,
  // 轮询必须走 worker 定时器,否则用户切 tab 后轮询被拖到分钟级
  const POLL_INTERVAL_MS = 2000;
  const POLL_TIMEOUT_MS = 10 * 60 * 1000;
  const pollStartedAt = Date.now();
  // 容忍轮询请求偶发网络抖动(代理瞬断等),连续 3 次失败才判失败
  let consecutiveFailures = 0;

  const token = getMemberTokenFromCookie();
  const authHeaders: Record<string, string> = {};
  if (token) {
    authHeaders['Authorization'] = `Bearer ${token}`;
  }

  while (true) {
    await workerSleep(POLL_INTERVAL_MS);
    const statusUrl = buildUrl(
      '/api/creator/workspace/export-task/{taskId}/status',
      { taskId },
    );
    let statusData: {
      status: 'processing' | 'completed' | 'failed';
      error?: string;
    } | null = null;
    try {
      const res = await fetch(statusUrl, { headers: authHeaders });
      if (res.status === 404) {
        const text = await res.text();
        let serverMessage = '';
        try { serverMessage = JSON.parse(text)?.message || ''; } catch { /* 非 JSON 忽略 */ }
        throw new ExportTaskGoneError(serverMessage || '导出任务不存在或已过期');
      }
      if (!res.ok) {
        throw new Error(`查询任务状态失败: HTTP ${res.status}`);
      }
      const json = await res.json();
      // 响应是双层嵌套:外层 ResponseInterceptor 包装 { code, message, data: <controller返回值> },
      // 内层 controller 返回 { success, data: <任务状态> } —— 任务状态在 json.data.data.status。
      // 兼容未被包装的形态(直接 { success, data } 或裸任务状态),防拦截器行为变化再断链。
      let payload = json?.data;
      if (
        payload &&
        typeof payload === 'object' &&
        'success' in payload &&
        payload.data &&
        typeof payload.data === 'object'
      ) {
        payload = payload.data;
      }
      statusData = payload ?? null;
      consecutiveFailures = 0;
    } catch (e) {
      if (e instanceof ExportTaskGoneError) throw e;
      consecutiveFailures++;
      console.warn(
        `[exportWorkflowZipApi] 轮询失败(第 ${consecutiveFailures} 次):`,
        e instanceof Error ? e.message : e,
      );
      if (consecutiveFailures >= 3) {
        throw new Error(`查询任务状态连续失败: ${e instanceof Error ? e.message : '未知错误'}`);
      }
      continue;
    }

    if (!statusData) {
      throw new Error('查询任务状态失败: 响应缺少 data');
    }
    // 非法枚举显式报错,防止解析层级再漂移时静默空转到超时
    if (
      statusData.status !== 'processing' &&
      statusData.status !== 'completed' &&
      statusData.status !== 'failed'
    ) {
      console.error('[exportWorkflowZipApi] 状态响应结构异常:', statusData);
      throw new Error(
        `查询任务状态失败: 未知的 status="${String(statusData.status)}"`,
      );
    }
    if (statusData.status === 'completed') {
      console.log(
        `[exportWorkflowZipApi] 打包完成 taskId=${taskId}, 轮询耗时=${Date.now() - pollStartedAt}ms`,
      );
      break;
    }
    if (statusData.status === 'failed') {
      throw new Error(statusData.error || '后台打包失败');
    }
    if (Date.now() - pollStartedAt > POLL_TIMEOUT_MS) {
      console.error(`[exportWorkflowZipApi] 轮询超时 taskId=${taskId}`);
      throw new Error(`打包超时（超过 ${POLL_TIMEOUT_MS / 60000} 分钟），请稍后重试`);
    }
  }

  // ========== 第 3 段:下载 zip(浏览器原生导航下载) ==========
  // 弃 fetch+blob:实测 1.9GB blob 经 createObjectURL+a.click 在 Chrome 静默失败
  // (后端 200 完整传完 3.3s,浏览器无下载弹窗)——大 blob 接近 Chrome blob URL 上限的
  // 已知坑。原生导航下载由浏览器下载管理器流式落盘,有进度条,零内存压力。
  // 开源版 download 端点无鉴权(CreatorAwareJwtAuthGuard 注入固定 memberId),直链可访问;
  // a.download 属性 + 后端 Content-Disposition: attachment 双保险触发另存为,页面不跳转。
  const downloadUrl = buildUrl(
    '/api/creator/workspace/export-task/{taskId}/download',
    { taskId },
  );
  const a = document.createElement('a');
  a.href = downloadUrl;
  a.download = `${projectId}.zip`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  console.log(`[exportWorkflowZipApi] 已触发浏览器原生下载: ${downloadUrl}`);
}

/** 任务不存在/已过期——区分于普通网络错误,不做失败重试直接终止 */
class ExportTaskGoneError extends Error {}

// ============ 场景分镜生成 API ============
