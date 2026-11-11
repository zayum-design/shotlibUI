/**
 * projectSyncRaw.ts — 原始 API 实现 + 响应解包工具
 */
import { apiRequest } from '../config/api';
import type {
  CreateProjectRequest,
  UpdateProjectRequest,
  SaveProjectDataRequest,
  CreateEpisodeRequest,
  UpdateEpisodeRequest,
  SaveEpisodeDataRequest,
  BulkSaveEpisodesRequest,
  ReorderEpisodesRequest,
  CreateSnapshotRequest,
  SaveUserPreferenceRequest,
  SaveProjectAssetRequest,
  BulkSaveProjectAssetsRequest,
  CreateDramaEpisodeRequest,
  UpdateDramaEpisodeRequest,
  SaveDramaEpisodeDataRequest,
  ReorderDramaEpisodesRequest,
} from './projectSync.types';

/** 递归剔除对象中的 base64 data URI,避免 API payload 过大 */
export function stripBase64Fields(obj: any): any {
  if (typeof obj === 'string' && obj.startsWith('data:')) {
    return '';
  }
  if (Array.isArray(obj)) {
    return obj.map(stripBase64Fields);
  }
  if (obj && typeof obj === 'object') {
    const result: Record<string, any> = {};
    for (const key of Object.keys(obj)) {
      result[key] = stripBase64Fields(obj[key]);
    }
    return result;
  }
  return obj;
}

/**
 * 统一解包后端响应
 * 兼容两种格式：
 * 1. apiRequest 已解包 -> { success, data }
 * 2. apiRequest 未解包 -> { code, message, data: { success, data } }
 */
export async function unpack<T>(promise: Promise<any>): Promise<{ success: boolean; data: T; message?: string }> {
  const response = await promise;

  if (!response || typeof response !== 'object') {
    return { success: false, data: undefined as unknown as T, message: '响应格式错误' };
  }

  if ('success' in response) {
    return { success: response.success, data: response.data, message: response.message };
  }

  if ('code' in response && 'data' in response && response.data && typeof response.data === 'object' && 'success' in response.data) {
    const innerData = response.data;
    return { success: innerData.success, data: innerData.data, message: innerData.message };
  }

  if (Array.isArray(response)) {
    return { success: true, data: response as T };
  }

  console.warn('[projectSyncApi] 无法解析响应格式:', response);
  return { success: false, data: undefined as unknown as T, message: '响应格式错误' };
}

export const projectSyncApiRaw = {
  // Projects
  getProjects(status?: 'active' | 'trashed'): Promise<any> {
    const qs = status ? `?status=${status}` : '';
    return apiRequest(`/api/creator/projects${qs}`);
  },

  /** 批量获取项目资产统计（角色/场景/片段/音频数量） */
  getProjectStats(ids: string[]): Promise<any> {
    return apiRequest(`/api/creator/projects/stats?ids=${ids.join(',')}`);
  },

  createProject(req: CreateProjectRequest): Promise<any> {
    return apiRequest('/api/creator/projects', { method: 'POST', body: req });
  },

  updateProject(projectId: string, req: UpdateProjectRequest): Promise<any> {
    return apiRequest(`/api/creator/projects/${projectId}`, { method: 'PUT', body: req });
  },

  deleteProject(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/projects/${projectId}`, { method: 'DELETE' });
  },

  restoreProject(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/projects/${projectId}/restore`, { method: 'POST' });
  },

  purgeProject(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/projects/${projectId}/purge`, { method: 'DELETE' });
  },

  // Music Projects
  getMusicProjects(): Promise<any> {
    return apiRequest('/api/creator/music/projects');
  },

  createMusicProject(req: CreateProjectRequest): Promise<any> {
    return apiRequest('/api/creator/music/projects', { method: 'POST', body: req });
  },

  updateMusicProject(projectId: string, req: UpdateProjectRequest): Promise<any> {
    return apiRequest(`/api/creator/music/projects/${projectId}`, { method: 'PUT', body: req });
  },

  deleteMusicProject(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/music/projects/${projectId}`, { method: 'DELETE' });
  },

  archiveMusicProject(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/music/projects/${projectId}/archive`, { method: 'POST' });
  },

  restoreMusicProject(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/music/projects/${projectId}/restore`, { method: 'POST' });
  },

  // Project Data
  getProjectData(projectId: string, category?: string): Promise<any> {
    const url = category
      ? `/api/creator/projects/${projectId}/data?category=${category}`
      : `/api/creator/projects/${projectId}/data`;
    return apiRequest(url);
  },

  saveProjectData(projectId: string, req: SaveProjectDataRequest): Promise<any> {
    return apiRequest(`/api/creator/projects/${projectId}/data`, { method: 'PUT', body: req });
  },

  // Episodes
  getEpisodeData(episodeId: string): Promise<any> {
    return apiRequest(`/api/creator/episodes/${episodeId}`);
  },

  createEpisode(projectId: string, req: CreateEpisodeRequest): Promise<any> {
    return apiRequest(`/api/creator/projects/${projectId}/episodes`, { method: 'POST', body: req });
  },

  updateEpisode(episodeId: string, req: UpdateEpisodeRequest): Promise<any> {
    return apiRequest(`/api/creator/episodes/${episodeId}`, { method: 'PUT', body: req });
  },

  saveEpisodeData(episodeId: string, req: SaveEpisodeDataRequest): Promise<any> {
    return apiRequest(`/api/creator/episodes/${episodeId}/data`, { method: 'PUT', body: req });
  },

  bulkSaveEpisodes(projectId: string, req: BulkSaveEpisodesRequest): Promise<any> {
    return apiRequest(`/api/creator/projects/${projectId}/episodes/bulk`, { method: 'POST', body: req });
  },

  reorderEpisodes(projectId: string, req: ReorderEpisodesRequest): Promise<any> {
    return apiRequest(`/api/creator/projects/${projectId}/episodes/reorder`, { method: 'POST', body: req });
  },

  deleteEpisode(episodeId: string): Promise<any> {
    return apiRequest(`/api/creator/episodes/${episodeId}`, { method: 'DELETE' });
  },

  // Snapshots
  getSnapshots(projectId: string, params?: { scope?: string; episode_id?: string; limit?: number }): Promise<any> {
    const query = new URLSearchParams();
    if (params?.scope) query.append('scope', params.scope);
    if (params?.episode_id) query.append('episode_id', params.episode_id);
    if (params?.limit) query.append('limit', String(params.limit));
    const qs = query.toString();
    return apiRequest(`/api/creator/projects/${projectId}/snapshots${qs ? '?' + qs : ''}`);
  },

  createSnapshot(projectId: string, req: CreateSnapshotRequest): Promise<any> {
    return apiRequest(`/api/creator/projects/${projectId}/snapshots`, { method: 'POST', body: req });
  },

  restoreSnapshot(snapshotId: string): Promise<any> {
    return apiRequest(`/api/creator/snapshots/${snapshotId}/restore`, { method: 'POST' });
  },

  // User Preferences
  getUserPreference(): Promise<any> {
    return apiRequest('/api/creator/projects/preferences/me');
  },

  saveUserPreference(req: SaveUserPreferenceRequest): Promise<any> {
    return apiRequest('/api/creator/projects/preferences/me', { method: 'PUT', body: req });
  },

  // Drama Assets
  getProjectAssets(projectId: string, category?: string, episode_number?: number): Promise<any> {
    const params = new URLSearchParams();
    if (category) params.append('category', category);
    if (episode_number !== undefined) params.append('episode_number', String(episode_number));
    const qs = params.toString();
    const url = qs
      ? `/api/creator/projects/${projectId}/assets?${qs}`
      : `/api/creator/projects/${projectId}/assets`;
    return apiRequest(url);
  },

  saveProjectAssets(projectId: string, req: SaveProjectAssetRequest): Promise<any> {
    return apiRequest(`/api/creator/projects/${projectId}/assets`, { method: 'PUT', body: req });
  },

  deleteProjectAssets(projectId: string, category?: string, episode_number?: number): Promise<any> {
    const params = new URLSearchParams();
    if (category) params.append('category', category);
    if (episode_number !== undefined) params.append('episode_number', String(episode_number));
    const qs = params.toString();
    const url = qs
      ? `/api/creator/projects/${projectId}/assets?${qs}`
      : `/api/creator/projects/${projectId}/assets`;
    return apiRequest(url, { method: 'DELETE' });
  },

  clearProjectData(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/projects/${projectId}/clear-data`, { method: 'DELETE' });
  },

  // Character / Scene Assets (按行存储)
  listProjectAssets(projectId: string, categories?: string, episode_number?: number): Promise<any> {
    const params = new URLSearchParams();
    if (categories) params.append('categories', categories);
    if (episode_number !== undefined) params.append('episode_number', String(episode_number));
    const qs = params.toString();
    const url = qs
      ? `/api/creator/projects/${projectId}/assets/list?${qs}`
      : `/api/creator/projects/${projectId}/assets/list`;
    return apiRequest(url);
  },

  bulkSaveProjectAssets(projectId: string, req: BulkSaveProjectAssetsRequest): Promise<any> {
    return apiRequest(`/api/creator/projects/${projectId}/assets/bulk`, { method: 'PUT', body: req });
  },

  deleteProjectAsset(projectId: string, category: string, asset_key: string, episode_number?: number): Promise<any> {
    const params = new URLSearchParams();
    params.append('category', category);
    params.append('asset_key', asset_key);
    if (episode_number !== undefined) params.append('episode_number', String(episode_number));
    const qs = params.toString();
    return apiRequest(`/api/creator/projects/${projectId}/assets/item?${qs}`, { method: 'DELETE' });
  },

  // Image Assets
  createImageAssets(projectId: string, req: { assets: any[] }): Promise<any> {
    return apiRequest(`/api/creator/projects/${projectId}/image-assets`, { method: 'POST', body: req });
  },

  /** 导入数据附件转存：复制到当前用户目标项目路径并建 image_asset 行（sourceUrl → 新 url/assetId） */
  transferAssets(projectId: string, req: { projectType?: string; assets: Array<{ url: string; assetType: string; episodeNumber?: number; metadata?: Record<string, any> }> }): Promise<any> {
    return apiRequest(`/api/creator/upload/transfer-assets`, { method: 'POST', body: { projectId, ...req }, timeout: 300000 });
  },

  /** 清理本项目已废弃的旧资产文件：删除本项目路径下不再被引用的孤儿对象 */
  cleanupOrphanAssets(projectId: string, req: { projectType?: string } = {}): Promise<any> {
    return apiRequest(`/api/creator/upload/cleanup-orphan-assets`, { method: 'POST', body: { projectId, ...req }, timeout: 300000 });
  },

  resolveImageAssets(projectId: string, req: { asset_ids: string[] }): Promise<any> {
    return apiRequest(`/api/creator/projects/${projectId}/image-assets/resolve`, { method: 'POST', body: req });
  },

  listImageAssets(projectId: string, filters?: { episode_number?: number; asset_type?: string }): Promise<any> {
    const params = new URLSearchParams();
    if (filters?.episode_number !== undefined) params.append('episode_number', String(filters.episode_number));
    if (filters?.asset_type) params.append('asset_type', filters.asset_type);
    const qs = params.toString();
    const url = qs
      ? `/api/creator/projects/${projectId}/image-assets?${qs}`
      : `/api/creator/projects/${projectId}/image-assets`;
    return apiRequest(url);
  },

  uploadImageAsset(projectId: string, formData: FormData): Promise<any> {
    return apiRequest(`/api/creator/projects/${projectId}/image-assets/upload`, {
      method: 'POST',
      body: formData,
      headers: {}, // 让浏览器自动设置 multipart/form-data
    });
  },

  /** 合并 patch 到指定 image_asset 行的 data（通用，厂商无关） */
  patchImageAssetData(
    projectId: string,
    assetKey: string,
    patch: Record<string, any>,
  ): Promise<any> {
    return apiRequest(
      `/api/creator/projects/${projectId}/image-assets/${assetKey}/data`,
      { method: 'PUT', body: { patch } },
    );
  },

  // Music Project Data
  getMusicProjectData(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/music/projects/${projectId}/data`);
  },

  saveMusicProjectData(projectId: string, req: { data: Record<string, any> }): Promise<any> {
    return apiRequest(`/api/creator/music/projects/${projectId}/data`, { method: 'PUT', body: req });
  },

  deleteMusicProjectData(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/music/projects/${projectId}/data`, { method: 'DELETE' });
  },

  deleteMusicTaskData(projectId: string, taskId: string): Promise<any> {
    return apiRequest(`/api/creator/music/projects/${projectId}/tasks/${taskId}`, { method: 'DELETE' });
  },

  // Music Project Assets
  getMusicProjectAssets(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/music/projects/${projectId}/assets`);
  },

  saveMusicProjectAssets(projectId: string, req: { data: Record<string, any> }): Promise<any> {
    return apiRequest(`/api/creator/music/projects/${projectId}/assets`, { method: 'PUT', body: req });
  },

  deleteMusicProjectAssets(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/music/projects/${projectId}/assets`, { method: 'DELETE' });
  },

  deleteMusicTaskAssets(projectId: string, taskId: string): Promise<any> {
    return apiRequest(`/api/creator/music/projects/${projectId}/assets/tasks/${taskId}`, { method: 'DELETE' });
  },

  // MV2 Projects（专业级 MV 制作，creator_mv2_ 表，无分集）
  getMv2Projects(status?: 'active' | 'trashed'): Promise<any> {
    const qs = status ? `?status=${status}` : '';
    return apiRequest(`/api/creator/mv2/projects${qs}`);
  },

  createMv2Project(req: CreateProjectRequest): Promise<any> {
    return apiRequest('/api/creator/mv2/projects', { method: 'POST', body: req });
  },

  updateMv2Project(projectId: string, req: UpdateProjectRequest): Promise<any> {
    return apiRequest(`/api/creator/mv2/projects/${projectId}`, { method: 'PUT', body: req });
  },

  deleteMv2Project(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/mv2/projects/${projectId}`, { method: 'DELETE' });
  },

  restoreMv2Project(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/mv2/projects/${projectId}/restore`, { method: 'POST' });
  },

  purgeMv2Project(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/mv2/projects/${projectId}/purge`, { method: 'DELETE' });
  },

  // MV2 Project Data
  getMv2ProjectData(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/mv2/projects/${projectId}/data`);
  },

  saveMv2ProjectData(projectId: string, req: { data: Record<string, any> }): Promise<any> {
    return apiRequest(`/api/creator/mv2/projects/${projectId}/data`, { method: 'PUT', body: req });
  },

  deleteMv2ProjectData(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/mv2/projects/${projectId}/data`, { method: 'DELETE' });
  },

  // MV2 Project Assets（按行存储）
  listMv2ProjectAssets(
    projectId: string,
    categories?: string,
    episode_number?: number,
  ): Promise<any> {
    const params = new URLSearchParams();
    if (categories) params.append('categories', categories);
    if (episode_number !== undefined) params.append('episode_number', String(episode_number));
    const qs = params.toString();
    const url = qs
      ? `/api/creator/mv2/projects/${projectId}/assets/list?${qs}`
      : `/api/creator/mv2/projects/${projectId}/assets/list`;
    return apiRequest(url);
  },

  bulkSaveMv2ProjectAssets(projectId: string, req: { assets: any[] }): Promise<any> {
    return apiRequest(`/api/creator/mv2/projects/${projectId}/assets/bulk`, {
      method: 'PUT',
      body: req,
    });
  },

  deleteMv2ProjectAsset(
    projectId: string,
    category: string,
    asset_key: string,
    episode_number?: number,
  ): Promise<any> {
    const params = new URLSearchParams();
    params.append('category', category);
    params.append('asset_key', asset_key);
    if (episode_number !== undefined) params.append('episode_number', String(episode_number));
    const qs = params.toString();
    return apiRequest(`/api/creator/mv2/projects/${projectId}/assets/item?${qs}`, {
      method: 'DELETE',
    });
  },

  // MV2 Segments（片段）
  getMv2Segments(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/mv2/projects/${projectId}/segments`);
  },

  saveMv2Segment(
    projectId: string,
    segmentIndex: number,
    req: { meta?: Record<string, any>; data?: Record<string, any> },
  ): Promise<any> {
    return apiRequest(`/api/creator/mv2/projects/${projectId}/segments/${segmentIndex}`, {
      method: 'PUT',
      body: req,
    });
  },

  deleteMv2Segment(projectId: string, segmentIndex: number): Promise<any> {
    return apiRequest(`/api/creator/mv2/projects/${projectId}/segments/${segmentIndex}`, {
      method: 'DELETE',
    });
  },

  // Agreements
  getAgreementByType(type: string): Promise<any> {
    return apiRequest(`/api/creator/agreements/${type}`);
  },

  getUserAgreementStatus(type: string): Promise<any> {
    return apiRequest(`/api/creator/agreements/status/me?type=${type}`);
  },

  // Drama Episodes
  getDramaEpisodes(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/drama/episodes?project_id=${projectId}`);
  },

  getDramaEpisode(episodeId: string): Promise<any> {
    return apiRequest(`/api/creator/drama/episodes/${episodeId}`);
  },

  createDramaEpisode(req: CreateDramaEpisodeRequest): Promise<any> {
    return apiRequest('/api/creator/drama/episodes', { method: 'POST', body: req });
  },

  updateDramaEpisode(episodeId: string, req: UpdateDramaEpisodeRequest): Promise<any> {
    return apiRequest(`/api/creator/drama/episodes/${episodeId}`, { method: 'PUT', body: req });
  },

  deleteDramaEpisode(episodeId: string): Promise<any> {
    return apiRequest(`/api/creator/drama/episodes/${episodeId}`, { method: 'DELETE' });
  },

  saveDramaEpisodeData(episodeId: string, req: SaveDramaEpisodeDataRequest): Promise<any> {
    return apiRequest(`/api/creator/drama/episodes/${episodeId}/data`, { method: 'PUT', body: req });
  },

  reorderDramaEpisodes(req: ReorderDramaEpisodesRequest): Promise<any> {
    return apiRequest('/api/creator/drama/episodes/reorder', { method: 'POST', body: req });
  },

  assignScenesToEpisode(episodeId: string, sceneIds: string[]): Promise<any> {
    return apiRequest(`/api/creator/drama/episodes/${episodeId}/assign-scenes`, { method: 'POST', body: { scene_ids: sceneIds } });
  },

  // AD2 Projects（专业级广告片制作，creator_ad2_ 表，无分集）
  getAd2Projects(status?: 'active' | 'trashed'): Promise<any> {
    const qs = status ? `?status=${status}` : '';
    return apiRequest(`/api/creator/ad2/projects${qs}`);
  },

  createAd2Project(req: CreateProjectRequest): Promise<any> {
    return apiRequest('/api/creator/ad2/projects', { method: 'POST', body: req });
  },

  updateAd2Project(projectId: string, req: UpdateProjectRequest): Promise<any> {
    return apiRequest(`/api/creator/ad2/projects/${projectId}`, { method: 'PUT', body: req });
  },

  deleteAd2Project(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/ad2/projects/${projectId}`, { method: 'DELETE' });
  },

  restoreAd2Project(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/ad2/projects/${projectId}/restore`, { method: 'POST' });
  },

  purgeAd2Project(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/ad2/projects/${projectId}/purge`, { method: 'DELETE' });
  },

  // AD2 Project Data
  getAd2ProjectData(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/ad2/projects/${projectId}/data`);
  },

  saveAd2ProjectData(projectId: string, req: { data: Record<string, any> }): Promise<any> {
    return apiRequest(`/api/creator/ad2/projects/${projectId}/data`, { method: 'PUT', body: req });
  },

  deleteAd2ProjectData(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/ad2/projects/${projectId}/data`, { method: 'DELETE' });
  },

  // AD2 Project Assets（按行存储）
  listAd2ProjectAssets(
    projectId: string,
    categories?: string,
    episode_number?: number,
  ): Promise<any> {
    const params = new URLSearchParams();
    if (categories) params.append('categories', categories);
    if (episode_number !== undefined) params.append('episode_number', String(episode_number));
    const qs = params.toString();
    const url = qs
      ? `/api/creator/ad2/projects/${projectId}/assets/list?${qs}`
      : `/api/creator/ad2/projects/${projectId}/assets/list`;
    return apiRequest(url);
  },

  bulkSaveAd2ProjectAssets(projectId: string, req: { assets: any[] }): Promise<any> {
    return apiRequest(`/api/creator/ad2/projects/${projectId}/assets/bulk`, {
      method: 'PUT',
      body: req,
    });
  },

  deleteAd2ProjectAsset(
    projectId: string,
    category: string,
    asset_key: string,
    episode_number?: number,
  ): Promise<any> {
    const params = new URLSearchParams();
    params.append('category', category);
    params.append('asset_key', asset_key);
    if (episode_number !== undefined) params.append('episode_number', String(episode_number));
    const qs = params.toString();
    return apiRequest(`/api/creator/ad2/projects/${projectId}/assets/item?${qs}`, {
      method: 'DELETE',
    });
  },

  // AD2 Segments（片段）
  getAd2Segments(projectId: string): Promise<any> {
    return apiRequest(`/api/creator/ad2/projects/${projectId}/segments`);
  },

  saveAd2Segment(
    projectId: string,
    segmentIndex: number,
    req: { meta?: Record<string, any>; data?: Record<string, any> },
  ): Promise<any> {
    return apiRequest(`/api/creator/ad2/projects/${projectId}/segments/${segmentIndex}`, {
      method: 'PUT',
      body: req,
    });
  },

  deleteAd2Segment(projectId: string, segmentIndex: number): Promise<any> {
    return apiRequest(`/api/creator/ad2/projects/${projectId}/segments/${segmentIndex}`, {
      method: 'DELETE',
    });
  },
};
