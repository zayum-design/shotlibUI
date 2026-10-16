/**
 * projectSync.types.ts — 项目同步服务类型定义
 */

export interface Project {
  id: string;
  member_id: number;
  name: string;
  category: string;
  type?: string;
  aspect_ratio?: string;
  status?: string;
  episode_count?: number;
  total_duration?: number;
  cover_url?: string;
  description?: string;
  created_at: string;
  updated_at: string;
}

export interface CreateProjectRequest {
  id: string;
  name: string;
  category: string;
  type?: string;
  aspect_ratio?: string;
  description?: string;
  cover_url?: string;
}

export interface UpdateProjectRequest {
  name?: string;
  aspect_ratio?: string;
  description?: string;
  cover_url?: string;
  status?: string;
}

export interface ProjectData {
  id: string;
  project_id: string;
  member_id: number;
  category: string;
  data: Record<string, any>;
  version: number;
  edit_count?: number;
  last_editor_id?: number;
  data_size?: number;
  updated_at: string;
}

export interface SaveProjectDataRequest {
  category: string;
  data: Record<string, any>;
}

export interface Episode {
  id: string;
  project_id: string;
  member_id: number;
  episode_number: number;
  title?: string;
  status: string;
  script?: string;
  duration: number;
  cover_url?: string;
  generation_job_id?: string;
  created_at: string;
  updated_at: string;
}

export interface EpisodeData {
  id: string;
  episode_id: string;
  project_id: string;
  member_id: number;
  data: Record<string, any>;
  version: number;
  edit_count?: number;
  last_editor_id?: number;
  data_size?: number;
  updated_at: string;
}

export interface CreateEpisodeRequest {
  episode_number: number;
  title?: string;
  script?: string;
  duration?: number;
  cover_url?: string;
}

export interface UpdateEpisodeRequest {
  title?: string;
  script?: string;
  duration?: number;
  cover_url?: string;
  status?: string;
}

export interface SaveEpisodeDataRequest {
  data: Record<string, any>;
}

export interface BulkSaveEpisodeItem {
  episode_id: string;
  data: Record<string, any>;
}

export interface BulkSaveEpisodesRequest {
  episodes: BulkSaveEpisodeItem[];
}

export interface ReorderEpisodesRequest {
  episode_ids: string[];
}

export interface Snapshot {
  id: string;
  project_id: string;
  member_id: number;
  snapshot_type: string;
  scope: string;
  episode_id?: string;
  data: Record<string, any>;
  version?: number;
  description?: string;
  created_at: string;
}

export interface CreateSnapshotRequest {
  snapshot_type?: string;
  scope?: string;
  episode_id?: string;
  data: Record<string, any>;
  version?: number;
  description?: string;
}

export interface UserPreference {
  id: string;
  member_id: number;
  theme: string;
  settings: Record<string, any>;
  version?: number;
  edit_count?: number;
  updated_at: string;
}

export interface SaveUserPreferenceRequest {
  theme?: string;
  settings?: Record<string, any>;
  agreement_type?: string;
  agreement_version?: string;
  agreement_accepted?: boolean;
  agreement_signed_at?: string;
}

export interface Agreement {
  id: string;
  agreement_type: string;
  agreement_version: string;
  content: string;
  created_at: string;
  updated_at: string;
}

export interface AgreementStatus {
  accepted: boolean;
  version?: string;
  signedAt?: string;
}

export interface ProjectAsset {
  id: string;
  project_id: string;
  member_id: number;
  category: string;
  episode_number?: number;
  asset_key?: string;
  data: Record<string, any>;
  version: number;
  edit_count?: number;
  last_editor_id?: number;
  data_size?: number;
  created_at: string;
  updated_at: string;
}

export interface SaveProjectAssetRequest {
  category: string;
  data: Record<string, any>;
  episode_number?: number;
}

export interface ProjectAssetItem {
  id: string;
  category: string;
  asset_key: string;
  episode_number?: number;
  data: Record<string, any>;
}

export interface BulkSaveProjectAssetsRequest {
  assets: ProjectAssetItem[];
}

export interface DramaEpisode {
  id: string;
  project_id: string;
  member_id: number;
  episode_number: number;
  title?: string;
  status: string;
  script?: string;
  duration: number;
  cover_url?: string;
  scene_count?: number;
  generation_job_id?: string;
  created_at: string;
  updated_at: string;
}

export interface DramaEpisodeData {
  id: string;
  episode_id: string;
  project_id: string;
  member_id: number;
  data: Record<string, any>;
  version: number;
  edit_count?: number;
  last_editor_id?: number;
  data_size?: number;
  updated_at: string;
}

export interface CreateDramaEpisodeRequest {
  project_id: string;
  episode_number: number;
  title?: string;
  script?: string;
  duration?: number;
  cover_url?: string;
}

export interface UpdateDramaEpisodeRequest {
  title?: string;
  script?: string;
  duration?: number;
  cover_url?: string;
  status?: string;
}

export interface SaveDramaEpisodeDataRequest {
  data: Record<string, any>;
  /** 客户端加载时的版本号；与后端当前版本不符时返回 409（保存冲突） */
  expectedVersion?: number;
}

export interface ReorderDramaEpisodesRequest {
  project_id: string;
  episode_ids: string[];
}

// Controller 内部返回格式（apiRequest 已自动解包外层 ResponseInterceptor）
export interface ControllerResponse<T> {
  success: boolean;
  data: T;
  message?: string;
}
