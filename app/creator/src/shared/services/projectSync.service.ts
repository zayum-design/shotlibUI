/**
 * projectSync.service.ts — 项目同步服务统一导出
 *
 * 组合 projectSyncApiRaw 中各模块 API，统一解包响应，保持向后兼容
 */
import { projectSyncApiRaw, unpack, stripBase64Fields } from './projectSyncRaw';
import { readAnyCompliance } from '@/modules/create/drama/workflow/providers/compliance-factory';
import type {
  Project,
  CreateProjectRequest,
  UpdateProjectRequest,
  ProjectData,
  SaveProjectDataRequest,
  Episode,
  EpisodeData,
  CreateEpisodeRequest,
  UpdateEpisodeRequest,
  SaveEpisodeDataRequest,
  BulkSaveEpisodesRequest,
  ReorderEpisodesRequest,
  Snapshot,
  CreateSnapshotRequest,
  UserPreference,
  SaveUserPreferenceRequest,
  ProjectAsset,
  SaveProjectAssetRequest,
  ProjectAssetItem,
  BulkSaveProjectAssetsRequest,
  DramaEpisode,
  DramaEpisodeData,
  CreateDramaEpisodeRequest,
  UpdateDramaEpisodeRequest,
  SaveDramaEpisodeDataRequest,
  ReorderDramaEpisodesRequest,
  Agreement,
  AgreementStatus,
} from './projectSync.types';

export type {
  Project,
  CreateProjectRequest,
  UpdateProjectRequest,
  ProjectData,
  SaveProjectDataRequest,
  Episode,
  EpisodeData,
  CreateEpisodeRequest,
  UpdateEpisodeRequest,
  SaveEpisodeDataRequest,
  BulkSaveEpisodesRequest,
  ReorderEpisodesRequest,
  Snapshot,
  CreateSnapshotRequest,
  UserPreference,
  SaveUserPreferenceRequest,
  ProjectAsset,
  SaveProjectAssetRequest,
  ProjectAssetItem,
  BulkSaveProjectAssetsRequest,
  DramaEpisode,
  DramaEpisodeData,
  CreateDramaEpisodeRequest,
  UpdateDramaEpisodeRequest,
  SaveDramaEpisodeDataRequest,
  ReorderDramaEpisodesRequest,
  Agreement,
  AgreementStatus,
} from './projectSync.types';

export { stripBase64Fields } from './projectSyncRaw';

/**
 * image_asset.data 运行时缓存：assetId → data
 * resolveImageAssets 返回时自动填充，patchImageAssetData 成功后更新，项目切换时清空。
 * 合规状态通过 getCachedImageData(assetId) + readAnyCompliance(data) 读取，不在 CharacterImage 上存储。
 *
 * 注意：部分表（如 creator_instant_assets）的本地地址在 image_url 列而非 data.original_url，
 * 因此缓存时额外写入保留键 __local_url（resolveImageAssets 解析出的本地 URL），
 * 供 resolveComplianceAssetUrl 反查 asset:// 时优先使用（厂商 TOS 签名 URL 会过期）。
 */
const imageDataCache = new Map<string, Record<string, any>>();

/** 缓存中存放本地地址的保留键（避免与各业务 data 字段冲突） */
const LOCAL_URL_CACHE_KEY = '__local_url';

export const projectSyncApi = {
  /** 获取缓存的 image_asset.data（合规状态等由调用方通过 readAnyCompliance 解析） */
  getCachedImageData(assetId: string): Record<string, any> | undefined {
    return imageDataCache.get(assetId);
  },

  /** 清空 image_asset.data 缓存（项目切换时调用） */
  clearProjectCache(): void {
    imageDataCache.clear();
  },

  /** 清除指定 assetId 的缓存（图片重置/重新生成后使合规状态立即失效，无需刷新） */
  invalidateCachedImageData(assetId: string): void {
    imageDataCache.delete(assetId);
  },

  /**
   * 把厂商合规资产 URL（asset://asset-xxx 或裸 assetId）反查为可访问的图片 URL。
   * 扫描 image_asset.data 缓存，匹配合规信息中的厂商 assetId。
   * 优先返回数据表保存的本地地址（original_url，自家 OSS，不会过期）；
   * 厂商签名 url（TOS，约 11.5 小时过期）仅作为兜底。
   * 用于请求预览等场景展示 asset:// 参考图缩略图。
   */
  resolveComplianceAssetUrl(assetUrl: string): string | undefined {
    if (!assetUrl) return undefined;
    const id = assetUrl.startsWith('asset://') ? assetUrl.slice('asset://'.length) : assetUrl;
    if (!id) return undefined;
    for (const data of imageDataCache.values()) {
      const compliance = readAnyCompliance(data);
      if (compliance?.assetId === id) {
        // 优先本地地址：__local_url（image_url 列）> original_url > 厂商签名 url（会过期，兜底）
        return (
          data?.[LOCAL_URL_CACHE_KEY] || data?.original_url || compliance?.url
        );
      }
    }
    return undefined;
  },
  // Projects
  async getProjects(status?: 'active' | 'trashed') {
    return unpack<Project[]>(projectSyncApiRaw.getProjects(status));
  },

  /** 批量获取项目资产统计（角色/场景/片段/音频数量） */
  async getProjectStats(ids: string[]) {
    return unpack<
      Record<
        string,
        {
          characterCount: number;
          sceneCount: number;
          segmentCount: number;
          audioCount: number;
        }
      >
    >(projectSyncApiRaw.getProjectStats(ids));
  },

  async createProject(req: CreateProjectRequest) {
    return unpack<Project>(projectSyncApiRaw.createProject(req));
  },

  async updateProject(projectId: string, req: UpdateProjectRequest) {
    return unpack<Project>(projectSyncApiRaw.updateProject(projectId, req));
  },

  async deleteProject(projectId: string) {
    return unpack<{ message: string }>(projectSyncApiRaw.deleteProject(projectId));
  },

  async restoreProject(projectId: string) {
    return unpack<Project>(projectSyncApiRaw.restoreProject(projectId));
  },

  async purgeProject(projectId: string) {
    return unpack<{ message: string }>(projectSyncApiRaw.purgeProject(projectId));
  },

  // Music Projects
  async getMusicProjects() {
    return unpack<Project[]>(projectSyncApiRaw.getMusicProjects());
  },

  async createMusicProject(req: CreateProjectRequest) {
    return unpack<Project>(projectSyncApiRaw.createMusicProject(req));
  },

  async updateMusicProject(projectId: string, req: UpdateProjectRequest) {
    return unpack<Project>(projectSyncApiRaw.updateMusicProject(projectId, req));
  },

  async deleteMusicProject(projectId: string) {
    return unpack<{ message: string }>(projectSyncApiRaw.deleteMusicProject(projectId));
  },

  async archiveMusicProject(projectId: string) {
    return unpack<Project>(projectSyncApiRaw.archiveMusicProject(projectId));
  },

  async restoreMusicProject(projectId: string) {
    return unpack<Project>(projectSyncApiRaw.restoreMusicProject(projectId));
  },

  // Project Data
  async getProjectData(projectId: string, category?: string) {
    return unpack<ProjectData | null>(projectSyncApiRaw.getProjectData(projectId, category));
  },

  async saveProjectData(projectId: string, req: SaveProjectDataRequest) {
    return unpack<ProjectData>(projectSyncApiRaw.saveProjectData(projectId, req));
  },

  // Episodes
  async getEpisodeData(episodeId: string) {
    return unpack<{ episode: Episode; episodeData: EpisodeData | null }>(projectSyncApiRaw.getEpisodeData(episodeId));
  },

  async createEpisode(projectId: string, req: CreateEpisodeRequest) {
    return unpack<Episode>(projectSyncApiRaw.createEpisode(projectId, req));
  },

  async updateEpisode(episodeId: string, req: UpdateEpisodeRequest) {
    return unpack<Episode>(projectSyncApiRaw.updateEpisode(episodeId, req));
  },

  async saveEpisodeData(episodeId: string, req: SaveEpisodeDataRequest) {
    return unpack<EpisodeData>(projectSyncApiRaw.saveEpisodeData(episodeId, req));
  },

  async bulkSaveEpisodes(projectId: string, req: BulkSaveEpisodesRequest) {
    return unpack<{ success: number; conflicts: number; results: EpisodeData[] }>(projectSyncApiRaw.bulkSaveEpisodes(projectId, req));
  },

  async reorderEpisodes(projectId: string, req: ReorderEpisodesRequest) {
    return unpack<{ message: string }>(projectSyncApiRaw.reorderEpisodes(projectId, req));
  },

  async deleteEpisode(episodeId: string) {
    return unpack<{ message: string }>(projectSyncApiRaw.deleteEpisode(episodeId));
  },

  async clearProjectData(projectId: string) {
    return unpack<{ message: string }>(projectSyncApiRaw.clearProjectData(projectId));
  },

  // Snapshots
  async getSnapshots(projectId: string, params?: { scope?: string; episode_id?: string; limit?: number }) {
    return unpack<Snapshot[]>(projectSyncApiRaw.getSnapshots(projectId, params));
  },

  async createSnapshot(projectId: string, req: CreateSnapshotRequest) {
    return unpack<Snapshot>(projectSyncApiRaw.createSnapshot(projectId, req));
  },

  async restoreSnapshot(snapshotId: string) {
    return unpack<{ scope: string; restored: boolean }>(projectSyncApiRaw.restoreSnapshot(snapshotId));
  },

  // User Preferences
  async getUserPreference() {
    return unpack<UserPreference | null>(projectSyncApiRaw.getUserPreference());
  },

  async saveUserPreference(req: SaveUserPreferenceRequest) {
    return unpack<UserPreference>(projectSyncApiRaw.saveUserPreference(req));
  },

  // Drama Assets
  async getProjectAssets(projectId: string, category?: string, episode_number?: number) {
    return unpack<ProjectAsset | null>(projectSyncApiRaw.getProjectAssets(projectId, category, episode_number));
  },

  async saveProjectAssets(projectId: string, req: SaveProjectAssetRequest) {
    const cleaned = stripBase64Fields(req);
    return unpack<ProjectAsset>(projectSyncApiRaw.saveProjectAssets(projectId, cleaned));
  },

  async deleteProjectAssets(projectId: string, category?: string, episode_number?: number) {
    return unpack<{ message: string }>(projectSyncApiRaw.deleteProjectAssets(projectId, category, episode_number));
  },

  // Character / Scene Assets (按行存储)
  async listProjectAssets(projectId: string, categories?: string, episode_number?: number) {
    return unpack<ProjectAsset[]>(projectSyncApiRaw.listProjectAssets(projectId, categories, episode_number));
  },

  async bulkSaveProjectAssets(projectId: string, req: BulkSaveProjectAssetsRequest) {
    const cleaned = stripBase64Fields(req);
    return unpack<ProjectAsset[]>(projectSyncApiRaw.bulkSaveProjectAssets(projectId, cleaned));
  },

  async deleteProjectAsset(projectId: string, category: string, asset_key: string, episode_number?: number) {
    return unpack<{ message: string }>(projectSyncApiRaw.deleteProjectAsset(projectId, category, asset_key, episode_number));
  },

  // Image Assets
  async createImageAssets(projectId: string, req: { assets: any[] }) {
    return unpack<ProjectAsset[]>(projectSyncApiRaw.createImageAssets(projectId, req));
  },

  /** 导入数据附件转存：返回 [{ sourceUrl, url?, assetId?, error? }]（与入参顺序一致） */
  async transferAssets(projectId: string, req: Parameters<typeof projectSyncApiRaw.transferAssets>[1]) {
    return unpack<Array<{ sourceUrl: string; url?: string; assetId?: string; error?: string }>>(
      projectSyncApiRaw.transferAssets(projectId, req),
    );
  },

  /** 清理本项目已废弃的旧资产文件：返回 { scanned, kept, deleted, failed[] } */
  async cleanupOrphanAssets(projectId: string, req: { projectType?: string } = {}) {
    return unpack<{ scanned: number; kept: number; deleted: number; failed: string[]; mode: string; prefix: string }>(
      projectSyncApiRaw.cleanupOrphanAssets(projectId, req),
    );
  },

  async resolveImageAssets(projectId: string, req: { asset_ids: string[] }) {
    const result = await unpack<Record<string, { url: string; thumbnailUrl?: string; status: string; assetType: string; metadata?: Record<string, any>; data?: Record<string, any> }>>(projectSyncApiRaw.resolveImageAssets(projectId, req));
    // 合并填充 image_asset.data 缓存（同时记录解析出的本地地址 __local_url，
    // 部分表的本地地址在 image_url 列，data 里没有 original_url）
    if (result.success && result.data) {
      for (const [assetId, resolved] of Object.entries(result.data)) {
        if (resolved?.data || resolved?.url) {
          imageDataCache.set(assetId, {
            ...imageDataCache.get(assetId),
            ...resolved.data,
            ...(resolved.url ? { [LOCAL_URL_CACHE_KEY]: resolved.url } : {}),
          });
        }
      }
    }
    return result;
  },

  async listImageAssets(projectId: string, filters?: { episode_number?: number; asset_type?: string }) {
    return unpack<{ id: string; original_url: string; thumbnail_url?: string; asset_type: string; status: string; metadata?: Record<string, any> }[]>(
      projectSyncApiRaw.listImageAssets(projectId, filters),
    );
  },

  async uploadImageAsset(projectId: string, formData: FormData) {
    return unpack<{ assetId: string; url: string; filename: string }>(projectSyncApiRaw.uploadImageAsset(projectId, formData));
  },

  /** 合并 patch 到指定 image_asset 行的 data（通用，厂商无关），成功后更新本地缓存 */
  async patchImageAssetData(projectId: string, assetKey: string, patch: Record<string, any>) {
    const result = await unpack<{ updated: boolean }>(
      projectSyncApiRaw.patchImageAssetData(projectId, assetKey, patch),
    );
    // patch 调用成功即更新本地缓存（patch 内容是我们刚写入的，直接信任）
    // 不依赖 result.data.updated，避免响应格式差异导致缓存未更新
    if (result.success) {
      const existing = imageDataCache.get(assetKey) || {};
      imageDataCache.set(assetKey, { ...existing, ...patch });
    }
    return result;
  },

  // Drama Episodes
  async getDramaEpisodes(projectId: string) {
    return unpack<DramaEpisode[]>(projectSyncApiRaw.getDramaEpisodes(projectId));
  },

  async getDramaEpisode(episodeId: string) {
    return unpack<{ episode: DramaEpisode; episodeData: DramaEpisodeData | null; scenes: Episode[] }>(projectSyncApiRaw.getDramaEpisode(episodeId));
  },

  async createDramaEpisode(req: CreateDramaEpisodeRequest) {
    return unpack<DramaEpisode>(projectSyncApiRaw.createDramaEpisode(req));
  },

  async updateDramaEpisode(episodeId: string, req: UpdateDramaEpisodeRequest) {
    return unpack<DramaEpisode>(projectSyncApiRaw.updateDramaEpisode(episodeId, req));
  },

  async deleteDramaEpisode(episodeId: string) {
    return unpack<{ message: string }>(projectSyncApiRaw.deleteDramaEpisode(episodeId));
  },

  async saveDramaEpisodeData(episodeId: string, req: SaveDramaEpisodeDataRequest) {
    return unpack<DramaEpisodeData>(projectSyncApiRaw.saveDramaEpisodeData(episodeId, req));
  },

  async reorderDramaEpisodes(req: ReorderDramaEpisodesRequest) {
    return unpack<{ message: string }>(projectSyncApiRaw.reorderDramaEpisodes(req));
  },

  async assignScenesToEpisode(episodeId: string, sceneIds: string[]) {
    return unpack<{ message: string }>(projectSyncApiRaw.assignScenesToEpisode(episodeId, sceneIds));
  },

  // Music Project Data
  async getMusicProjectData(projectId: string) {
    return unpack<ProjectData | null>(projectSyncApiRaw.getMusicProjectData(projectId));
  },

  async saveMusicProjectData(projectId: string, req: { data: Record<string, any> }) {
    return unpack<ProjectData>(projectSyncApiRaw.saveMusicProjectData(projectId, req));
  },

  async deleteMusicProjectData(projectId: string) {
    return unpack<{ message: string }>(projectSyncApiRaw.deleteMusicProjectData(projectId));
  },

  async deleteMusicTaskData(projectId: string, taskId: string) {
    return unpack<{ message: string }>(projectSyncApiRaw.deleteMusicTaskData(projectId, taskId));
  },

  // Music Project Assets
  async getMusicProjectAssets(projectId: string) {
    return unpack<ProjectAsset | null>(projectSyncApiRaw.getMusicProjectAssets(projectId));
  },

  async saveMusicProjectAssets(projectId: string, req: { data: Record<string, any> }) {
    return unpack<ProjectAsset>(projectSyncApiRaw.saveMusicProjectAssets(projectId, req));
  },

  async deleteMusicProjectAssets(projectId: string) {
    return unpack<{ message: string }>(projectSyncApiRaw.deleteMusicProjectAssets(projectId));
  },

  async deleteMusicTaskAssets(projectId: string, taskId: string) {
    return unpack<{ message: string }>(projectSyncApiRaw.deleteMusicTaskAssets(projectId, taskId));
  },

  // MV2 Projects（专业级 MV 制作，creator_mv2_ 表，无分集）
  async getMv2Projects(status?: 'active' | 'trashed') {
    return unpack<Project[]>(projectSyncApiRaw.getMv2Projects(status));
  },

  async createMv2Project(req: CreateProjectRequest) {
    return unpack<Project>(projectSyncApiRaw.createMv2Project(req));
  },

  async updateMv2Project(projectId: string, req: UpdateProjectRequest) {
    return unpack<Project>(projectSyncApiRaw.updateMv2Project(projectId, req));
  },

  async deleteMv2Project(projectId: string) {
    return unpack<{ message: string }>(projectSyncApiRaw.deleteMv2Project(projectId));
  },

  async restoreMv2Project(projectId: string) {
    return unpack<Project>(projectSyncApiRaw.restoreMv2Project(projectId));
  },

  async purgeMv2Project(projectId: string) {
    return unpack<{ message: string }>(projectSyncApiRaw.purgeMv2Project(projectId));
  },

  // MV2 Project Data
  async getMv2ProjectData(projectId: string) {
    return unpack<ProjectData | null>(projectSyncApiRaw.getMv2ProjectData(projectId));
  },

  async saveMv2ProjectData(projectId: string, req: { data: Record<string, any> }) {
    const cleaned = stripBase64Fields(req);
    return unpack<ProjectData>(projectSyncApiRaw.saveMv2ProjectData(projectId, cleaned));
  },

  async deleteMv2ProjectData(projectId: string) {
    return unpack<{ message: string }>(projectSyncApiRaw.deleteMv2ProjectData(projectId));
  },

  // MV2 Project Assets（按行存储）
  async listMv2ProjectAssets(projectId: string, categories?: string, episode_number?: number) {
    return unpack<ProjectAsset[]>(projectSyncApiRaw.listMv2ProjectAssets(projectId, categories, episode_number));
  },

  async bulkSaveMv2ProjectAssets(projectId: string, req: { assets: any[] }) {
    const cleaned = stripBase64Fields(req);
    return unpack<ProjectAsset[]>(projectSyncApiRaw.bulkSaveMv2ProjectAssets(projectId, cleaned));
  },

  async deleteMv2ProjectAsset(projectId: string, category: string, asset_key: string, episode_number?: number) {
    return unpack<{ message: string }>(
      projectSyncApiRaw.deleteMv2ProjectAsset(projectId, category, asset_key, episode_number),
    );
  },

  // MV2 Segments（片段）
  async getMv2Segments(projectId: string) {
    return unpack<any[]>(projectSyncApiRaw.getMv2Segments(projectId));
  },

  async saveMv2Segment(
    projectId: string,
    segmentIndex: number,
    req: { meta?: Record<string, any>; data?: Record<string, any> },
  ) {
    const cleaned = stripBase64Fields(req);
    return unpack<any>(projectSyncApiRaw.saveMv2Segment(projectId, segmentIndex, cleaned));
  },

  async deleteMv2Segment(projectId: string, segmentIndex: number) {
    return unpack<{ message: string }>(projectSyncApiRaw.deleteMv2Segment(projectId, segmentIndex));
  },

  // AD2 Projects（专业级广告片制作，creator_ad2_ 表，无分集）
  async getAd2Projects(status?: 'active' | 'trashed') {
    return unpack<Project[]>(projectSyncApiRaw.getAd2Projects(status));
  },

  async createAd2Project(req: CreateProjectRequest) {
    return unpack<Project>(projectSyncApiRaw.createAd2Project(req));
  },

  async updateAd2Project(projectId: string, req: UpdateProjectRequest) {
    return unpack<Project>(projectSyncApiRaw.updateAd2Project(projectId, req));
  },

  async deleteAd2Project(projectId: string) {
    return unpack<{ message: string }>(projectSyncApiRaw.deleteAd2Project(projectId));
  },

  async restoreAd2Project(projectId: string) {
    return unpack<Project>(projectSyncApiRaw.restoreAd2Project(projectId));
  },

  async purgeAd2Project(projectId: string) {
    return unpack<{ message: string }>(projectSyncApiRaw.purgeAd2Project(projectId));
  },

  // AD2 Project Data
  async getAd2ProjectData(projectId: string) {
    return unpack<ProjectData | null>(projectSyncApiRaw.getAd2ProjectData(projectId));
  },

  async saveAd2ProjectData(projectId: string, req: { data: Record<string, any> }) {
    const cleaned = stripBase64Fields(req);
    return unpack<ProjectData>(projectSyncApiRaw.saveAd2ProjectData(projectId, cleaned));
  },

  async deleteAd2ProjectData(projectId: string) {
    return unpack<{ message: string }>(projectSyncApiRaw.deleteAd2ProjectData(projectId));
  },

  // AD2 Project Assets（按行存储）
  async listAd2ProjectAssets(projectId: string, categories?: string, episode_number?: number) {
    return unpack<ProjectAsset[]>(projectSyncApiRaw.listAd2ProjectAssets(projectId, categories, episode_number));
  },

  async bulkSaveAd2ProjectAssets(projectId: string, req: { assets: any[] }) {
    const cleaned = stripBase64Fields(req);
    return unpack<ProjectAsset[]>(projectSyncApiRaw.bulkSaveAd2ProjectAssets(projectId, cleaned));
  },

  async deleteAd2ProjectAsset(projectId: string, category: string, asset_key: string, episode_number?: number) {
    return unpack<{ message: string }>(
      projectSyncApiRaw.deleteAd2ProjectAsset(projectId, category, asset_key, episode_number),
    );
  },

  // AD2 Segments（片段）
  async getAd2Segments(projectId: string) {
    return unpack<any[]>(projectSyncApiRaw.getAd2Segments(projectId));
  },

  async saveAd2Segment(
    projectId: string,
    segmentIndex: number,
    req: { meta?: Record<string, any>; data?: Record<string, any> },
  ) {
    const cleaned = stripBase64Fields(req);
    return unpack<any>(projectSyncApiRaw.saveAd2Segment(projectId, segmentIndex, cleaned));
  },

  async deleteAd2Segment(projectId: string, segmentIndex: number) {
    return unpack<{ message: string }>(projectSyncApiRaw.deleteAd2Segment(projectId, segmentIndex));
  },

  // Agreements
  async getAgreementByType(type: string) {
    return unpack<Agreement | null>(projectSyncApiRaw.getAgreementByType(type));
  },

  async getUserAgreementStatus(type: string) {
    return unpack<AgreementStatus>(projectSyncApiRaw.getUserAgreementStatus(type));
  },
};
