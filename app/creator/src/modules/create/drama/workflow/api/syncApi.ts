/**
 * 工作流同步 API
 */
import { buildUrl, apiRequest } from '@/shared/config/api';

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
 * POST /api/creator/workspace/export-zip/{projectId}
 * 导出工作流为 zip 打包文件（使用相对路径）
 */
export async function exportWorkflowZipApi(
  projectId: string,
  workflowData: Record<string, any>,
  category?: string
): Promise<void> {
  const url = buildUrl('/api/creator/workspace/export-zip/{projectId}', { projectId });
  console.log(`[exportWorkflowZipApi] 请求 URL=${url}, category=${category}`);
  console.log(`[exportWorkflowZipApi] workflowData 键:`, Object.keys(workflowData || {}));
  console.log(`[exportWorkflowZipApi] 请求体大小约:`, JSON.stringify({ workflowData, category }).length, 'chars');

  const token = getMemberTokenFromCookie();
  const authHeaders: Record<string, string> = {};
  if (token) {
    authHeaders['Authorization'] = `Bearer ${token}`;
  }

  // 导出涉及后端下载多个资产并打包 zip，耗时可能较长；
  // 但必须设置上限，避免后端某个资产下载卡死时前端 fetch 永久挂起（UI 一直“同步中”）。
  // 5 分钟覆盖正常导出，超时则进入 catch 提示用户重试。
  const EXPORT_ZIP_TIMEOUT = 5 * 60 * 1000;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), EXPORT_ZIP_TIMEOUT);

  try {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify({ workflowData, category }),
        signal: controller.signal,
      });
    } catch (e) {
      console.error(`[exportWorkflowZipApi] fetch 异常:`, e);
      if (controller.signal.aborted) {
        throw new Error(`下载超时（${EXPORT_ZIP_TIMEOUT / 1000}s），请稍后重试`);
      }
      throw e;
    }

    console.log(`[exportWorkflowZipApi] 响应 status=${response.status}, statusText=${response.statusText}, ok=${response.ok}`);
    console.log(`[exportWorkflowZipApi] 响应 headers:`, Object.fromEntries(response.headers.entries()));

    if (!response.ok) {
      const text = await response.text();
      console.error(`[exportWorkflowZipApi] 响应错误 body:`, text.substring(0, 500));
      // 优先展示后端返回的业务错误 message（如 413「请求体过大」），无 body 时回退状态码
      let serverMessage = '';
      try {
        serverMessage = JSON.parse(text)?.message || '';
      } catch { /* 非 JSON body（如网关 HTML）忽略 */ }
      throw new Error(
        serverMessage || `HTTP ${response.status}: ${response.statusText}`,
      );
    }

    console.log(`[exportWorkflowZipApi] 开始读取 blob...`);
    let blob: Blob;
    try {
      blob = await response.blob();
    } catch (e) {
      console.error(`[exportWorkflowZipApi] response.blob() 异常:`, e);
      if (controller.signal.aborted) {
        throw new Error(`下载超时（${EXPORT_ZIP_TIMEOUT / 1000}s），请稍后重试`);
      }
      throw e;
    }
    console.log(`[exportWorkflowZipApi] blob 大小=${blob.size}, type=${blob.type}`);

    const downloadUrl = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = downloadUrl;
    a.download = `${projectId}.zip`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.URL.revokeObjectURL(downloadUrl);
    console.log(`[exportWorkflowZipApi] 下载已触发`);
  } finally {
    clearTimeout(timeoutId);
  }
}

// ============ 场景分镜生成 API ============
