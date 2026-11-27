import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, IsNull, In } from 'typeorm';
import { CreatorProjectEntity } from '../entities/creator-project.entity';
import { CreatorProjectDataEntity } from '../entities/creator-project-data.entity';
import { CreatorEpisodeEntity } from '../entities/creator-episode.entity';
import { CreatorEpisodeDataEntity } from '../entities/creator-episode-data.entity';
import { CreatorDramaEpisodeDataEntity } from '../entities/creator-drama-episode-data.entity';
import { CreatorDramaAssetEntity } from '../entities/creator-drama-asset.entity';
import { CreatorInstantProjectEntity } from '../entities/creator-instant-project.entity';
import { CreatorInstantProjectDataEntity } from '../entities/creator-instant-project-data.entity';
import { CreatorInstantSegmentEntity } from '../entities/creator-instant-segment.entity';
import {
  CreateProjectDto,
  UpdateProjectDto,
  SaveProjectDataDto,
  GetProjectsQueryDto,
} from '../dto/project-sync.dto';
import { ProjectSyncCacheService } from './project-sync.cache.service';
import { EpisodeSyncHelperService } from './episode-sync-helper.service';
import { InstantProjectService } from './instant-project.service';

/**
 * 普通项目服务
 * 处理普通项目的 CRUD、全局数据管理以及 episodes/segments 同步
 */
@Injectable()
export class ProjectService {
  constructor(
    @InjectRepository(CreatorProjectEntity)
    private projectRepo: Repository<CreatorProjectEntity>,
    @InjectRepository(CreatorProjectDataEntity)
    private projectDataRepo: Repository<CreatorProjectDataEntity>,
    @InjectRepository(CreatorEpisodeEntity)
    private episodeRepo: Repository<CreatorEpisodeEntity>,
    @InjectRepository(CreatorEpisodeDataEntity)
    private episodeDataRepo: Repository<CreatorEpisodeDataEntity>,
    @InjectRepository(CreatorDramaEpisodeDataEntity)
    private dramaEpisodeDataRepo: Repository<CreatorDramaEpisodeDataEntity>,
    @InjectRepository(CreatorDramaAssetEntity)
    private dramaAssetRepo: Repository<CreatorDramaAssetEntity>,
    @InjectRepository(CreatorInstantProjectEntity)
    private instantProjectRepo: Repository<CreatorInstantProjectEntity>,
    private cacheService: ProjectSyncCacheService,
    private syncHelper: EpisodeSyncHelperService,
    private instantProjectService: InstantProjectService,
  ) {}

  private calcDataSize(data: Record<string, any>): number {
    try {
      return Buffer.byteLength(JSON.stringify(data), 'utf8');
    } catch {
      return 0;
    }
  }

  /**
   * 解析项目ID对应的项目类型与实体
   * instant 项目优先查询，查不到再查 drama 项目
   */
  private async resolveProject(
    projectId: string,
  ): Promise<
    | { type: 'instant'; project: CreatorInstantProjectEntity }
    | { type: 'drama'; project: CreatorProjectEntity }
  > {
    const instantProject = await this.instantProjectRepo.findOne({
      where: { id: projectId },
      withDeleted: true,
    });
    if (instantProject) {
      return { type: 'instant', project: instantProject };
    }

    const dramaProject = await this.projectRepo.findOne({
      where: { id: projectId },
      withDeleted: true,
    });
    if (dramaProject) {
      return { type: 'drama', project: dramaProject };
    }

    throw new NotFoundException('项目不存在');
  }

  /**
   * 判断指定项目是否为 instant 项目
   */
  async isInstantProject(projectId: string): Promise<boolean> {
    const count = await this.instantProjectRepo.count({
      where: { id: projectId },
    });
    return count > 0;
  }

  /**
   * 批量统计项目资产数量（用于项目列表卡片展示）
   * 剧本模式：角色/场景来自 creator_drama_project_assets，片段来自
   * creator_drama_scenes 真实片段行数（数据库为唯一真相源，不信任
   * creator_drama_episodes.scene_count 缓存列——该列曾被「先 update 再被
   * 旧实体写回」的历史 bug 污染，缓存值与真实行数漂移），音频来自项目数据
   * data.audioAssets；即时模式：角色/场景来自 creator_instant_assets。
   * 项目归属查询带 withDeleted：回收站（软删）项目的资产行仍在库，
   * 同样返回真实统计，卡片不再恒显「暂无资产」。
   */
  async getProjectsStats(
    memberId: number,
    projectIds: string[],
  ): Promise<
    Record<
      string,
      {
        characterCount: number;
        sceneCount: number;
        segmentCount: number;
        audioCount: number;
      }
    >
  > {
    const stats: Record<
      string,
      {
        characterCount: number;
        sceneCount: number;
        segmentCount: number;
        audioCount: number;
      }
    > = {};
    const ids = [...new Set(projectIds)].filter(Boolean).slice(0, 100);
    for (const id of ids) {
      stats[id] = {
        characterCount: 0,
        sceneCount: 0,
        segmentCount: 0,
        audioCount: 0,
      };
    }
    if (ids.length === 0) return stats;

    // 按项目表区分即时/剧本项目（仅统计本人项目；withDeleted 让回收站软删项目同样出数）
    const [instantProjects, dramaProjects] = await Promise.all([
      this.instantProjectRepo.find({
        where: { id: In(ids), member_id: memberId },
        select: ['id'],
        withDeleted: true,
      }),
      this.projectRepo.find({
        where: { id: In(ids), member_id: memberId },
        select: ['id', 'category'],
        withDeleted: true,
      }),
    ]);
    const instantIds = instantProjects.map((p) => p.id);
    const dramaIds = dramaProjects.map((p) => p.id);

    // 即时项目：角色/场景计数
    if (instantIds.length > 0) {
      const instantCounts = await this.instantProjectService.getAssetCounts(
        memberId,
        instantIds,
      );
      for (const [projectId, counts] of instantCounts) {
        if (stats[projectId]) {
          stats[projectId].characterCount = counts.characterCount;
          stats[projectId].sceneCount = counts.sceneCount;
        }
      }
    }

    if (dramaIds.length > 0) {
      // 剧本项目：角色/场景计数
      const assetRows = await this.dramaAssetRepo
        .createQueryBuilder('a')
        .select('a.project_id', 'projectId')
        .addSelect('a.category', 'category')
        .addSelect('COUNT(*)', 'count')
        .where('a.project_id IN (:...dramaIds)', { dramaIds })
        .andWhere('a.member_id = :memberId', { memberId })
        .andWhere('a.category IN (:...cats)', { cats: ['character', 'scene'] })
        .andWhere('a.deleted_at IS NULL')
        .groupBy('a.project_id')
        .addGroupBy('a.category')
        .getRawMany<{ projectId: string; category: string; count: string }>();
      for (const row of assetRows) {
        const entry = stats[row.projectId];
        if (!entry) continue;
        if (row.category === 'character') {
          entry.characterCount = Number(row.count);
        } else if (row.category === 'scene') {
          entry.sceneCount = Number(row.count);
        }
      }

      // 剧本项目：片段数 = creator_drama_scenes 真实片段行数（按项目聚合）。
      // 不再对分集 scene_count 缓存列求和：该列在历史版本中被「先 update 再被
      // 内存旧实体 save 写回」的 bug 反复污染，与真实片段行数漂移
      // （实测同一项目缓存 59 vs 真实 80、缓存 0 vs 真实 18），缓存不可信。
      const segmentRows = await this.episodeRepo
        .createQueryBuilder('s')
        .select('s.project_id', 'projectId')
        .addSelect('COUNT(*)', 'segmentCount')
        .where('s.project_id IN (:...dramaIds)', { dramaIds })
        .andWhere('s.member_id = :memberId', { memberId })
        .groupBy('s.project_id')
        .getRawMany<{ projectId: string; segmentCount: string }>();
      for (const row of segmentRows) {
        const entry = stats[row.projectId];
        if (entry) entry.segmentCount = Number(row.segmentCount);
      }

      // 剧本项目：音频数 = 项目数据 data.audioAssets 长度。
      // project_data.category 与项目主表 category 一致（创建/保存时同值写入），
      // 不能写死 'drama'——creative 项目的 audioAssets 存在 category='creative'
      // 的行里，写死会让创意视频项目音频统计恒为 0。按项目 category 分桶查询。
      const dramaIdsByCategory = new Map<string, string[]>();
      for (const p of dramaProjects) {
        const list = dramaIdsByCategory.get(p.category) || [];
        list.push(p.id);
        dramaIdsByCategory.set(p.category, list);
      }
      for (const [projectCategory, categoryIds] of dramaIdsByCategory) {
        const dataRows = await this.projectDataRepo.find({
          where: {
            project_id: In(categoryIds),
            member_id: memberId,
            category: projectCategory,
          },
          select: ['project_id', 'data'],
        });
        for (const row of dataRows) {
          const entry = stats[row.project_id];
          const audioAssets = row.data?.audioAssets;
          if (entry && Array.isArray(audioAssets)) {
            entry.audioCount = audioAssets.length;
          }
        }
      }
    }

    return stats;
  }

  /**
   * 校验当前会员是否拥有指定项目的操作权限
   */
  private async verifyProjectOwnership(
    memberId: number,
    projectId: string,
  ): Promise<void> {
    const resolved = await this.resolveProject(projectId);
    if (resolved.project.member_id !== memberId) {
      throw new ForbiddenException('无权操作此项目');
    }
  }

  /** 供创作锁等外部模块复用同一套项目归属校验口径 */
  async assertProjectOwned(
    memberId: number,
    projectId: string,
  ): Promise<void> {
    await this.verifyProjectOwnership(memberId, projectId);
  }

  // ========== Projects CRUD ==========

  async getProjects(
    memberId: number,
    query: GetProjectsQueryDto,
  ): Promise<{ list: CreatorProjectEntity[]; total: number }> {
    const { status = 'active', page = 1, pageSize = 20 } = query;

    // 1. 尝试缓存
    const cached = await this.cacheService.getProjectList(
      memberId,
      status,
      page,
      pageSize,
    );
    if (cached) {
      return cached;
    }

    const skip = (page - 1) * pageSize;

    // 2. drama 项目：query builder（active 默认过滤软删，trashed 查回收站）
    const dramaQb = this.projectRepo
      .createQueryBuilder('p')
      .where('p.member_id = :memberId', { memberId })
      .orderBy('p.updated_at', 'DESC');
    if (status === 'trashed') {
      dramaQb.withDeleted().andWhere('p.deleted_at IS NOT NULL');
    }
    const [dramaList, dramaTotal] = await dramaQb.getManyAndCount();

    // 3. instant 项目：复用 InstantProjectService（已支持 status 维度）
    const instantResult = await this.instantProjectService.getProjects(
      memberId,
      status === 'trashed' ? 'trashed' : 'active',
    );
    const instantList = instantResult.list;
    const instantTotal = instantResult.total;

    // 合并并按更新时间降序排序
    const mergedList = [...dramaList, ...instantList].sort(
      (a, b) =>
        new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime(),
    );

    const total = dramaTotal + instantTotal;
    const paginatedList = mergedList.slice(skip, skip + pageSize);

    const result = { list: paginatedList, total };

    // 4. 写入缓存
    await this.cacheService.setProjectList(
      memberId,
      status,
      page,
      pageSize,
      result,
    );

    return result;
  }

  async createProject(
    memberId: number,
    dto: CreateProjectDto,
  ): Promise<CreatorProjectEntity> {
    // instant 项目走独立 Service
    if (dto.type === 'instant') {
      const instantProject = await this.instantProjectService.createProject(
        memberId,
        dto,
      );
      await this.cacheService.invalidateProjectList(memberId);
      // 映射为统一的项目实体返回
      return this.mapInstantProjectToProject(instantProject);
    }

    const savedProject = await this.projectRepo.manager.transaction(
      async (manager) => {
        // 1. 创建项目
        const project = manager.create(CreatorProjectEntity, {
          id: dto.id,
          member_id: memberId,
          name: dto.name,
          category: dto.category,
          type: dto.type,
          aspect_ratio: dto.aspect_ratio || '16:9',
          description: dto.description,
          cover_url: dto.cover_url,
        });
        const result = await manager.save(project);

        // 2. 初始化项目全局数据
        const projectData = manager.create(CreatorProjectDataEntity, {
          project_id: dto.id,
          member_id: memberId,
          category: dto.category,
          data: {},
          version: 1,
          edit_count: 0,
          data_size: 0,
        });
        await manager.save(projectData);

        // 3. 初始化项目资产记录（creator_drama_project_assets）
        // 升级：
        // - drama 项目不再预创建 category=drama 的资产行，角色/场景改为按行存储，
        //   其它项目级字段存入 creator_project_data。
        // - episode_meta: 存储分集列表元信息（episodeList/currentEpisode/episodeIdMap）
        // - script: 存储第1集剧本（按分集存储，episode_number=1）
        // 关键修复：script 资产的 episode_number 必须是 1（对应默认第1集），不得使用默认值 0，
        // 否则会产生 episode_number=0 的空壳记录，导致第1集剧本被错误写入/读取。
        const initAssetCategories: any[] = [
          { category: 'episode_meta', data: {} }, // 分集列表元信息
          { category: 'script', data: { script: '' }, episode_number: 1 }, // 第1集剧本占位
        ];

        // 非 drama 项目保留原有 category 资产行（兼容 music/mv/novel 等）
        if (dto.category !== 'drama') {
          initAssetCategories.unshift({ category: dto.category, data: {} });
        }
        for (const initAsset of initAssetCategories) {
          const assetRecord = manager.create(CreatorDramaAssetEntity, {
            project_id: dto.id,
            member_id: memberId,
            category: initAsset.category,
            episode_number: initAsset.episode_number ?? 0,
            data: initAsset.data,
            version: 1,
            edit_count: 0,
            data_size: this.calcDataSize(initAsset.data),
          });
          await manager.save(assetRecord);
        }

        return result;
      },
    );

    // 失效项目列表缓存,确保后续 getProjects 立即返回包含新项目的最新数据
    await this.cacheService.invalidateProjectList(memberId);

    return savedProject;
  }

  async updateProject(
    memberId: number,
    projectId: string,
    dto: UpdateProjectDto,
  ): Promise<CreatorProjectEntity> {
    const resolved = await this.resolveProject(projectId);
    if (resolved.project.member_id !== memberId) {
      throw new ForbiddenException('无权操作此项目');
    }

    if (resolved.type === 'instant') {
      const instantProject = await this.instantProjectService.updateProject(
        memberId,
        projectId,
        dto,
      );
      await this.cacheService.invalidateProjectList(memberId);
      await this.cacheService.invalidateProjectData(projectId);
      return this.mapInstantProjectToProject(instantProject);
    }

    Object.assign(resolved.project, dto);
    resolved.project.updated_at = new Date();
    const result = await this.projectRepo.save(resolved.project);

    // 失效相关缓存
    await this.cacheService.invalidateProjectList(memberId);
    await this.cacheService.invalidateProjectData(projectId);

    return result;
  }

  async deleteProject(memberId: number, projectId: string): Promise<void> {
    const resolved = await this.resolveProject(projectId);
    if (resolved.project.member_id !== memberId) {
      throw new ForbiddenException('无权操作此项目');
    }

    if (resolved.type === 'instant') {
      await this.instantProjectService.deleteProject(memberId, projectId);
    } else {
      // 软删除主表（@DeleteDateColumn 自动写 deleted_at）
      await this.projectRepo.softRemove(resolved.project);
    }

    // 失效所有相关缓存
    await this.cacheService.invalidateProjectList(memberId);
    await this.cacheService.invalidateProjectData(projectId);
    await this.cacheService.invalidateSnapshotList(projectId);
  }

  async restoreProject(
    memberId: number,
    projectId: string,
  ): Promise<CreatorProjectEntity> {
    const resolved = await this.resolveProject(projectId);
    if (resolved.project.member_id !== memberId) {
      throw new ForbiddenException('无权操作此项目');
    }

    if (resolved.type === 'instant') {
      const instantProject = await this.instantProjectService.restoreProject(
        memberId,
        projectId,
      );
      await this.cacheService.invalidateProjectList(memberId);
      await this.cacheService.invalidateProjectData(projectId);
      return this.mapInstantProjectToProject(instantProject);
    }

    // 软删除恢复（清空 deleted_at）
    const result = await this.projectRepo.recover(resolved.project);
    await this.cacheService.invalidateProjectList(memberId);
    await this.cacheService.invalidateProjectData(projectId);
    return result;
  }

  /**
   * 永久删除（硬删除）项目及其全部关联数据，不可恢复
   */
  async purgeProject(memberId: number, projectId: string): Promise<void> {
    const resolved = await this.resolveProject(projectId);
    if (resolved.project.member_id !== memberId) {
      throw new ForbiddenException('无权操作此项目');
    }

    if (resolved.type === 'instant') {
      await this.instantProjectService.purgeProject(memberId, projectId);
    } else {
      await this.purgeDramaProject(projectId);
    }

    // 失效所有相关缓存
    await this.cacheService.invalidateProjectList(memberId);
    await this.cacheService.invalidateProjectData(projectId);
    await this.cacheService.invalidateSnapshotList(projectId);
  }

  /**
   * 删除会员场景（2026-11-26）：硬删除该会员名下**全部**项目及关联数据（含回收站）。
   *
   * 供 AuthModule.deleteMember 调用（ProjectSyncModule 已 export Facade，无循环依赖）。
   * 逐项目复用既有 purge 事务（drama 级联 8 表 / instant 级联 7 表），不重建清理逻辑。
   * 不含账号维度数据（llm_tasks 无项目行 / 会员环境配置 / 偏好 / 账号行本身），
   * 由调用方清理。失败即抛：已删除的项目保持已删，调用方可据此向超管报告进度。
   */
  async purgeAllMemberProjects(
    memberId: number,
  ): Promise<{ drama: number; instant: number }> {
    // 含回收站（软删行也一并物理清除，不留孤儿）
    const dramaProjects = await this.projectRepo.find({
      where: { member_id: memberId },
      withDeleted: true,
      select: ['id'],
    });
    const instantProjects = await this.instantProjectRepo.find({
      where: { member_id: memberId },
      withDeleted: true,
      select: ['id'],
    });

    for (const project of dramaProjects) {
      await this.purgeDramaProject(project.id);
      await this.cacheService.invalidateProjectList(memberId);
      await this.cacheService.invalidateProjectData(project.id);
      await this.cacheService.invalidateSnapshotList(project.id);
    }
    for (const project of instantProjects) {
      await this.instantProjectService.purgeProject(memberId, project.id);
    }

    return { drama: dramaProjects.length, instant: instantProjects.length };
  }

  /**
   * 硬删除 drama 项目及其全部级联表（单事务）
   * 使用 createQueryBuilder().delete() 执行真实 DELETE，绕过 @DeleteDateColumn 软删除过滤
   */
  private async purgeDramaProject(projectId: string): Promise<void> {
    await this.projectRepo.manager.transaction(async (manager) => {
      const cascadeTables = [
        'creator_drama_project_snapshots',
        'creator_llm_tasks',
        'creator_drama_scene_data',
        'creator_drama_scenes',
        'creator_drama_episode_data',
        'creator_drama_episodes',
        'creator_drama_project_assets',
        'creator_drama_project_data',
      ];
      for (const table of cascadeTables) {
        await manager
          .createQueryBuilder()
          .delete()
          .from(table)
          .where('project_id = :projectId', { projectId })
          .execute();
      }
      // 最后删除主表（按 id）
      await manager
        .createQueryBuilder()
        .delete()
        .from('creator_drama_projects')
        .where('id = :projectId', { projectId })
        .execute();
    });
  }

  // ========== Project Data (Global) ==========

  async getProjectData(
    memberId: number,
    projectId: string,
    category?: string,
  ): Promise<{
    projectData:
      | (CreatorProjectDataEntity | CreatorInstantProjectDataEntity)
      | null;
    episodes: CreatorEpisodeEntity[] | CreatorInstantSegmentEntity[];
  }> {
    const resolved = await this.resolveProject(projectId);
    if (resolved.project.member_id !== memberId) {
      throw new ForbiddenException('无权操作此项目');
    }

    // instant 项目走独立 Service
    if (resolved.type === 'instant') {
      return this.instantProjectService.getProjectData(memberId, projectId);
    }

    const where: any = { project_id: projectId, member_id: memberId };
    if (category) where.category = category;

    // instant 的片段数据存储为 episode_id 为 null 的记录，避免与 drama 的 scenes 混淆
    const episodesWhere: any = { project_id: projectId, member_id: memberId };
    if (category === 'instant') {
      episodesWhere.episode_id = IsNull();
    }

    const [projectData, episodes] = await Promise.all([
      this.projectDataRepo.findOne({ where }),
      this.episodeRepo.find({
        where: episodesWhere,
        order: { episode_number: 'ASC' },
      }),
    ]);

    // 兼容模式：如果前端期望旧格式（data 中包含 episodes），自动合并
    // 注意：drama 分类已迁移到多集模式，不再从 project_data 合并 episodes，避免多集数据污染
    if (
      projectData &&
      projectData.category !== 'drama' &&
      projectData.category !== 'novel'
    ) {
      const mergedData = { ...projectData.data };
      projectData.data = mergedData;
    }

    const result = { projectData, episodes };

    // 写入缓存
    if (projectData) {
      await this.cacheService.setProjectData(projectId, category, result);
    }

    return result;
  }

  async saveProjectData(
    memberId: number,
    projectId: string,
    dto: SaveProjectDataDto,
  ): Promise<CreatorProjectDataEntity | CreatorInstantProjectDataEntity> {
    const resolved = await this.resolveProject(projectId);
    if (resolved.project.member_id !== memberId) {
      throw new ForbiddenException('无权操作此项目');
    }

    // instant 项目走独立 Service
    if (resolved.type === 'instant') {
      const result = await this.instantProjectService.saveProjectData(
        memberId,
        projectId,
        dto,
      );
      await this.cacheService.invalidateProjectData(projectId);
      return result;
    }

    await this.verifyProjectOwnership(memberId, projectId);

    const record = await this.projectDataRepo.findOne({
      where: {
        project_id: projectId,
        member_id: memberId,
        category: dto.category,
      },
    });

    // 兼容模式：自动拆分 episodes/segments/instantSegments 到独立表
    const { globalData, episodesToSync } =
      this.syncHelper.extractEpisodesFromData(dto.data, dto.category);
    const dataSize = this.calcDataSize(globalData);

    let result: CreatorProjectDataEntity;

    if (record) {
      // 乐观锁更新全局数据
      const currentVersion = record.version;
      const updateResult = await this.projectDataRepo.update(
        { id: record.id, version: currentVersion },
        {
          data: globalData,
          version: currentVersion + 1,
          edit_count: record.edit_count + 1,
          last_editor_id: memberId,
          data_size: dataSize,
          updated_at: new Date(),
        },
      );

      if (updateResult.affected === 0) {
        throw new ConflictException('数据已被其他会话修改，请刷新后重试');
      }

      result = {
        ...record,
        data: globalData,
        version: currentVersion + 1,
        edit_count: record.edit_count + 1,
        last_editor_id: memberId,
        data_size: dataSize,
        updated_at: new Date(),
      } as CreatorProjectDataEntity;
    } else {
      // 新建记录
      const newRecord = this.projectDataRepo.create({
        project_id: projectId,
        member_id: memberId,
        category: dto.category,
        data: globalData,
        version: 1,
        edit_count: 1,
        last_editor_id: memberId,
        data_size: dataSize,
      });
      result = await this.projectDataRepo.save(newRecord);
    }

    // 同步分集数据（事务）
    // 注意：drama 分类已迁移到多集模式，不再通过 saveProjectData 同步片段数据
    // 片段数据通过 saveDramaEpisodeData -> syncScenesFromEpisodeData 同步
    if (
      episodesToSync.length > 0 &&
      dto.category !== 'drama' &&
      dto.category !== 'novel'
    ) {
      await this.syncHelper.syncEpisodesFromData(
        memberId,
        projectId,
        dto.category,
        episodesToSync,
      );
    }

    // 失效项目数据缓存
    await this.cacheService.invalidateProjectData(projectId);

    return result;
  }

  async deleteProjectData(
    memberId: number,
    projectId: string,
    category?: string,
  ): Promise<void> {
    const resolved = await this.resolveProject(projectId);
    if (resolved.project.member_id !== memberId) {
      throw new ForbiddenException('无权操作此项目');
    }

    if (resolved.type === 'instant') {
      await this.instantProjectService.deleteProjectData(memberId, projectId);
      return;
    }

    const where: any = { project_id: projectId, member_id: memberId };
    if (category) where.category = category;
    await this.projectDataRepo.delete(where);
  }

  // ========== Private Helpers ==========

  /**
   * 将 instant 项目实体映射为统一的项目实体返回
   */
  private mapInstantProjectToProject(
    instantProject: CreatorInstantProjectEntity,
  ): CreatorProjectEntity {
    const project = new CreatorProjectEntity();
    project.id = instantProject.id;
    project.member_id = instantProject.member_id;
    project.name = instantProject.name;
    project.category = instantProject.category;
    project.type = instantProject.type;
    project.aspect_ratio = instantProject.aspect_ratio;
    project.deleted_at = instantProject.deleted_at;
    project.episode_count = instantProject.episode_count;
    project.total_duration = instantProject.total_duration;
    project.cover_url = instantProject.cover_url;
    project.description = instantProject.description;
    project.created_at = instantProject.created_at;
    project.updated_at = instantProject.updated_at;
    return project;
  }
}
