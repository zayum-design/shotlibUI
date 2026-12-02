/**
 * 项目与保存 API（贯穿全程的落库端点）
 *
 * 端点与请求体严格按契约文档 §10；路径对照 creator
 * shared/services/projectSyncRaw.ts（projectSyncApiRaw）与 projectSync.types.ts。
 * 注意：PUT /projects/:id/data 的 data 列全量替换（先读合并再写）由调用方保证。
 */

import { apiRequest, buildUrl } from './client';
import type { ApiResponse } from '../contracts/types';

// ============ 项目 ============

/** 建项目请求体（契约 §10；来源对照 projectSync.types.ts 的 CreateProjectRequest） */
export interface CreateProjectBody {
  /** 前端 uuid，id 原样落库 */
  id: string;
  name: string;
  /** 短剧固定 'drama' */
  category: string;
  type?: string;
  aspect_ratio?: string;
  description?: string;
  cover_url?: string;
}

/** 建项目响应 data（后端原样返回项目行） */
export interface CreateProjectData {
  id: string;
  [key: string]: unknown;
}

/**
 * POST /api/creator/projects
 * 建项目（id 前端生成、原样落库）
 */
export async function createProjectApi(
  body: CreateProjectBody,
): Promise<ApiResponse<CreateProjectData>> {
  console.log('[pilot-api] POST /api/creator/projects id:', body.id, 'name:', body.name);
  return apiRequest<CreateProjectData>(buildUrl('/api/creator/projects'), {
    method: 'POST',
    body,
  });
}

/** 项目列表条目（对照后端 CreatorProjectEntity；列表页展示用宽松类型） */
export interface ProjectListItem {
  id: string;
  name: string;
  category?: string;
  type?: string;
  cover_url?: string | null;
  episode_count?: number;
  created_at?: string;
  updated_at?: string;
}

/**
 * GET /api/creator/projects?status=active
 * 当前用户项目列表（分页；与 creator 项目列表同源，pilot 建的项目 creator 也可见）
 */
export async function listProjectsApi(
  status: 'active' | 'trashed' = 'active',
): Promise<ApiResponse<{ items?: ProjectListItem[]; list?: ProjectListItem[]; total?: number } & ProjectListItem[]>> {
  console.log('[pilot-api] GET /api/creator/projects status:', status);
  return apiRequest(buildUrl('/api/creator/projects', { status }), { method: 'GET' });
}

/** 项目全局数据保存请求体（契约 §10；来源对照 SaveProjectDataRequest） */
export interface SaveProjectDataBody {
  /** 固定 'drama' */
  category: string;
  /** PROJECT_DATA_FIELDS 全集（creationMode/genre/agentType/风格三要素/模型选择/era/relationshipNetwork 等） */
  data: Record<string, any>;
}

/**
 * PUT /api/creator/projects/:id/data
 * 保存项目全局数据（data 列全量替换：先 GET 合并再写）
 */
export async function saveProjectDataApi(
  projectId: string,
  body: SaveProjectDataBody,
): Promise<ApiResponse<Record<string, any>>> {
  console.log('[pilot-api] PUT /api/creator/projects/{id}/data projectId:', projectId, 'category:', body.category);
  return apiRequest<Record<string, any>>(
    buildUrl('/api/creator/projects/{id}/data', { id: projectId }),
    { method: 'PUT', body },
  );
}

/**
 * GET /api/creator/projects/:id/data?category=drama
 * 读项目全局数据
 */
export async function getProjectDataApi(
  projectId: string,
  category: string = 'drama',
): Promise<ApiResponse<Record<string, any>>> {
  console.log('[pilot-api] GET /api/creator/projects/{id}/data projectId:', projectId, 'category:', category);
  return apiRequest<Record<string, any>>(
    buildUrl('/api/creator/projects/{id}/data', { id: projectId, category }),
    { method: 'GET' },
  );
}

// ============ 项目资产（按行存储）============

/** 资产行（契约 §10；来源对照 projectSync.types.ts 的 ProjectAssetItem） */
export interface ProjectAssetItem {
  /** 前端实体 id（characters/scenes/props 的 id），权威保存+差量软删依据 */
  id: string;
  /** 资产类别：character / scene / prop / script 等 */
  category: string;
  /** 资产键（通常同 id 或 image_asset UUID，按类别约定） */
  asset_key: string;
  /** 分集号；项目级资产（角色/场景/道具/形象照多视图）为 0 */
  episode_number?: number;
  /** 实体 JSON（a.data 即实体，按 orderIndex 排序读回） */
  data: Record<string, any>;
}

/** 批量保存资产请求体（契约 §10） */
export interface BulkSaveProjectAssetsBody {
  assets: ProjectAssetItem[];
}

/** 批量保存资产响应 data：权威保存+差量软删，含 idRemap（后端重映射表） */
export interface BulkSaveProjectAssetsData {
  assets?: unknown[];
  idRemap?: Record<string, string>;
}

/**
 * PUT /api/creator/projects/:id/assets/bulk
 * 批量保存项目资产（权威保存+差量软删；409 时由调用方重试）
 */
export async function bulkSaveProjectAssetsApi(
  projectId: string,
  body: BulkSaveProjectAssetsBody,
): Promise<ApiResponse<BulkSaveProjectAssetsData>> {
  console.log('[pilot-api] PUT /api/creator/projects/{id}/assets/bulk projectId:', projectId, 'assets:', body.assets?.length);
  return apiRequest<BulkSaveProjectAssetsData>(
    buildUrl('/api/creator/projects/{id}/assets/bulk', { id: projectId }),
    { method: 'PUT', body },
  );
}

/** 资产行（GET assets/list 返回，a.data 即实体 JSON） */
export interface ProjectAssetRow {
  id: string;
  category: string;
  asset_key: string;
  episode_number?: number;
  /** 实体 JSON */
  data: Record<string, any>;
  orderIndex?: number;
  [key: string]: unknown;
}

/**
 * PUT /api/creator/projects/:id/assets
 * 按「类别 + 分集号」upsert 单行资产（creator 口径：一集一行，不新增行）
 *
 * ⚠️ 与 `assets/bulk` 的区别：bulk 是「按 id 落行」，每次保存都新增一行
 * （script 不在同名合并类里 ⇒ 会一行行堆积，且 PC 读剧本可能取到旧行）；
 * 单行 upsert 按 `category + episode_number` 命中同一行 ⇒ 覆盖写。
 */
export async function saveProjectAssetApi(
  projectId: string,
  body: { category: string; data: Record<string, any>; episode_number?: number },
): Promise<ApiResponse<any>> {
  console.log('[pilot-api] PUT /projects/{id}/assets projectId:', projectId, 'category:', body.category, 'episode:', body.episode_number);
  return apiRequest<any>(
    buildUrl('/api/creator/projects/{id}/assets', { id: projectId }),
    { method: 'PUT', body },
  );
}

/**
 * GET /api/creator/projects/:id/assets/list?categories=character,scene,prop
 * 按行读资产（按 orderIndex 排序）
 */
export async function listProjectAssetsApi(
  projectId: string,
  categories: string,
): Promise<ApiResponse<ProjectAssetRow[]>> {
  console.log('[pilot-api] GET /api/creator/projects/{id}/assets/list projectId:', projectId, 'categories:', categories);
  return apiRequest<ProjectAssetRow[]>(
    buildUrl('/api/creator/projects/{id}/assets/list', { id: projectId, categories }),
    { method: 'GET' },
  );
}

/**
 * POST /api/creator/projects/:id/image-assets/resolve
 * assetId → URL 还原（显示层把 assetId 解析为可访问 URL）
 */
export async function resolveImageAssetsApi(
  projectId: string,
  body: { asset_ids: string[] },
): Promise<ApiResponse<Record<string, string>>> {
  console.log('[pilot-api] POST /api/creator/projects/{id}/image-assets/resolve projectId:', projectId, 'assetIds:', body.asset_ids?.length);
  return apiRequest<Record<string, string>>(
    buildUrl('/api/creator/projects/{id}/image-assets/resolve', { id: projectId }),
    { method: 'POST', body },
  );
}

/**
 * PUT /api/creator/projects/:id/image-assets/:key/data
 * 浅合并 image_asset 行 data（合规送审结果写 data.seedance 用）
 */
export async function patchImageAssetDataApi(
  projectId: string,
  assetKey: string,
  patch: Record<string, any>,
): Promise<ApiResponse<{ updated?: boolean }>> {
  return apiRequest<{ updated?: boolean }>(
    buildUrl('/api/creator/projects/{id}/image-assets/{key}/data', { id: projectId, key: assetKey }),
    { method: 'PUT', body: { patch } },
  );
}

// ============ 短剧分集 ============

/** 建分集行请求体（契约 §10；来源对照 CreateDramaEpisodeRequest） */
export interface CreateDramaEpisodeBody {
  project_id: string;
  episode_number: number;
  title?: string;
  script?: string;
  duration?: number;
  cover_url?: string;
}

/** 分集行 */
export interface DramaEpisodeRow {
  id: string;
  project_id: string;
  episode_number: number;
  title?: string;
  status?: string;
  [key: string]: unknown;
}

/**
 * POST /api/creator/drama/episodes
 * 建分集行，返回 episodeId
 */
export async function createDramaEpisodeApi(
  body: CreateDramaEpisodeBody,
): Promise<ApiResponse<DramaEpisodeRow>> {
  console.log('[pilot-api] POST /api/creator/drama/episodes project_id:', body.project_id, 'episode_number:', body.episode_number);
  return apiRequest<DramaEpisodeRow>(buildUrl('/api/creator/drama/episodes'), {
    method: 'POST',
    body,
  });
}

/** 分集数据保存请求体（契约 §10；来源对照 SaveDramaEpisodeDataRequest） */
export interface SaveDramaEpisodeDataBody {
  /** EPISODE_DATA_FIELDS + episodes 片段数组 */
  data: Record<string, any>;
  /** 客户端加载时的版本号；与后端当前版本不符时返回 409（乐观锁，由调用方重试） */
  expectedVersion?: number;
}

/**
 * PUT /api/creator/drama/episodes/:episodeId/data
 * 保存分集数据（片段数组等）
 */
export async function saveDramaEpisodeDataApi(
  episodeId: string,
  body: SaveDramaEpisodeDataBody,
): Promise<ApiResponse<Record<string, any>>> {
  console.log('[pilot-api] PUT /api/creator/drama/episodes/{episodeId}/data episodeId:', episodeId, 'expectedVersion:', body.expectedVersion);
  return apiRequest<Record<string, any>>(
    buildUrl('/api/creator/drama/episodes/{episodeId}/data', { episodeId }),
    { method: 'PUT', body },
  );
}

/**
 * GET /api/creator/drama/episodes?project_id=
 * 分集列表（建 episodeIdMap）
 */
export async function listDramaEpisodesApi(
  projectId: string,
): Promise<ApiResponse<DramaEpisodeRow[]>> {
  console.log('[pilot-api] GET /api/creator/drama/episodes project_id:', projectId);
  return apiRequest<DramaEpisodeRow[]>(
    buildUrl('/api/creator/drama/episodes', { project_id: projectId }),
    { method: 'GET' },
  );
}

/**
 * GET /api/creator/drama/episodes/:episodeId
 * 分集数据（含 episodes 片段数组）
 */
export async function getDramaEpisodeDataApi(
  episodeId: string,
): Promise<ApiResponse<Record<string, any>>> {
  console.log('[pilot-api] GET /api/creator/drama/episodes/{episodeId} episodeId:', episodeId);
  return apiRequest<Record<string, any>>(
    buildUrl('/api/creator/drama/episodes/{episodeId}', { episodeId }),
    { method: 'GET' },
  );
}
