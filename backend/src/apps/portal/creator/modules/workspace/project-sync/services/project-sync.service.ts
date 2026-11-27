import { Injectable } from '@nestjs/common';
import { ProjectService } from './project.service';
import { EpisodeService } from './episode.service';
import { DramaEpisodeService } from './drama-episode.service';
import { InstantProjectService } from './instant-project.service';
import { SnapshotService } from './snapshot.service';
import { UserPreferenceService } from './user-preference.service';
import {
  CreateProjectDto,
  UpdateProjectDto,
  SaveProjectDataDto,
  SaveUserPreferenceDto,
  GetProjectsQueryDto,
  CreateAgreementDto,
  UpdateAgreementDto,
} from '../dto/project-sync.dto';
import {
  CreateEpisodeDto,
  UpdateEpisodeDto,
  SaveEpisodeDataDto,
  BulkSaveEpisodesDto,
  ReorderEpisodesDto,
} from '../dto/episode.dto';
import { CreateSnapshotDto } from '../dto/snapshot.dto';
import { BulkSaveProjectAssetsDto } from '../dto/project-assets.dto';

/**
 * ProjectSyncService Facade
 * 向后兼容：所有方法委托给对应的领域 Service
 * 新代码建议直接使用子 Service
 */
@Injectable()
export class ProjectSyncService {
  constructor(
    private readonly projectService: ProjectService,
    private readonly episodeService: EpisodeService,
    private readonly dramaEpisodeService: DramaEpisodeService,
    private readonly instantProjectService: InstantProjectService,
    private readonly snapshotService: SnapshotService,
    private readonly userPreferenceService: UserPreferenceService,
  ) {}

  // ========== Projects (委托给 ProjectService) ==========

  async getProjects(memberId: number, query: GetProjectsQueryDto) {
    return this.projectService.getProjects(memberId, query);
  }

  /** 批量获取项目资产统计（角色/场景/片段/音频数量） */
  async getProjectStats(memberId: number, projectIds: string[]) {
    return this.projectService.getProjectsStats(memberId, projectIds);
  }

  async createProject(memberId: number, dto: CreateProjectDto) {
    return this.projectService.createProject(memberId, dto);
  }

  async updateProject(
    memberId: number,
    projectId: string,
    dto: UpdateProjectDto,
  ) {
    return this.projectService.updateProject(memberId, projectId, dto);
  }

  async deleteProject(memberId: number, projectId: string) {
    return this.projectService.deleteProject(memberId, projectId);
  }

  async restoreProject(memberId: number, projectId: string) {
    return this.projectService.restoreProject(memberId, projectId);
  }

  async purgeProject(memberId: number, projectId: string) {
    return this.projectService.purgeProject(memberId, projectId);
  }

  /** 删除会员场景：硬删除该会员名下全部项目及关联数据（含回收站），委托 ProjectService */
  async purgeAllMemberProjects(memberId: number) {
    return this.projectService.purgeAllMemberProjects(memberId);
  }

  // ========== Project Data (委托给 ProjectService) ==========

  async getProjectData(memberId: number, projectId: string, category?: string) {
    return this.projectService.getProjectData(memberId, projectId, category);
  }

  async saveProjectData(
    memberId: number,
    projectId: string,
    dto: SaveProjectDataDto,
  ) {
    return this.projectService.saveProjectData(memberId, projectId, dto);
  }

  async deleteProjectData(
    memberId: number,
    projectId: string,
    category?: string,
  ) {
    return this.projectService.deleteProjectData(memberId, projectId, category);
  }

  // ========== Episodes (委托给 EpisodeService) ==========

  async getEpisodeData(memberId: number, episodeId: string) {
    return this.episodeService.getEpisodeData(memberId, episodeId);
  }

  async createEpisode(
    memberId: number,
    projectId: string,
    dto: CreateEpisodeDto,
  ) {
    return this.episodeService.createEpisode(memberId, projectId, dto);
  }

  async updateEpisode(
    memberId: number,
    episodeId: string,
    dto: UpdateEpisodeDto,
  ) {
    return this.episodeService.updateEpisode(memberId, episodeId, dto);
  }

  async saveEpisodeData(
    memberId: number,
    episodeId: string,
    dto: SaveEpisodeDataDto,
  ) {
    return this.episodeService.saveEpisodeData(memberId, episodeId, dto);
  }

  async bulkSaveEpisodes(
    memberId: number,
    projectId: string,
    dto: BulkSaveEpisodesDto,
  ) {
    return this.episodeService.bulkSaveEpisodes(memberId, projectId, dto);
  }

  async deleteEpisode(memberId: number, episodeId: string) {
    return this.episodeService.deleteEpisode(memberId, episodeId);
  }

  async reorderEpisodes(
    memberId: number,
    projectId: string,
    dto: ReorderEpisodesDto,
  ) {
    return this.episodeService.reorderEpisodes(memberId, projectId, dto);
  }

  // ========== Snapshots (委托给 SnapshotService) ==========

  async getSnapshots(
    memberId: number,
    projectId: string,
    options?: { scope?: string; episode_id?: string; limit?: number },
  ) {
    return this.snapshotService.getSnapshots(memberId, projectId, options);
  }

  async createSnapshot(
    memberId: number,
    projectId: string,
    dto: CreateSnapshotDto,
  ) {
    return this.snapshotService.createSnapshot(memberId, projectId, dto);
  }

  async restoreSnapshot(memberId: number, snapshotId: string) {
    return this.snapshotService.restoreSnapshot(memberId, snapshotId);
  }

  // ========== User Preferences (委托给 UserPreferenceService) ==========

  async getUserPreference(memberId: number) {
    return this.userPreferenceService.getUserPreference(memberId);
  }

  async saveUserPreference(memberId: number, dto: SaveUserPreferenceDto) {
    return this.userPreferenceService.saveUserPreference(memberId, dto);
  }

  // ========== Drama Episodes (委托给 DramaEpisodeService) ==========

  async getDramaEpisodes(memberId: number, projectId: string) {
    return this.dramaEpisodeService.getDramaEpisodes(memberId, projectId);
  }

  async getDramaEpisode(memberId: number, episodeId: string) {
    return this.dramaEpisodeService.getDramaEpisode(memberId, episodeId);
  }

  async createDramaEpisode(
    memberId: number,
    projectId: string,
    dto: {
      episode_number: number;
      title?: string;
      script?: string;
      duration?: number;
      cover_url?: string;
    },
  ) {
    return this.dramaEpisodeService.createDramaEpisode(
      memberId,
      projectId,
      dto,
    );
  }

  async updateDramaEpisode(
    memberId: number,
    episodeId: string,
    dto: Partial<
      import('../entities/creator-drama-episode.entity').CreatorDramaEpisodeEntity
    >,
  ) {
    return this.dramaEpisodeService.updateDramaEpisode(
      memberId,
      episodeId,
      dto,
    );
  }

  async deleteDramaEpisode(memberId: number, episodeId: string) {
    return this.dramaEpisodeService.deleteDramaEpisode(memberId, episodeId);
  }

  async saveDramaEpisodeData(
    memberId: number,
    episodeId: string,
    dto: { data: Record<string, any> },
  ) {
    return this.dramaEpisodeService.saveDramaEpisodeData(
      memberId,
      episodeId,
      dto,
    );
  }

  async reorderDramaEpisodes(
    memberId: number,
    projectId: string,
    dto: { episode_ids: string[] },
  ) {
    return this.dramaEpisodeService.reorderDramaEpisodes(
      memberId,
      projectId,
      dto,
    );
  }

  async assignScenesToEpisode(
    memberId: number,
    episodeId: string,
    sceneIds: string[],
  ) {
    return this.dramaEpisodeService.assignScenesToEpisode(
      memberId,
      episodeId,
      sceneIds,
    );
  }

  // ========== Drama Assets (委托给 DramaEpisodeService / InstantProjectService) ==========

  async getProjectAssets(
    memberId: number,
    projectId: string,
    category?: string,
    episode_number?: number,
  ) {
    const isInstant = await this.projectService.isInstantProject(projectId);
    if (isInstant) {
      return this.instantProjectService.getProjectAssets(
        memberId,
        projectId,
        category,
        episode_number?.toString(),
      );
    }
    return this.dramaEpisodeService.getProjectAssets(
      memberId,
      projectId,
      category,
      episode_number,
    );
  }

  async saveProjectAssets(
    memberId: number,
    projectId: string,
    dto: {
      category: string;
      data: Record<string, any>;
      episode_number?: number;
    },
  ) {
    const isInstant = await this.projectService.isInstantProject(projectId);
    if (isInstant) {
      return this.instantProjectService.saveProjectAssets(memberId, projectId, {
        category: dto.category,
        data: dto.data,
        asset_key: dto.episode_number?.toString() ?? '',
      });
    }
    return this.dramaEpisodeService.saveProjectAssets(memberId, projectId, dto);
  }

  async deleteProjectAssets(
    memberId: number,
    projectId: string,
    category?: string,
    episode_number?: number,
  ) {
    const isInstant = await this.projectService.isInstantProject(projectId);
    if (isInstant) {
      return this.instantProjectService.deleteProjectAssets(
        memberId,
        projectId,
        category,
        episode_number?.toString(),
      );
    }
    return this.dramaEpisodeService.deleteProjectAssets(
      memberId,
      projectId,
      category,
      episode_number,
    );
  }

  /**
   * 彻底清空项目业务数据（导入前清空）。仅 drama 模式支持。
   */
  async clearProjectData(memberId: number, projectId: string) {
    return this.dramaEpisodeService.clearProjectData(memberId, projectId);
  }

  async listProjectAssets(
    memberId: number,
    projectId: string,
    categories?: string,
    episode_number?: number,
  ) {
    const categoryList = categories
      ? categories
          .split(',')
          .map((c) => c.trim())
          .filter(Boolean)
      : undefined;
    return this.dramaEpisodeService.listProjectAssets(
      memberId,
      projectId,
      categoryList,
      episode_number,
    );
  }

  async bulkSaveProjectAssets(
    memberId: number,
    projectId: string,
    dto: BulkSaveProjectAssetsDto,
  ) {
    return this.dramaEpisodeService.bulkSaveProjectAssets(
      memberId,
      projectId,
      dto,
    );
  }

  async deleteProjectAsset(
    memberId: number,
    projectId: string,
    category: string,
    asset_key: string,
    episode_number?: number,
  ) {
    return this.dramaEpisodeService.deleteProjectAsset(
      memberId,
      projectId,
      category,
      asset_key,
      episode_number,
    );
  }


  // ========== Agreements (委托给 UserPreferenceService) ==========

  async getAgreement(type: string, version?: string) {
    return this.userPreferenceService.getAgreement(type, version);
  }

  async getAgreementById(id: string) {
    return this.userPreferenceService.getAgreementById(id);
  }

  async createAgreement(dto: CreateAgreementDto) {
    return this.userPreferenceService.createAgreement(dto);
  }

  async updateAgreement(id: string, dto: UpdateAgreementDto) {
    return this.userPreferenceService.updateAgreement(id, dto);
  }

  async deleteAgreement(id: string) {
    return this.userPreferenceService.deleteAgreement(id);
  }

  async listAgreements(type?: string) {
    return this.userPreferenceService.listAgreements(type);
  }

  async getUserAgreementStatus(memberId: number, type: string) {
    return this.userPreferenceService.getUserAgreementStatus(memberId, type);
  }
}
