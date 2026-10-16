import {
  apiRequest,
  loggedFetch,
  buildUrl,
} from '@/shared/config/api';
import type {
  CreateSessionResult,
  GenerateMode,
  GenerateRecord,
  GenerateResult,
  GenerateSize,
  ReferenceAsset,
  SessionData,
  SessionMeta,
  VideoReferenceMode,
} from '../types';

/**
 * generate 模块 API 封装（真实接口）。
 * 前缀 /api/creator/generate；模型清单复用 /api/creator/models；参考图上传复用 /api/creator/upload。
 * 生成接口为"提交 + 轮询"：POST /generate 返回 record（视频 results pending+taskId），
 * 前端轮询 GET /records/:recordId 直到全部完成。
 */
export const GENERATE_API_BASE = '/api/creator/generate';

/** 模型项（GET /api/creator/models 返回，按 type 过滤） */
export interface ModelItem {
  id: string;
  name: string;
  type: 'text' | 'image' | 'video' | 'music' | 'voice';
  /** 模型能力描述（model.json variant.description，下拉框 hover 时展示） */
  description?: string;
  /** 积分单价（图片按张、视频按秒） */
  creditPrice?: number;
  /** 视频 1080p 积分单价 */
  creditPrice1080p?: number;
  /** 按输出分辨率区分的积分单价（积分/秒），优先于 creditPrice1080p/creditPrice */
  resolutionPrices?: Record<string, { price?: number; credit_price?: number }>;
  /** 计费类型：per_image / per_second / per_track 等 */
  priceType?: string;
  /** 视频时长配置 */
  duration?: { min: number; max: number; default: number; allowAuto: boolean };
  /** 模型能力支持配置（比例/分辨率/参考模式等） */
  supports?: Record<string, unknown>;
  provider?: string;
}

/** 响应解包辅助：apiRequest 返回 { success, data }，取 data */
async function unwrap<T>(
  p: Promise<{ success: boolean; data: T }>,
): Promise<T> {
  const r = await p;
  return r.data;
}

// ==================== 模型清单 ====================

/** 拉取模型列表并按 type 过滤出图片/视频两组 */
export async function fetchModelsApi(): Promise<{
  image: ModelItem[];
  video: ModelItem[];
}> {
  const r = await apiRequest<{
    success: boolean;
    data: { models: ModelItem[] };
  }>(buildUrl('/api/creator/models'));
  const models = r.data?.models ?? [];
  return {
    image: models.filter((m) => m.type === 'image'),
    video: models.filter((m) => m.type === 'video'),
  };
}

// ==================== 参考图上传 ====================

/**
 * 上传参考素材并创建 asset 行，返回 { assetId, url }。
 * 图片走 image-assets/upload 一步创建；视频/音频先上传得 url 再创建 asset 行。
 */
export async function uploadReferenceApi(
  file: File,
  projectId: string,
  assetType: string = 'reference_image',
): Promise<{ assetId: string; url: string }> {
  const isImage = file.type.startsWith('image/');

  if (isImage) {
    // 图片：image-assets/upload 一步上传并创建 asset
    const form = new FormData();
    form.append('file', file);
    form.append('asset_type', assetType);
    const res = await loggedFetch(
      `/api/creator/projects/${projectId}/image-assets/upload`,
      {
        method: 'POST',
        body: form,
        source: 'api-request',
      },
    );
    if (!res.ok) throw new Error(`上传失败: ${res.status}`);
    const json = await res.json();
    // 响应结构：{ code, message, data: { success, data: { assetId, url, filename } } }
    const assetId = json?.data?.data?.assetId;
    const url = json?.data?.data?.url;
    if (assetId && url) return { assetId, url };
    throw new Error('上传失败：未返回 assetId');
  }

  // 视频/音频：先上传得 url，再创建 asset 行
  const form = new FormData();
  form.append('file', file);
  form.append('module', 'generate');
  form.append('category', 'reference');
  const res = await loggedFetch('/api/creator/upload', {
    method: 'POST',
    body: form,
    source: 'api-request',
  });
  if (!res.ok) throw new Error(`上传失败: ${res.status}`);
  const json = await res.json();
  const inner = json?.data;
  const url = inner?.data?.url || inner?.url;
  if (!url) throw new Error('上传失败：未返回 URL');
  // 创建 asset 行
  const createRes = await apiRequest<{
    success: boolean;
    data: Array<{ asset_key?: string; id?: string }>;
  }>(buildUrl(`/api/creator/projects/${projectId}/image-assets`), {
    method: 'POST',
    body: {
      assets: [{ asset_type: assetType, original_url: url, source: 'upload' }],
    },
  });
  const assets = createRes.data || [];
  const assetId = assets[0]?.asset_key || assets[0]?.id;
  if (!assetId) throw new Error('创建资产失败');
  return { assetId, url };
}

/** 批量解析 assetId -> { url, data }（含 data.seedance 合规信息） */
export async function resolveImageAssetsApi(
  projectId: string,
  assetIds: string[],
): Promise<
  Record<string, { url: string; data?: Record<string, any> }>
> {
  if (!assetIds.length) return {};
  const r = await apiRequest<{
    success: boolean;
    data: Record<string, { url: string; data?: Record<string, any> }>;
  }>(buildUrl(`/api/creator/projects/${projectId}/image-assets/resolve`), {
    method: 'POST',
    body: { asset_ids: assetIds },
  });
  return r.data || {};
}

/** 合并 patch 到 asset 行 data（合规检查写 data.seedance 用） */
export async function patchImageAssetDataApi(
  projectId: string,
  assetKey: string,
  patch: Record<string, any>,
): Promise<boolean> {
  const r = await apiRequest<{ success: boolean; updated: boolean }>(
    buildUrl(
      `/api/creator/projects/${projectId}/image-assets/${assetKey}/data`,
    ),
    { method: 'PUT', body: { patch } },
  );
  return r.updated === true;
}

/** 由已有 url 创建 asset 行（用户素材库引用），返回 { assetId, url } */
export async function createAssetFromUrlApi(
  projectId: string,
  url: string,
  assetType: string = 'reference_image',
): Promise<{ assetId: string; url: string }> {
  const r = await apiRequest<{
    success: boolean;
    data: Array<{ asset_key?: string; id?: string }>;
  }>(buildUrl(`/api/creator/projects/${projectId}/image-assets`), {
    method: 'POST',
    body: {
      assets: [{ asset_type: assetType, original_url: url, source: 'library' }],
    },
  });
  const assets = r.data || [];
  const assetId = assets[0]?.asset_key || assets[0]?.id || '';
  if (!assetId) throw new Error('创建资产失败');
  return { assetId, url };
}

// ==================== 项目 ====================

/** 项目元信息（项目列表项） */
export interface ProjectMeta {
  id: string;
  name: string;
  /** 活跃（未删除）会话数 */
  sessionCount: number;
  updatedAt: string;
  createdAt: string;
}

/** 列出项目（status=trashed 查回收站） */
export async function listProjectsApi(
  status?: 'active' | 'trashed',
): Promise<ProjectMeta[]> {
  const qs = status ? `?status=${status}` : '';
  return unwrap(
    apiRequest<{ success: boolean; data: ProjectMeta[] }>(
      buildUrl(`${GENERATE_API_BASE}/projects${qs}`),
    ),
  );
}

/** 新建项目 */
export async function createProjectApi(
  name: string,
): Promise<{ id: string; name: string }> {
  return unwrap(
    apiRequest<{ success: boolean; data: { id: string; name: string } }>(
      buildUrl(`${GENERATE_API_BASE}/projects`),
      { method: 'POST', body: { name } },
    ),
  );
}

/** 重命名项目 */
export async function renameProjectApi(
  projectId: string,
  name: string,
): Promise<void> {
  await unwrap(
    apiRequest<{ success: boolean; data: { ok: boolean } }>(
      buildUrl(`${GENERATE_API_BASE}/projects/${projectId}`),
      { method: 'PATCH', body: { name } },
    ),
  );
}

/** 删除项目（软删除，入回收站） */
export async function deleteProjectApi(projectId: string): Promise<void> {
  await unwrap(
    apiRequest<{ success: boolean; data: { ok: boolean } }>(
      buildUrl(`${GENERATE_API_BASE}/projects/${projectId}`),
      { method: 'DELETE' },
    ),
  );
}

/** 恢复项目（从回收站还原） */
export async function restoreProjectApi(projectId: string): Promise<void> {
  await unwrap(
    apiRequest<{ success: boolean; data: { ok: boolean } }>(
      buildUrl(`${GENERATE_API_BASE}/projects/${projectId}/restore`),
      { method: 'PATCH' },
    ),
  );
}

/** 永久删除项目（物理删除项目及其下所有会话） */
export async function purgeProjectApi(projectId: string): Promise<void> {
  await unwrap(
    apiRequest<{ success: boolean; data: { ok: boolean } }>(
      buildUrl(`${GENERATE_API_BASE}/projects/${projectId}/purge`),
      { method: 'DELETE' },
    ),
  );
}

// ==================== 会话 CRUD ====================

/** 新建会话（无 projectId 时后端自动建 project） */
export async function createSessionApi(
  title = '新对话',
  projectId?: string,
): Promise<CreateSessionResult> {
  return unwrap(
    apiRequest<{ success: boolean; data: CreateSessionResult }>(
      buildUrl(`${GENERATE_API_BASE}/sessions`),
      { method: 'POST', body: { title, projectId } },
    ),
  );
}

/** 列出会话（按更新时间倒序）；status=trashed 只返回回收站，默认 active */
export async function listSessionsApi(
  projectId: string,
  status?: 'active' | 'trashed',
): Promise<SessionMeta[]> {
  const query = status
    ? `?projectId=${encodeURIComponent(projectId)}&status=${status}`
    : `?projectId=${encodeURIComponent(projectId)}`;
  return unwrap(
    apiRequest<{ success: boolean; data: SessionMeta[] }>(
      buildUrl(`${GENERATE_API_BASE}/sessions${query}`),
    ),
  );
}

/** 取会话内容 */
export async function getSessionApi(
  sessionId: string,
  projectId: string,
): Promise<SessionData> {
  return unwrap(
    apiRequest<{ success: boolean; data: SessionData }>(
      buildUrl(
        `${GENERATE_API_BASE}/sessions/${sessionId}?projectId=${encodeURIComponent(projectId)}`,
      ),
    ),
  );
}

/** 重命名会话 */
export async function renameSessionApi(
  sessionId: string,
  projectId: string,
  title: string,
): Promise<SessionMeta> {
  const r = await unwrap(
    apiRequest<{ success: boolean; data: { meta: SessionMeta } }>(
      buildUrl(`${GENERATE_API_BASE}/sessions/${sessionId}`),
      { method: 'PATCH', body: { projectId, title } },
    ),
  );
  return r.meta;
}

/** 删除会话（软删除，入回收站） */
export async function deleteSessionApi(
  sessionId: string,
  projectId: string,
): Promise<void> {
  await unwrap(
    apiRequest<{ success: boolean; data: { ok: boolean } }>(
      buildUrl(
        `${GENERATE_API_BASE}/sessions/${sessionId}?projectId=${encodeURIComponent(projectId)}`,
      ),
      { method: 'DELETE' },
    ),
  );
}

/** 恢复会话（从回收站还原） */
export async function restoreSessionApi(
  sessionId: string,
  projectId: string,
): Promise<SessionMeta | null> {
  const r = await unwrap(
    apiRequest<{ success: boolean; data: { meta: SessionMeta | null } }>(
      buildUrl(
        `${GENERATE_API_BASE}/sessions/${sessionId}/restore?projectId=${encodeURIComponent(projectId)}`,
      ),
      { method: 'PATCH' },
    ),
  );
  return r.meta;
}

/** 永久删除会话（物理删除） */
export async function purgeSessionApi(
  sessionId: string,
  projectId: string,
): Promise<void> {
  await unwrap(
    apiRequest<{ success: boolean; data: { ok: boolean } }>(
      buildUrl(
        `${GENERATE_API_BASE}/sessions/${sessionId}/purge?projectId=${encodeURIComponent(projectId)}`,
      ),
      { method: 'DELETE' },
    ),
  );
}

// ==================== 生成预设 ====================

export interface GeneratePreset {
  id: string;
  mode: GenerateMode;
  text: string;
}

/** 按 mode 随机获取 4 条生成预设示例 */
export async function fetchPresetsApi(mode?: GenerateMode): Promise<GeneratePreset[]> {
  const query = mode ? `?mode=${encodeURIComponent(mode)}` : '';
  return unwrap(
    apiRequest<{ success: boolean; data: GeneratePreset[] }>(
      buildUrl(`${GENERATE_API_BASE}/presets${query}`),
    ),
  );
}

// ==================== 生成（提交 + 轮询） ====================

export interface GenerateParams {
  /** 提示词（已剥离 @ 引用标签，发给大模型用） */
  prompt: string;
  /** 原始提示词（含 @<ref> 标签，存入 record 供回填/显示 pill，不发给厂商） */
  promptRaw?: string;
  mode: GenerateMode;
  aspectRatio: string;
  model: string;
  count: number;
  references: ReferenceAsset[];
  referenceMode?: VideoReferenceMode;
  firstFrameAssetId?: string;
  lastFrameAssetId?: string;
  resolution?: string;
  duration?: number;
  size?: GenerateSize;
  projectId: string;
  sessionId: string;
}

/** 逐结果进度回调（驱动 store 更新单个 result） */
export type GenerateProgressCb = (
  recordId: string,
  resultId: string,
  patch: Partial<GenerateResult>,
) => void;

/** 轮询间隔与上限（视频生成最长 ~20 分钟） */
const POLL_INTERVAL = 5000;
const POLL_MAX_ATTEMPTS = 240;

/**
 * 提交一次生成。
 * - 立即返回 record（图片 results 已 done；视频 results pending + taskId）
 * - 若有 pending results，后台轮询 GET /records/:recordId，逐个回调 onProgress
 */
export async function generateApi(
  params: GenerateParams,
  onProgress?: GenerateProgressCb,
): Promise<GenerateRecord> {
  const r = await apiRequest<{
    success: boolean;
    data: { record: GenerateRecord };
  }>(buildUrl(`${GENERATE_API_BASE}/sessions/${params.sessionId}/generate`), {
    method: 'POST',
    body: {
      projectId: params.projectId,
      mode: params.mode,
      prompt: params.prompt,
      promptRaw: params.promptRaw,
      aspectRatio: params.aspectRatio,
      model: params.model,
      count: params.count,
      references: params.references,
      referenceMode: params.referenceMode,
      firstFrameAssetId: params.firstFrameAssetId,
      lastFrameAssetId: params.lastFrameAssetId,
      resolution: params.resolution,
      duration: params.duration,
      width: params.size?.w,
      height: params.size?.h,
    },
  });
  const record = r.data.record;

  const hasPending = record.results.some((res) => res.status === 'pending');
  if (hasPending && onProgress) {
    pollRecordStatus(params, record.id, onProgress);
  }
  return record;
}

/** 轮询 record 状态，result 状态变化时回调 onProgress，全部完成停止 */
function pollRecordStatus(
  params: GenerateParams,
  recordId: string,
  onProgress: GenerateProgressCb,
): void {
  const notified = new Map<string, string>(); // resultId -> 上次通知的 status
  let attempt = 0;
  const timer = setInterval(async () => {
    attempt++;
    try {
      const r = await apiRequest<{
        success: boolean;
        data: { record: GenerateRecord | null };
      }>(
        buildUrl(
          `${GENERATE_API_BASE}/sessions/${params.sessionId}/records/${recordId}?projectId=${encodeURIComponent(params.projectId)}`,
        ),
      );
      const latest = r.data?.record;
      if (!latest) {
        clearInterval(timer);
        return;
      }
      for (const res of latest.results) {
        const prev = notified.get(res.id) ?? 'pending';
        if (res.status !== prev) {
          notified.set(res.id, res.status);
          onProgress(recordId, res.id, {
            status: res.status,
            assetId: res.assetId,
            error: res.error,
          });
        }
      }
      if (latest.results.every((res) => res.status !== 'pending')) {
        clearInterval(timer);
      }
    } catch (e) {
      console.error('[generateApi] 轮询失败', e);
    }
    if (attempt >= POLL_MAX_ATTEMPTS) clearInterval(timer);
  }, POLL_INTERVAL);
}

/**
 * 恢复某 record 的轮询（页面刷新后对含 pending 视频 result 的 record 重新轮询）。
 * 复用提交后的 pollRecordStatus 逻辑；onProgress 在 result 状态变化时回调，
 * 全部 result 非 pending 时停止。覆盖"刷新时视频实际已生成"的场景：
 * 首次轮询会把后端已 done/error 的 result 同步回 store。
 */
export function resumeRecordPolling(
  sessionId: string,
  projectId: string,
  recordId: string,
  onProgress: GenerateProgressCb,
): void {
  // pollRecordStatus 内部仅用到 sessionId / projectId，其余 GenerateParams 字段无需传入
  pollRecordStatus(
    { sessionId, projectId } as GenerateParams,
    recordId,
    onProgress,
  );
}

/** 删除单条生成记录 */
export async function deleteRecordApi(
  sessionId: string,
  projectId: string,
  recordId: string,
): Promise<void> {
  await apiRequest<{ success: boolean; data: { ok: boolean } }>(
    buildUrl(
      `${GENERATE_API_BASE}/sessions/${sessionId}/records/${recordId}?projectId=${encodeURIComponent(projectId)}`,
    ),
    { method: 'DELETE' },
  );
}
