import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, EntityManager, IsNull, Not, In } from 'typeorm';
import { randomUUID, createHash } from 'crypto';
import { CreatorInstantProjectEntity } from '../entities/creator-instant-project.entity';
import { CreatorInstantProjectDataEntity } from '../entities/creator-instant-project-data.entity';
import { CreatorInstantSegmentEntity } from '../entities/creator-instant-segment.entity';
import { CreatorInstantSegmentDataEntity } from '../entities/creator-instant-segment-data.entity';
import { CreatorInstantSceneEntity } from '../entities/creator-instant-scene.entity';
import { CreatorInstantSceneDataEntity } from '../entities/creator-instant-scene-data.entity';
import { CreatorInstantAssetEntity } from '../entities/creator-instant-asset.entity';
import {
  CreateProjectDto,
  UpdateProjectDto,
  SaveProjectDataDto,
} from '../dto/project-sync.dto';
import { InstantSyncHelperService } from './instant-sync-helper.service';
import { ModelConfigService } from '@/shared/providers/model-config.service';

/**
 * 即时创作短剧项目服务
 * 处理 instant 项目的 CRUD、全局数据管理、segments/scenes 同步以及资产管理
 *
 * 资产表设计（4 分类）：
 * - asset_type='character_avatar'   asset_key=charId     角色头像（承载角色元数据）
 * - asset_type='character_portrait' asset_key=imageUuid  角色形象图
 * - asset_type='character_fullbody' asset_key=imageUuid  角色多视图/全身照
 * - asset_type='scene'              asset_key=sceneId    场景图
 */

/** 图片对象 */
interface CharacterImage {
  id?: string;
  imageUrl?: string;
  name?: string;
  isPortrait?: boolean;
  referenceAvatarId?: string;
  [key: string]: any;
}

@Injectable()
export class InstantProjectService {
  // 缓存合规数据 key，避免每次保存都重新读取 model.json
  private complianceDataKeys: string[] | undefined;

  constructor(
    @InjectRepository(CreatorInstantProjectEntity)
    private instantProjectRepo: Repository<CreatorInstantProjectEntity>,
    @InjectRepository(CreatorInstantProjectDataEntity)
    private instantProjectDataRepo: Repository<CreatorInstantProjectDataEntity>,
    @InjectRepository(CreatorInstantSegmentEntity)
    private instantSegmentRepo: Repository<CreatorInstantSegmentEntity>,
    @InjectRepository(CreatorInstantSegmentDataEntity)
    private instantSegmentDataRepo: Repository<CreatorInstantSegmentDataEntity>,
    @InjectRepository(CreatorInstantSceneEntity)
    private instantSceneRepo: Repository<CreatorInstantSceneEntity>,
    @InjectRepository(CreatorInstantSceneDataEntity)
    private instantSceneDataRepo: Repository<CreatorInstantSceneDataEntity>,
    @InjectRepository(CreatorInstantAssetEntity)
    private instantAssetRepo: Repository<CreatorInstantAssetEntity>,
    private syncHelper: InstantSyncHelperService,
    private modelConfigService: ModelConfigService,
  ) {}

  private calcDataSize(data: Record<string, any>): number {
    try {
      return Buffer.byteLength(JSON.stringify(data), 'utf8');
    } catch {
      return 0;
    }
  }

  /**
   * 从 model.json 配置中收集所有厂商的合规数据 key（如 seedance）。
   * 合规数据由 image_asset.data[requires_compliance_key] 管理，保存角色/场景时不应覆盖。
   */

  private getComplianceDataKeys(): string[] {
    if (this.complianceDataKeys) {
      return this.complianceDataKeys;
    }
    const keys = new Set<string>();
    for (const config of this.modelConfigService.getAllModelConfigs()) {
      for (const variant of config.variants || []) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        const key = variant.supports?.requires_compliance_key;
        if (typeof key === 'string' && key) {
          keys.add(key);
        }
      }
    }
    this.complianceDataKeys = Array.from(keys);
    return this.complianceDataKeys;
  }

  /**
   * 合并新数据时保留已有的合规数据 key，避免保存角色/场景时把合规审查结果冲掉。
   */

  private mergeDataPreservingCompliance(
    existingData: Record<string, any> | undefined,
    newData: Record<string, any>,
  ): Record<string, any> {
    const complianceKeys = this.getComplianceDataKeys();
    const preserved: Record<string, any> = {};
    for (const key of complianceKeys) {
      if (existingData?.[key] !== undefined && newData[key] === undefined) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        preserved[key] = existingData[key];
      }
    }
    return { ...newData, ...preserved };
  }

  /**
   * 剥离 data 中的合规审查字段（如 seedance），返回纯净的角色/图片元数据。
   * 合规审查数据由 patchImageAssetData 单独写入 image_asset.data，
   * 不应混入角色/图片对象，避免加载→保存来回写时污染或残留。
   */
  private stripComplianceData(data: Record<string, any>): Record<string, any> {
    const complianceKeys = this.getComplianceDataKeys();
    const result: Record<string, any> = { ...data };
    for (const key of complianceKeys) {
      delete result[key];
    }
    return result;
  }

  async verifyProjectOwnership(
    memberId: number,
    projectId: string,
  ): Promise<CreatorInstantProjectEntity> {
    const project = await this.instantProjectRepo.findOne({
      where: { id: projectId },
      withDeleted: true,
    });
    if (!project) throw new NotFoundException('项目不存在');
    if (project.member_id !== memberId)
      throw new ForbiddenException('无权操作此项目');
    return project;
  }

  // ========== Projects CRUD ==========

  async getProjects(
    memberId: number,
    status: 'active' | 'trashed' = 'active',
  ): Promise<{ list: CreatorInstantProjectEntity[]; total: number }> {
    const qb = this.instantProjectRepo
      .createQueryBuilder('p')
      .where('p.member_id = :memberId', { memberId })
      .orderBy('p.updated_at', 'DESC');
    // 回收站：查已软删除项目；active 走默认软删除过滤
    if (status === 'trashed') {
      qb.withDeleted().andWhere('p.deleted_at IS NOT NULL');
    }
    const [list, total] = await qb.getManyAndCount();
    return { list, total };
  }

  async createProject(
    memberId: number,
    dto: CreateProjectDto,
  ): Promise<CreatorInstantProjectEntity> {
    return this.instantProjectRepo.manager.transaction(async (manager) => {
      const project = manager.create(CreatorInstantProjectEntity, {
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

      const projectData = manager.create(CreatorInstantProjectDataEntity, {
        project_id: dto.id,
        member_id: memberId,
        data: {},
        version: 1,
        edit_count: 0,
        data_size: 0,
      });
      await manager.save(projectData);

      return result;
    });
  }

  async updateProject(
    memberId: number,
    projectId: string,
    dto: UpdateProjectDto,
  ): Promise<CreatorInstantProjectEntity> {
    const project = await this.verifyProjectOwnership(memberId, projectId);
    Object.assign(project, dto);
    project.updated_at = new Date();
    return this.instantProjectRepo.save(project);
  }

  async deleteProject(memberId: number, projectId: string): Promise<void> {
    const project = await this.verifyProjectOwnership(memberId, projectId);
    // 软删除主表（@DeleteDateColumn 自动写 deleted_at）
    await this.instantProjectRepo.softRemove(project);

    // 同步软删除项目资产，保持与主表一致的可见性
    await this.instantAssetRepo.update(
      { project_id: projectId, member_id: memberId },
      { deleted_at: new Date() },
    );
  }

  async restoreProject(
    memberId: number,
    projectId: string,
  ): Promise<CreatorInstantProjectEntity> {
    const project = await this.verifyProjectOwnership(memberId, projectId);
    // 恢复主表（清空 deleted_at）
    const restored = await this.instantProjectRepo.recover(project);

    // 对称恢复项目资产（删除时一并软删了资产）
    await this.instantAssetRepo.update(
      { project_id: projectId, member_id: memberId },
      { deleted_at: null as unknown as Date },
    );
    return restored;
  }

  /**
   * 永久删除（硬删除）instant 项目及其全部关联数据
   * 单事务内按 project_id 清理所有级联表（含已软删除的资产/任务行）
   */
  async purgeProject(memberId: number, projectId: string): Promise<void> {
    const project = await this.instantProjectRepo.findOne({
      where: { id: projectId },
      withDeleted: true,
    });
    if (!project) throw new NotFoundException('项目不存在');
    if (project.member_id !== memberId)
      throw new ForbiddenException('无权操作此项目');

    await this.instantProjectRepo.manager.transaction(async (manager) => {
      // 使用 createQueryBuilder().delete() 执行真实 DELETE，
      // 绕过 @DeleteDateColumn 软删除过滤（repo.delete 会漏删已软删行）。
      // where 参数化由 query builder 自动适配 PostgreSQL/SQLite 占位符。
      const cascadeTables = [
        'creator_llm_tasks',
        'creator_instant_scene_data',
        'creator_instant_scenes',
        'creator_instant_segment_data',
        'creator_instant_segments',
        'creator_instant_assets',
        'creator_instant_project_data',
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
        .from('creator_instant_projects')
        .where('id = :projectId', { projectId })
        .execute();
    });
  }

  // ========== Project Data ==========

  async getProjectData(
    memberId: number,
    projectId: string,
  ): Promise<{
    projectData: CreatorInstantProjectDataEntity | null;
    episodes: CreatorInstantSegmentEntity[];
  }> {
    await this.verifyProjectOwnership(memberId, projectId);

    const [projectData, segments] = await Promise.all([
      this.instantProjectDataRepo.findOne({
        where: { project_id: projectId, member_id: memberId },
      }),
      this.instantSegmentRepo.find({
        where: { project_id: projectId, member_id: memberId },
        order: { segment_number: 'ASC' },
      }),
    ]);

    if (projectData) {
      const mergedData = { ...projectData.data };
      if (segments.length > 0) {
        mergedData.instantSegments = await this.buildInstantSegments(
          projectId,
          segments,
        );
      }
      projectData.data = mergedData;
    }

    return { projectData, episodes: segments };
  }

  /**
   * 从 segment_data（connections）、scenes（骨架）、scene_data（完整 canvasItem）
   * 三表组装出 instantSegments[]。
   * 场景数据唯一权威为 creator_instant_scene_data；
   * 片段连线唯一权威为 creator_instant_segment_data.data.connections。
   */
  private async buildInstantSegments(
    projectId: string,
    segments: CreatorInstantSegmentEntity[],
  ): Promise<any[]> {
    if (segments.length === 0) return [];

    const segmentIds = segments.map((s) => s.id);

    // 1. scenes 表：segment_id 关联 + scene_number 排序（场景骨架/索引）
    const sceneRows = await this.instantSceneRepo.find({
      where: { segment_id: In(segmentIds) },
      order: { scene_number: 'ASC' },
    });

    // 2. scene_data：每个场景的完整 canvasItem（唯一权威，已剥离首尾帧 URL）
    const sceneIds = sceneRows.map((s) => s.id);
    const sceneDataRows = sceneIds.length
      ? await this.instantSceneDataRepo.find({
          where: { scene_id: In(sceneIds) },
        })
      : [];
    const sceneDataMap = new Map(
      sceneDataRows.map((d) => [d.scene_id, d.data || {}]),
    );

    // 2.5 首尾帧 assets：asset_type=frame_image，reference_type 区分首尾；
    //     reference_id = canvasItem.id（= scene_data.data.id，非 scene 表主键）
    const canvasItemIds = sceneDataRows
      .map((d) => (d.data as any)?.id)
      .filter((id: any): id is string => typeof id === 'string');
    const frameRows = canvasItemIds.length
      ? await this.instantAssetRepo.find({
          where: {
            project_id: projectId,
            asset_type: In(['frame_image']),
            reference_id: In(canvasItemIds),
            deleted_at: IsNull(),
          },
        })
      : [];
    const frameUrlByRef = new Map<string, { first?: string; last?: string }>();
    for (const f of frameRows) {
      const ref = f.reference_id;
      if (!ref || !f.image_url) continue;
      const entry = frameUrlByRef.get(ref) || {};
      if (f.reference_type === 'first_frame') entry.first = f.image_url;
      else if (f.reference_type === 'last_frame') entry.last = f.image_url;
      frameUrlByRef.set(ref, entry);
    }

    // 3. segment_data：片段级 connections（不再含 episodes）
    const segmentDataRows = await this.instantSegmentDataRepo.find({
      where: { segment_id: In(segmentIds) },
    });
    const segmentDataMap = new Map(
      segmentDataRows.map((d) => [d.segment_id, d.data || {}]),
    );

    // 4. 按 segment_id 分组场景（保持 scene_number 升序）
    const scenesBySegment = new Map<string, CreatorInstantSceneEntity[]>();
    for (const sc of sceneRows) {
      // 查询条件为 segment_id IN (有效片段 ID)，此处 segment_id 必非空
      const segId = sc.segment_id as string;
      const list = scenesBySegment.get(segId) || [];
      list.push(sc);
      scenesBySegment.set(segId, list);
    }

    return segments.map((seg) => {
      const segData = segmentDataMap.get(seg.id) || {};
      const segScenes = scenesBySegment.get(seg.id) || [];
      const canvasItems = segScenes.map((sc) => {
        const item = sceneDataMap.get(sc.id) || {};
        // reference_id = canvasItem.id = scene_data.data.id（非 scene 表主键 sc.id）
        const frames = frameUrlByRef.get(item.id || sc.id);
        return {
          ...item,
          id: item.id || sc.id,
          // 首尾帧 URL 由 assets 表回填（scene_data 只存 assetId 引用）
          firstFrameImageUrl: item.firstFrameImageUrl ?? frames?.first,
          lastFrameImageUrl: item.lastFrameImageUrl ?? frames?.last,
        };
      });
      return {
        id: seg.id,
        name: segData.name || seg.name,
        index: seg.segment_number,
        connections: Array.isArray(segData.connections)
          ? segData.connections
          : [],
        canvasItems,
      };
    });
  }

  async saveProjectData(
    memberId: number,
    projectId: string,
    dto: SaveProjectDataDto,
  ): Promise<CreatorInstantProjectDataEntity> {
    await this.verifyProjectOwnership(memberId, projectId);

    const record = await this.instantProjectDataRepo.findOne({
      where: { project_id: projectId, member_id: memberId },
    });

    const { globalData, instantSegments } =
      this.syncHelper.extractInstantSegmentsFromData(dto.data);
    const dataSize = this.calcDataSize(globalData);

    let result: CreatorInstantProjectDataEntity;

    if (record) {
      const currentVersion = record.version;
      const updateResult = await this.instantProjectDataRepo.update(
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
      } as CreatorInstantProjectDataEntity;
    } else {
      const newRecord = this.instantProjectDataRepo.create({
        project_id: projectId,
        member_id: memberId,
        data: globalData,
        version: 1,
        edit_count: 1,
        last_editor_id: memberId,
        data_size: dataSize,
      });
      result = await this.instantProjectDataRepo.save(newRecord);
    }

    if (instantSegments.length > 0) {
      await this.syncHelper.syncInstantSegments(
        memberId,
        projectId,
        instantSegments,
      );
      // 首尾帧图片作为 assets 行落库（asset_type=first_frame/last_frame）
      await this.syncFrameAssets(memberId, projectId, instantSegments);
    }

    return result;
  }

  /**
   * 同步首尾帧到 creator_instant_assets（asset_type=first_frame/last_frame）。
   * 首尾帧 URL 由 assets 表承载，scene_data 只存 assetId 引用；
   * 合规结果（seedance）由 patchImageAssetData 写入 data。
   */
  private async syncFrameAssets(
    memberId: number,
    projectId: string,
    instantSegments: any[],
  ): Promise<void> {
    type FrameIn = {
      assetKey: string;
      frameRole: 'first_frame' | 'last_frame';
      imageUrl: string;
      referenceId: string;
      // 发给大模型的完整生成参数（prompt/type/modelId/steps/cfgScale/seed 等）
      metadata: Record<string, any>;
    };
    const incoming: FrameIn[] = [];
    for (const seg of instantSegments) {
      for (const item of seg.canvasItems || []) {
        const itemId = item?.id;
        if (!itemId) continue;
        if (item.firstFrameImageAssetId && item.firstFrameImageUrl) {
          incoming.push({
            assetKey: item.firstFrameImageAssetId,
            frameRole: 'first_frame',
            imageUrl: item.firstFrameImageUrl,
            referenceId: itemId,
            metadata: item.firstFrameGenMeta || {},
          });
        }
        if (item.lastFrameImageAssetId && item.lastFrameImageUrl) {
          incoming.push({
            assetKey: item.lastFrameImageAssetId,
            frameRole: 'last_frame',
            imageUrl: item.lastFrameImageUrl,
            referenceId: itemId,
            metadata: item.lastFrameGenMeta || {},
          });
        }
      }
    }

    for (const f of incoming) {
      await this.upsertFrameAsset(memberId, projectId, f);
    }

    // 软删除本次未出现的首尾帧行（重新生成/清空/删场景）
    const deleteWhere: any = {
      project_id: projectId,
      member_id: memberId,
      asset_type: In(['frame_image']),
      deleted_at: IsNull(),
    };
    if (incoming.length > 0) {
      deleteWhere.asset_key = Not(In(incoming.map((f) => f.assetKey)));
    }
    await this.instantAssetRepo.update(deleteWhere, { deleted_at: new Date() });
  }

  /** upsert 单个首尾帧行（asset_type=frame_image，reference_type 区分首尾；含已软删除的行用于复活） */
  private async upsertFrameAsset(
    memberId: number,
    projectId: string,
    f: {
      assetKey: string;
      frameRole: 'first_frame' | 'last_frame';
      imageUrl: string;
      referenceId: string;
      metadata: Record<string, any>;
    },
  ): Promise<void> {
    const existing = await this.instantAssetRepo.findOne({
      where: {
        project_id: projectId,
        member_id: memberId,
        asset_type: 'frame_image',
        asset_key: f.assetKey,
      },
      withDeleted: true,
    });

    // data = 固定标识（status/source）+ 完整生成参数 metadata + 合规 seedance（由 patchImageAssetData 写入）
    const cleanMetadata = this.stripComplianceData(f.metadata || {});
    const dataPayload = {
      status: 'active',
      source: 'ai',
      metadata: cleanMetadata,
    };
    if (existing) {
      const mergedData = this.mergeDataPreservingCompliance(
        existing.data,
        dataPayload,
      );
      await this.instantAssetRepo.update(
        { id: existing.id, version: existing.version },
        {
          image_url: f.imageUrl,
          reference_id: f.referenceId,
          reference_type: f.frameRole,
          data: mergedData,
          version: existing.version + 1,
          edit_count: existing.edit_count + 1,
          last_editor_id: memberId,
          data_size: this.calcDataSize(mergedData),
          updated_at: new Date(),
          deleted_at: null as any,
        },
      );
    } else {
      const mergedData = this.mergeDataPreservingCompliance(
        undefined,
        dataPayload,
      );
      await this.instantAssetRepo.save(
        this.instantAssetRepo.create({
          project_id: projectId,
          member_id: memberId,
          asset_type: 'frame_image',
          asset_key: f.assetKey,
          image_url: f.imageUrl,
          reference_id: f.referenceId,
          reference_type: f.frameRole,
          data: mergedData,
          version: 1,
          edit_count: 1,
          last_editor_id: memberId,
          data_size: this.calcDataSize(mergedData),
        }),
      );
    }
  }

  async deleteProjectData(memberId: number, projectId: string): Promise<void> {
    await this.verifyProjectOwnership(memberId, projectId);
    await this.instantProjectDataRepo.delete({
      project_id: projectId,
      member_id: memberId,
    });
  }

  // ========== Assets（4 分类） ==========

  /**
   * 获取项目资产
   * 为了兼容旧 API，返回一个「虚拟」资产实体，其 data 中合并了所有角色和场景。
   */
  async getProjectAssets(
    memberId: number,
    projectId: string,
    category?: string,
    assetKey?: string,
  ): Promise<CreatorInstantAssetEntity | null> {
    await this.verifyProjectOwnership(memberId, projectId);

    // 兼容旧接口按类型查询单条
    if (category) {
      const assetType = this.mapLegacyCategoryToAssetType(category, assetKey);
      if (assetType) {
        const where: any = {
          project_id: projectId,
          member_id: memberId,
          asset_type: assetType,
          deleted_at: IsNull(),
        };
        if (assetKey !== undefined) where.asset_key = assetKey;
        return this.instantAssetRepo.findOne({ where });
      }
    }

    // 查询所有 4 种资产类型
    const rows = await this.instantAssetRepo.find({
      where: {
        project_id: projectId,
        member_id: memberId,
        deleted_at: IsNull(),
      },
      order: { created_at: 'ASC' },
    });

    const avatars = rows.filter((r) => r.asset_type === 'character_avatar');
    const portraits = rows.filter((r) => r.asset_type === 'character_portrait');
    const fullbodies = rows.filter(
      (r) => r.asset_type === 'character_fullbody',
    );
    const scenes = rows.filter((r) => r.asset_type === 'scene');

    const instantCharacters = avatars.map((avatar) =>
      this.buildInstantCharacter(avatar, portraits, fullbodies),
    );
    const instantScenes = scenes.map((s) => this.buildInstantScene(s));

    return {
      id: randomUUID(),
      project_id: projectId,
      member_id: memberId,
      asset_type: 'instant',
      asset_key: '',
      data: { instantCharacters, instantScenes },
      version: 1,
      edit_count: 0,
      data_size: this.calcDataSize({ instantCharacters, instantScenes }),
      created_at: new Date(),
      updated_at: new Date(),
    } as unknown as CreatorInstantAssetEntity;
  }

  /**
   * 批量统计多个即时创作项目的角色/场景数量（用于项目列表卡片统计）
   * 返回 Map: projectId → { characterCount, sceneCount }
   */
  async getAssetCounts(
    memberId: number,
    projectIds: string[],
  ): Promise<Map<string, { characterCount: number; sceneCount: number }>> {
    const result = new Map<
      string,
      { characterCount: number; sceneCount: number }
    >();
    if (projectIds.length === 0) return result;

    const rows = await this.instantAssetRepo
      .createQueryBuilder('a')
      .select('a.project_id', 'projectId')
      .addSelect('a.asset_type', 'assetType')
      .addSelect('COUNT(*)', 'count')
      .where('a.project_id IN (:...projectIds)', { projectIds })
      .andWhere('a.member_id = :memberId', { memberId })
      .andWhere('a.asset_type IN (:...types)', {
        types: ['character_avatar', 'scene'],
      })
      .andWhere('a.deleted_at IS NULL')
      .groupBy('a.project_id')
      .addGroupBy('a.asset_type')
      .getRawMany<{ projectId: string; assetType: string; count: string }>();

    for (const row of rows) {
      const entry = result.get(row.projectId) || {
        characterCount: 0,
        sceneCount: 0,
      };
      if (row.assetType === 'character_avatar') {
        entry.characterCount = Number(row.count);
      } else if (row.assetType === 'scene') {
        entry.sceneCount = Number(row.count);
      }
      result.set(row.projectId, entry);
    }
    return result;
  }

  /**
   * 保存项目资产
   * 接收旧 API 形状 { category: 'instant', data: { instantCharacters, instantScenes } }，
   * 并拆分为 4 种资产行存储。
   */
  async saveProjectAssets(
    memberId: number,
    projectId: string,
    dto: {
      category: string;
      data: Record<string, any>;
      asset_key?: string;
    },
  ): Promise<CreatorInstantAssetEntity> {
    await this.verifyProjectOwnership(memberId, projectId);

    return this.instantAssetRepo.manager.transaction(async (manager) => {
      const data = dto.data || {};
      const characters = data.instantCharacters || data.characters || [];
      const scenes = data.instantScenes || data.scenes || [];

      const incomingCharIds = new Set<string>();
      for (const char of characters) {
        if (!char?.id) continue;
        incomingCharIds.add(char.id);
        await this.saveCharacterAssets(memberId, projectId, char, manager);
      }

      const incomingSceneIds = new Set<string>();
      for (const scene of scenes) {
        if (!scene?.id) continue;
        incomingSceneIds.add(scene.id);
        await this.saveSceneAsset(memberId, projectId, scene, manager);
      }

      // 软删除已移除的角色及其 portrait/fullbody
      if (incomingCharIds.size > 0) {
        const repo = manager.getRepository(CreatorInstantAssetEntity);
        const removedAvatars = await repo.find({
          where: {
            project_id: projectId,
            member_id: memberId,
            asset_type: 'character_avatar',
            asset_key: Not(In(Array.from(incomingCharIds))),
            deleted_at: IsNull(),
          },
        });
        for (const avatar of removedAvatars) {
          await this.softDeleteAssetAndChildren(
            memberId,
            projectId,
            avatar,
            manager,
          );
        }
      }

      // 软删除已移除的场景
      if (incomingSceneIds.size > 0) {
        await manager.update(
          CreatorInstantAssetEntity,
          {
            project_id: projectId,
            member_id: memberId,
            asset_type: 'scene',
            asset_key: Not(In(Array.from(incomingSceneIds))),
            deleted_at: IsNull(),
          },
          { deleted_at: new Date() },
        );
      }

      return this.getMergedAssets(memberId, projectId, manager);
    });
  }

  /**
   * 删除项目资产
   * - asset_type='character_avatar' / asset_key=charId：软删除角色及其 portrait/fullbody
   * - asset_type='scene' / asset_key=sceneId：软删除场景
   */
  async deleteProjectAssets(
    memberId: number,
    projectId: string,
    category?: string,
    assetKey?: string,
  ): Promise<void> {
    await this.verifyProjectOwnership(memberId, projectId);

    const assetType = category
      ? this.mapLegacyCategoryToAssetType(category, assetKey)
      : undefined;

    if (assetType === 'character_avatar' && assetKey) {
      const avatar = await this.instantAssetRepo.findOne({
        where: {
          project_id: projectId,
          member_id: memberId,
          asset_type: 'character_avatar',
          asset_key: assetKey,
          deleted_at: IsNull(),
        },
      });
      if (avatar) {
        await this.softDeleteAssetAndChildren(memberId, projectId, avatar);
      }
      return;
    }

    if (assetType === 'scene' && assetKey) {
      await this.instantAssetRepo.update(
        {
          project_id: projectId,
          member_id: memberId,
          asset_type: 'scene',
          asset_key: assetKey,
          deleted_at: IsNull(),
        },
        { deleted_at: new Date() },
      );
      return;
    }

    // 兜底：按条件物理删除
    const where: any = { project_id: projectId, member_id: memberId };
    if (assetType) where.asset_type = assetType;
    if (assetKey !== undefined) where.asset_key = assetKey;
    await this.instantAssetRepo.delete(where);
  }

  // ========== Asset Internal Helpers ==========

  /** 把旧 category 参数映射为新的 asset_type（兼容旧接口） */
  private mapLegacyCategoryToAssetType(
    category: string,
    assetKey?: string,
  ): string | null {
    if (category === 'instant') return null;
    if (category === 'character') return 'character_avatar';
    if (category === 'scene') return 'scene';
    return category;
  }

  /** 把 character_avatar 行及其 portrait/fullbody 行还原为 InstantCharacter */
  private buildInstantCharacter(
    avatar: CreatorInstantAssetEntity,
    portraits: CreatorInstantAssetEntity[],
    fullbodies: CreatorInstantAssetEntity[],
  ): Record<string, any> {
    const data = avatar.data || {};

    const charPortraits = portraits
      .filter((p) => p.reference_id === avatar.id && !p.deleted_at)
      .map((p) => this.imageRowToCharacterImage(p));
    const charFullbodies = fullbodies
      .filter((p) => p.reference_id === avatar.id && !p.deleted_at)
      .map((p) => this.imageRowToCharacterImage(p));

    // 头像 URL 由 image_url/image_urls 列承载；id/assetId 统一用 asset_key（=charId），
    // 合规检查据此写入 data.seedance。不再从 data.avatarImages 读取（避免冗余）。
    const avatarImages = (avatar.image_urls || [avatar.image_url])
      .filter(Boolean)
      .map((url) => ({
        imageUrl: url,
        id: avatar.asset_key,
        assetId: avatar.asset_key,
        name: '头像',
        isPortrait: true,
      }));

    return {
      // 合规审查数据（seedance 等）不平铺到角色对象，由前端通过 getCachedImageData 读取
      ...this.stripComplianceData(data),
      id: avatar.asset_key,
      assetId: data.assetId || data.asset_id,
      avatar: avatar.image_url,
      avatarImages,
      portraitImages: charPortraits,
      fullBodyImages: charFullbodies,
    };
  }

  /** 把 portrait/fullbody 行还原为 CharacterImage */
  private imageRowToCharacterImage(
    row: CreatorInstantAssetEntity,
  ): CharacterImage {
    const data = row.data || {};
    return {
      // 合规审查数据不平铺到 image 对象，由前端通过 getCachedImageData 读取
      ...this.stripComplianceData(data),
      // id/assetId 用 asset_key（而非 row.id）：saveImageAssetRows 用 asset_key 定位行，
      // 合规检查也用 assetId(=asset_key) 写入 data.seedance，保持一致才能 upsert 替换
      id: row.asset_key,
      assetId: row.asset_key,
      imageUrl: row.image_url,
      referenceAvatarId: row.reference_id,
    };
  }

  /** 把 scene 行还原为 InstantScene */
  private buildInstantScene(
    row: CreatorInstantAssetEntity,
  ): Record<string, any> {
    const data = row.data || {};
    return {
      ...data,
      id: row.asset_key,
      assetId: row.asset_key,
      imageUrl: row.image_url,
      imageUrls: row.image_urls || [row.image_url].filter(Boolean),
    };
  }

  /** 在事务内查询并合并资产为旧 API 形状 */
  private async getMergedAssets(
    memberId: number,
    projectId: string,
    manager: EntityManager,
  ): Promise<CreatorInstantAssetEntity> {
    const repo = manager.getRepository(CreatorInstantAssetEntity);
    const rows = await repo.find({
      where: {
        project_id: projectId,
        member_id: memberId,
        deleted_at: IsNull(),
      },
      order: { created_at: 'ASC' },
    });

    const avatars = rows.filter((r) => r.asset_type === 'character_avatar');
    const portraits = rows.filter((r) => r.asset_type === 'character_portrait');
    const fullbodies = rows.filter(
      (r) => r.asset_type === 'character_fullbody',
    );
    const scenes = rows.filter((r) => r.asset_type === 'scene');

    const instantCharacters = avatars.map((avatar) =>
      this.buildInstantCharacter(avatar, portraits, fullbodies),
    );
    const instantScenes = scenes.map((s) => this.buildInstantScene(s));

    return {
      id: randomUUID(),
      project_id: projectId,
      member_id: memberId,
      asset_type: 'instant',
      asset_key: '',
      data: { instantCharacters, instantScenes },
      version: 1,
      edit_count: 0,
      data_size: this.calcDataSize({ instantCharacters, instantScenes }),
      created_at: new Date(),
      updated_at: new Date(),
    } as unknown as CreatorInstantAssetEntity;
  }

  /** 保存一个角色的所有资产行 */
  private async saveCharacterAssets(
    memberId: number,
    projectId: string,
    char: Record<string, any>,
    manager: EntityManager,
  ): Promise<void> {
    const repo = manager.getRepository(CreatorInstantAssetEntity);
    const charId = char.id;

    const avatarImages = (char.avatarImages || []) as CharacterImage[];
    const avatarUrl = char.avatar || avatarImages[0]?.imageUrl || null;

    const charData = { ...char };
    delete charData.id;
    delete charData.avatar;
    // avatarImages 由 image_url/image_urls 列承载（assetId/id 用 asset_key），
    // 不写入 data，避免与列冗余
    delete charData.avatarImages;
    delete charData.portraitImages;
    delete charData.fullBodyImages;
    // 剥离合规审查字段（合规数据由 patchImageAssetData 单独管理，不应随角色数据回写）
    const cleanCharData = this.stripComplianceData(charData);

    // 调试：确认 avatarImages 中是否携带合规元数据
    try {
      console.log(
        `[saveCharacterAssets] charId=${charId} avatarImagesCount=${avatarImages.length} firstAvatarKeys=${JSON.stringify(avatarImages[0] ? Object.keys(avatarImages[0]) : [])} firstAvatar=${JSON.stringify(avatarImages[0])}`,
      );
      console.log(
        `[saveCharacterAssets] charId=${charId} charDataKeys=${JSON.stringify(Object.keys(charData))} hasAvatarImagesInData=${Array.isArray(charData.avatarImages)}`,
      );
    } catch (e) {
      console.log('[saveCharacterAssets] log error', e);
    }

    // upsert character_avatar 行（含已软删除的行，用于复活避免唯一键冲突）
    let avatar = await repo.findOne({
      where: {
        project_id: projectId,
        member_id: memberId,
        asset_type: 'character_avatar',
        asset_key: charId,
      },
      withDeleted: true,
    });

    if (avatar) {
      // 头像被重新生成/更换（URL 变化）时，直接用初始 data 覆盖，
      // 清除旧的合规审查数据；否则保留已有合规审查结果。
      const avatarChanged = !!avatarUrl && avatarUrl !== avatar.image_url;
      const mergedCharData = avatarChanged
        ? cleanCharData
        : this.mergeDataPreservingCompliance(avatar.data, cleanCharData);
      await repo.update(
        { id: avatar.id, version: avatar.version },
        {
          image_url: avatarUrl,
          image_urls:
            avatarImages.length > 0
              ? avatarImages
                  .map((img) => img.imageUrl)
                  .filter(
                    (url): url is string =>
                      typeof url === 'string' && url.length > 0,
                  )
              : undefined,
          data: mergedCharData,
          version: avatar.version + 1,
          edit_count: avatar.edit_count + 1,
          last_editor_id: memberId,
          data_size: this.calcDataSize(mergedCharData),
          updated_at: new Date(),
          deleted_at: null as any,
        },
      );
      avatar = await repo.findOne({ where: { id: avatar.id } });
    } else {
      const mergedCharData = this.mergeDataPreservingCompliance(
        undefined,
        cleanCharData,
      );
      avatar = await repo.save(
        repo.create({
          project_id: projectId,
          member_id: memberId,
          asset_type: 'character_avatar',
          asset_key: charId,
          image_url: avatarUrl,
          image_urls:
            avatarImages.length > 0
              ? avatarImages
                  .map((img) => img.imageUrl)
                  .filter(
                    (url): url is string =>
                      typeof url === 'string' && url.length > 0,
                  )
              : undefined,
          data: mergedCharData,
          version: 1,
          edit_count: 1,
          last_editor_id: memberId,
          data_size: this.calcDataSize(mergedCharData),
        }),
      );
    }

    if (!avatar) return;

    // 保存形象图
    await this.saveImageAssetRows(
      memberId,
      projectId,
      char.portraitImages || [],
      'character_portrait',
      avatar.id,
      'avatar',
      manager,
    );

    // 保存全身照
    await this.saveImageAssetRows(
      memberId,
      projectId,
      char.fullBodyImages || [],
      'character_fullbody',
      avatar.id,
      'avatar',
      manager,
    );
  }

  /** 保存形象图/全身照行 */
  private async saveImageAssetRows(
    memberId: number,
    projectId: string,
    images: CharacterImage[],
    assetType: 'character_portrait' | 'character_fullbody',
    referenceId: string,
    referenceType: string,
    manager: EntityManager,
  ): Promise<void> {
    const repo = manager.getRepository(CreatorInstantAssetEntity);
    const incomingKeys = new Set<string>();

    for (const img of images) {
      // 保留 imageUrl 为空但有 id 的行（用户清空形象图时只置空 URL，不软删除）
      if (!img?.id && !img?.imageUrl) continue;
      // 优先使用前端已有的行 id；否则用图片 URL 的 MD5 作为稳定键，
      // 避免同一图片在多次保存期间因缺少 id 而重复插入并被软删除。
      const assetKey =
        img.id || (img.imageUrl ? this.hashUrl(img.imageUrl) : undefined);
      if (!assetKey) continue;
      incomingKeys.add(assetKey);

      const imgData = { ...img };
      delete imgData.id;
      delete imgData.imageUrl;
      delete imgData.referenceAvatarId;
      // 剥离合规审查字段（合规数据由 patchImageAssetData 单独管理，不应随图片数据回写）
      const cleanImgData = this.stripComplianceData(imgData);

      // DEBUG-TEMP: 临时日志，抓真实入参（定位 prompt/model 是否被前端发过来）
      try {
        console.log(
          `[DEBUG-portrait-fullbody-save] type=${assetType} assetKey=${assetKey} imgKeys=${JSON.stringify(Object.keys(img))} imgDataKeys=${JSON.stringify(Object.keys(imgData))} hasPrompt=${'prompt' in imgData} hasModel=${'model' in imgData}`,
        );
      } catch (e) {
        console.log('[DEBUG-portrait-fullbody-save] log error', e);
      }

      const existing = await repo.findOne({
        where: {
          project_id: projectId,
          member_id: memberId,
          asset_type: assetType,
          asset_key: assetKey,
        },
        withDeleted: true, // 软删除行也算：用于恢复被误删的行（避免唯一键冲突）
      });

      if (existing) {
        // imageUrl 为空（用户清空形象图/多视图 URL）时，直接用初始 data 覆盖，
        // 清除旧的合规审查数据；有 URL 时保留已有合规审查结果。
        const isCleared = !img.imageUrl;
        const mergedImgData = isCleared
          ? cleanImgData
          : this.mergeDataPreservingCompliance(existing.data, cleanImgData);
        await repo.update(
          { id: existing.id, version: existing.version },
          {
            image_url: img.imageUrl || (null as any),
            reference_id: referenceId,
            reference_type: referenceType,
            data: mergedImgData,
            version: existing.version + 1,
            edit_count: existing.edit_count + 1,
            last_editor_id: memberId,
            data_size: this.calcDataSize(mergedImgData),
            updated_at: new Date(),
            deleted_at: null as any,
          },
        );
      } else if (img.imageUrl) {
        // 只有有实际图片 URL 时才创建新行；清空状态复用已有行更新
        const mergedImgData = this.mergeDataPreservingCompliance(
          undefined,
          cleanImgData,
        );
        await repo.save(
          repo.create({
            project_id: projectId,
            member_id: memberId,
            asset_type: assetType,
            asset_key: assetKey,
            image_url: img.imageUrl,
            reference_id: referenceId,
            reference_type: referenceType,
            data: mergedImgData,
            version: 1,
            edit_count: 1,
            last_editor_id: memberId,
            data_size: this.calcDataSize(mergedImgData),
          }),
        );
      }
    }

    // 软删除该角色下已移除的图片行
    // 注意：即使 incomingKeys 为空（用户清空了所有形象照/全身照），也必须执行软删除，
    // 否则旧行会保留在数据库中，刷新页面时会被重新加载回来。
    const deleteWhere: any = {
      project_id: projectId,
      member_id: memberId,
      asset_type: assetType,
      reference_id: referenceId,
      deleted_at: IsNull(),
    };
    if (incomingKeys.size > 0) {
      deleteWhere.asset_key = Not(In(Array.from(incomingKeys)));
    }
    await repo.update(deleteWhere, { deleted_at: new Date() });
  }

  /** 保存场景行 */
  private async saveSceneAsset(
    memberId: number,
    projectId: string,
    scene: Record<string, any>,
    manager: EntityManager,
  ): Promise<void> {
    const repo = manager.getRepository(CreatorInstantAssetEntity);
    const sceneId = scene.id;

    const imageUrl =
      scene.imageUrl ||
      (Array.isArray(scene.imageUrls) ? scene.imageUrls[0] : null) ||
      null;
    const sceneData = { ...scene };
    delete sceneData.id;
    delete sceneData.imageUrl;
    delete sceneData.imageUrls;

    const existing = await repo.findOne({
      where: {
        project_id: projectId,
        member_id: memberId,
        asset_type: 'scene',
        asset_key: sceneId,
      },
      withDeleted: true,
    });

    if (existing) {
      const mergedSceneData = this.mergeDataPreservingCompliance(
        existing.data,
        sceneData,
      );
      await repo.update(
        { id: existing.id, version: existing.version },
        {
          image_url: imageUrl,
          image_urls:
            Array.isArray(scene.imageUrls) && scene.imageUrls.length > 0
              ? scene.imageUrls
              : undefined,
          data: mergedSceneData,
          version: existing.version + 1,
          edit_count: existing.edit_count + 1,
          last_editor_id: memberId,
          data_size: this.calcDataSize(mergedSceneData),
          updated_at: new Date(),
          deleted_at: null as any,
        },
      );
    } else {
      const mergedSceneData = this.mergeDataPreservingCompliance(
        undefined,
        sceneData,
      );
      await repo.save(
        repo.create({
          project_id: projectId,
          member_id: memberId,
          asset_type: 'scene',
          asset_key: sceneId,
          image_url: imageUrl,
          image_urls:
            Array.isArray(scene.imageUrls) && scene.imageUrls.length > 0
              ? scene.imageUrls
              : undefined,
          data: mergedSceneData,
          version: 1,
          edit_count: 1,
          last_editor_id: memberId,
          data_size: this.calcDataSize(mergedSceneData),
        }),
      );
    }
  }

  /** 为图片 URL 生成稳定的短键（MD5 前 32 位） */
  private hashUrl(url: string): string {
    return createHash('md5').update(url).digest('hex');
  }

  /** 软删除资产及其 portrait/fullbody 子资产 */
  private async softDeleteAssetAndChildren(
    memberId: number,
    projectId: string,
    asset: CreatorInstantAssetEntity,
    manager?: EntityManager,
  ): Promise<void> {
    const repo = manager
      ? manager.getRepository(CreatorInstantAssetEntity)
      : this.instantAssetRepo;

    await repo.update(
      {
        project_id: projectId,
        member_id: memberId,
        asset_type: In(['character_portrait', 'character_fullbody']),
        reference_id: asset.id,
        deleted_at: IsNull(),
      },
      { deleted_at: new Date() },
    );

    await repo.update({ id: asset.id }, { deleted_at: new Date() });
  }
}
