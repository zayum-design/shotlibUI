import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, IsNull, Not, MoreThan } from 'typeorm';
import { CreatorDramaEpisodeEntity } from '../entities/creator-drama-episode.entity';
import { CreatorDramaEpisodeDataEntity } from '../entities/creator-drama-episode-data.entity';
import { CreatorDramaAssetEntity } from '../entities/creator-drama-asset.entity';
import { BulkSaveProjectAssetsDto } from '../dto/project-assets.dto';
import { CreatorEpisodeEntity } from '../entities/creator-episode.entity';
import { CreatorEpisodeDataEntity } from '../entities/creator-episode-data.entity';
import { CreatorProjectEntity } from '../entities/creator-project.entity';
import { CreatorProjectSnapshotEntity } from '../entities/creator-project-snapshot.entity';
import { CreatorLlmTaskEntity } from '../../../../shared/task-history/entities/creator-llm-task.entity';

/**
 * Drama 分集服务
 * 处理短剧分集管理、场景同步和项目资产管理
 */
@Injectable()
export class DramaEpisodeService {
  constructor(
    @InjectRepository(CreatorDramaEpisodeEntity)
    private dramaEpisodeRepo: Repository<CreatorDramaEpisodeEntity>,
    @InjectRepository(CreatorDramaEpisodeDataEntity)
    private dramaEpisodeDataRepo: Repository<CreatorDramaEpisodeDataEntity>,
    @InjectRepository(CreatorEpisodeEntity)
    private episodeRepo: Repository<CreatorEpisodeEntity>,
    @InjectRepository(CreatorEpisodeDataEntity)
    private episodeDataRepo: Repository<CreatorEpisodeDataEntity>,
    @InjectRepository(CreatorProjectEntity)
    private projectRepo: Repository<CreatorProjectEntity>,
    @InjectRepository(CreatorDramaAssetEntity)
    private assetRepo: Repository<CreatorDramaAssetEntity>,
  ) {}

  private calcDataSize(data: Record<string, any>): number {
    try {
      return Buffer.byteLength(JSON.stringify(data), 'utf8');
    } catch {
      return 0;
    }
  }

  private async verifyProjectOwnership(
    memberId: number,
    projectId: string,
  ): Promise<CreatorProjectEntity> {
    const project = await this.projectRepo.findOne({
      where: { id: projectId },
    });
    if (!project) throw new NotFoundException('项目不存在');
    if (project.member_id !== memberId)
      throw new ForbiddenException('无权操作此项目');
    return project;
  }

  // ========== Drama Episodes ==========

  async getDramaEpisodes(
    memberId: number,
    projectId: string,
  ): Promise<CreatorDramaEpisodeEntity[]> {
    await this.verifyProjectOwnership(memberId, projectId);
    return this.dramaEpisodeRepo.find({
      where: { project_id: projectId, member_id: memberId },
      order: { episode_number: 'ASC' },
    });
  }

  async getDramaEpisode(
    memberId: number,
    episodeId: string,
  ): Promise<{
    episode: CreatorDramaEpisodeEntity;
    episodeData: CreatorDramaEpisodeDataEntity | null;
    scenes: CreatorEpisodeEntity[];
  }> {
    const episode = await this.dramaEpisodeRepo.findOne({
      where: { id: episodeId },
    });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.verifyProjectOwnership(memberId, episode.project_id);

    const [episodeData, scenes] = await Promise.all([
      this.dramaEpisodeDataRepo.findOne({ where: { episode_id: episodeId } }),
      this.episodeRepo.find({
        where: { episode_id: episodeId, member_id: memberId },
        order: { episode_number: 'ASC' },
      }),
    ]);

    // 如果 episode_data 中的 episodes 是引用格式，从 scene_data 组装完整数据
    if (
      episodeData?.data?.episodes &&
      this.isSceneRefArray(episodeData.data.episodes)
    ) {
      const assembledEpisodes = await this.assembleEpisodesFromRefs(
        episodeData.data.episodes,
        memberId,
      );
      episodeData.data = {
        ...episodeData.data,
        episodes: assembledEpisodes,
      };
    }

    // 旧数据自愈：分集活跃资产ID功能上线前解析的分集，activeCharacterIds/
    // activeSceneIds/activePropIds 为空，前端会回退为"显示全部项目资产"，
    // 把其他分集新增的角色/场景/道具串进本分集列表。这里检测后回填并持久化。
    if (episodeData) {
      await this.backfillLegacyActiveAssetIds(memberId, episode, episodeData);
    }

    return { episode, episodeData, scenes };
  }

  /**
   * 回填旧分集的活跃资产ID（自愈，仅当对应ID列表为空且分集已解析过剧本时执行）
   *
   * 回填规则：
   * - 第1集：角色/场景按资产行创建时间回填（首集资产行创建于第2集创建之前，
   *   跨集新增的行创建更晚，以此区分首集原始资产与后续分集新增资产）；
   *   道具跨集复用度高，按道具名在本集剧本中的出现匹配（与前端 filterEpisodeProps 回退一致）
   * - 其他集：统一按名称在本集剧本中的出现匹配（单字名匹配率过高，不参与匹配）
   */
  private async backfillLegacyActiveAssetIds(
    memberId: number,
    episode: CreatorDramaEpisodeEntity,
    episodeData: CreatorDramaEpisodeDataEntity,
  ): Promise<void> {
    const data = episodeData.data;
    if (!data) return;

    const isEmptyIdList = (v: unknown) => !Array.isArray(v) || v.length === 0;
    const needChars = isEmptyIdList(data.activeCharacterIds);
    const needScenes = isEmptyIdList(data.activeSceneIds);
    const needProps = isEmptyIdList(data.activePropIds);
    if (!needChars && !needScenes && !needProps) return;

    // 剧本为空说明是未解析过的新分集，活跃集本就为空，不回填
    const scriptAsset = await this.assetRepo.findOne({
      where: {
        project_id: episode.project_id,
        member_id: memberId,
        category: 'script',
        episode_number: episode.episode_number,
      },
    });
    const rawScript: unknown = scriptAsset?.data?.script;
    const script = typeof rawScript === 'string' ? rawScript : '';
    if (!script.trim()) return;

    // 关键守卫：已生成剧本但尚未分解的新分集（step=0、无片段）活跃ID为空是正确状态，
    // 绝非功能上线前的旧数据，禁止回填。续集剧本通常沿用前集角色名，按名匹配会把
    // 前集角色（含已软删）错误激活并在前端保存后持久化复活（生产事故：删除重建
    // 第3集后刷新，step2 出现旧分解角色）。只有确实走过分解步骤（currentStep≥1
    // 或已有片段引用）的旧分集才需要自愈回填。
    const step = typeof data.currentStep === 'number' ? data.currentStep : 0;
    const hasFragments =
      Array.isArray(data.episodes) && data.episodes.length > 0;
    if (!hasFragments && step < 1) return;

    // 下一集的创建时间作为首集资产创建时间窗口的上界
    const nextEpisodes = await this.dramaEpisodeRepo.find({
      where: {
        project_id: episode.project_id,
        member_id: memberId,
        episode_number: MoreThan(episode.episode_number),
      },
      order: { episode_number: 'ASC' },
      take: 1,
    });
    const cutoff: Date | null = nextEpisodes[0]?.created_at ?? null;

    const assetRows = await this.assetRepo.find({
      where: {
        project_id: episode.project_id,
        member_id: memberId,
        episode_number: 0,
        category: In(['character', 'scene', 'prop'] as const),
      },
    });

    const matchByScriptName = (name: unknown): boolean => {
      const n = typeof name === 'string' ? name.trim() : '';
      return n.length >= 2 && script.includes(n);
    };

    const isFirstEpisode = episode.episode_number === 1;
    const idsOf = (category: string, useCreationWindow: boolean): string[] => {
      const ids: string[] = [];
      for (const row of assetRows) {
        if (row.category !== category) continue;
        const id: unknown = row.data?.id;
        if (typeof id !== 'string' || !id) continue;
        if (useCreationWindow) {
          // 首集：只取资产行创建于第2集之前的（跨集新增行创建更晚）
          if (cutoff && row.created_at.getTime() >= cutoff.getTime()) continue;
        } else if (!matchByScriptName(row.data?.name)) {
          continue;
        }
        ids.push(id);
      }
      return ids;
    };

    const patch: Record<string, any> = {};
    if (needChars) {
      patch.activeCharacterIds = idsOf('character', isFirstEpisode);
    }
    if (needScenes) {
      patch.activeSceneIds = idsOf('scene', isFirstEpisode);
    }
    if (needProps) {
      patch.activePropIds = idsOf('prop', false);
    }
    if (Object.keys(patch).length === 0) return;

    episodeData.data = { ...data, ...patch };
    episodeData.version = (episodeData.version ?? 1) + 1;
    episodeData.edit_count = (episodeData.edit_count ?? 0) + 1;
    episodeData.updated_at = new Date();
    await this.dramaEpisodeDataRepo.save(episodeData);
  }

  async createDramaEpisode(
    memberId: number,
    projectId: string,
    dto: {
      episode_number: number;
      title?: string;
      // 注：script 已迁移到 creator_drama_project_assets(category='script')，
      // 此处不再接收剧本字段
      duration?: number;
      cover_url?: string;
    },
  ): Promise<CreatorDramaEpisodeEntity> {
    await this.verifyProjectOwnership(memberId, projectId);

    // 幂等性：同一项目下相同 episode_number 的分集已存在时直接返回已有记录
    const existingEpisode = await this.dramaEpisodeRepo.findOne({
      where: {
        project_id: projectId,
        member_id: memberId,
        episode_number: dto.episode_number,
      },
    });
    if (existingEpisode) {
      console.log(
        `[createDramaEpisode] 分集已存在，直接返回: projectId=${projectId}, episode_number=${dto.episode_number}, id=${existingEpisode.id}`,
      );
      return existingEpisode;
    }

    return this.projectRepo.manager.transaction(async (manager) => {
      const episode = manager.create(CreatorDramaEpisodeEntity, {
        project_id: projectId,
        member_id: memberId,
        episode_number: dto.episode_number,
        title: dto.title,
        duration: dto.duration || 0,
        cover_url: dto.cover_url,
        status: 'draft',
        scene_count: 0,
      });
      const savedEpisode = await manager.save(episode);

      // 初始化分集数据
      const episodeData = manager.create(CreatorDramaEpisodeDataEntity, {
        episode_id: savedEpisode.id,
        project_id: projectId,
        member_id: memberId,
        data: {},
        version: 1,
        edit_count: 0,
        data_size: 0,
      });
      await manager.save(episodeData);

      // 关键修复：characters/scenes 已统一为项目级资产（episode_number=0），
      // 此处不再为每个新分集预创建 category='drama' 的空记录，避免数据冗余与跨集污染。
      // 只保留分集级 script 空记录（剧本仍按分集区分）。

      const existingScriptAsset = await manager.findOne(
        CreatorDramaAssetEntity,
        {
          where: {
            project_id: projectId,
            member_id: memberId,
            category: 'script',
            episode_number: dto.episode_number,
          },
        },
      );
      if (!existingScriptAsset) {
        const emptyScriptAsset = manager.create(CreatorDramaAssetEntity, {
          project_id: projectId,
          member_id: memberId,
          category: 'script',
          episode_number: dto.episode_number,
          data: { script: '' },
          version: 1,
          edit_count: 0,
          data_size: this.calcDataSize({ script: '' }),
        });
        await manager.save(emptyScriptAsset);
      }

      // 更新项目分集计数
      const count = await manager.count(CreatorDramaEpisodeEntity, {
        where: { project_id: projectId },
      });
      await manager.update(
        CreatorProjectEntity,
        { id: projectId },
        { episode_count: count, updated_at: new Date() },
      );

      return savedEpisode;
    });
  }

  async updateDramaEpisode(
    memberId: number,
    episodeId: string,
    dto: Partial<CreatorDramaEpisodeEntity>,
  ): Promise<CreatorDramaEpisodeEntity> {
    const episode = await this.dramaEpisodeRepo.findOne({
      where: { id: episodeId },
    });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.verifyProjectOwnership(memberId, episode.project_id);

    Object.assign(episode, dto);
    episode.updated_at = new Date();
    return this.dramaEpisodeRepo.save(episode);
  }

  async deleteDramaEpisode(memberId: number, episodeId: string): Promise<void> {
    const episode = await this.dramaEpisodeRepo.findOne({
      where: { id: episodeId },
    });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.verifyProjectOwnership(memberId, episode.project_id);

    await this.projectRepo.manager.transaction(async (manager) => {
      // 先取该分集下所有片段(scene)的 id，供后续清理 llm_tasks（sub_id 关联 episode/scene）
      const scenes = await manager.find(CreatorEpisodeEntity, {
        where: { episode_id: episodeId },
        select: ['id'],
      });
      const sceneIds = scenes.map((s) => s.id);

      // 1. 硬删片段数据（creator_drama_scene_data）
      if (sceneIds.length > 0) {
        await manager.delete(CreatorEpisodeDataEntity, {
          episode_id: episodeId,
        });
      }

      // 2. 硬删片段（creator_drama_scenes），替代原 update episode_id=null，避免行残留
      await manager.delete(CreatorEpisodeEntity, { episode_id: episodeId });

      // 3. 硬删分集数据与分集（creator_drama_episode_data / creator_drama_episodes）
      await manager.delete(CreatorDramaEpisodeDataEntity, {
        episode_id: episodeId,
      });
      await manager.delete(CreatorDramaEpisodeEntity, { id: episodeId });

      // 4. 硬删剧本（category='script'，按分集号）。与分集实体一致硬删，避免唯一索引
      //    idx_creator_drama_project_assets_unique 对软删行占位导致后续插入冲突。
      await manager.delete(CreatorDramaAssetEntity, {
        project_id: episode.project_id,
        member_id: memberId,
        category: 'script',
        episode_number: episode.episode_number,
      });

      // 5. 硬删该分集级图片/视频资产（category='image_asset'/'video_asset', episode_number=N）；
      //    项目级资产(episode_number=0) 与角色/场景元数据(episode_number=0)为多分集共享，不删。
      await manager.delete(CreatorDramaAssetEntity, {
        project_id: episode.project_id,
        member_id: memberId,
        category: In(['image_asset', 'video_asset']),
        episode_number: episode.episode_number,
      });

      // 6. 硬删该分集的快照
      await manager.delete(CreatorProjectSnapshotEntity, {
        project_id: episode.project_id,
        episode_id: episodeId,
      });

      // 7. 软删该分集相关的生成任务（sub_id = episodeId 或该分集 scene 的 id），保留审计
      const taskSubIds = [episodeId, ...sceneIds];
      await manager.softDelete(CreatorLlmTaskEntity, {
        project_id: episode.project_id,
        sub_id: In(taskSubIds),
      });

      // 更新项目分集计数
      const count = await manager.count(CreatorDramaEpisodeEntity, {
        where: { project_id: episode.project_id },
      });
      await manager.update(
        CreatorProjectEntity,
        { id: episode.project_id },
        { episode_count: count, updated_at: new Date() },
      );
    });
  }

  async saveDramaEpisodeData(
    memberId: number,
    episodeId: string,
    dto: { data: Record<string, any>; expectedVersion?: number },
  ): Promise<CreatorDramaEpisodeDataEntity> {
    const episode = await this.dramaEpisodeRepo.findOne({
      where: { id: episodeId },
    });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.verifyProjectOwnership(memberId, episode.project_id);

    // 升级：script 已迁移到 creator_drama_project_assets（项目资产）存储，
    // 此处不再将 script 同步到 creator_drama_episodes 表，也不再从 episode_data 中删除。
    // 保留原始 data 写入 episode_data，以便兼容老数据。
    const dataToSave = { ...dto.data };

    // 同步片段数据到 creator_drama_scenes，并获取 scene_id 映射
    // episodes 键缺省 = 部分保存（merge）：保留现有 scenes 与 episodes 引用，防止误清片段；
    // 仅当显式传入 episodes 数组时才同步（空数组 = 清空该分集片段）
    const hasEpisodesKey =
      dataToSave.episodes !== undefined && dataToSave.episodes !== null;
    if (hasEpisodesKey) {
      const scenes = Array.isArray(dataToSave.episodes)
        ? dataToSave.episodes
        : [];
      const sceneIdMap = await this.syncScenesFromEpisodeData(
        memberId,
        episode.project_id,
        episodeId,
        scenes,
      );
      await this.dramaEpisodeRepo.update(
        { id: episodeId },
        { scene_count: scenes.length },
      );

      if (scenes.length > 0) {
        // 将 episodes 替换为 scene_id 引用数组，减少 episode_data 体积
        // 键统一为 0 基数组位置（与 syncScenesFromEpisodeData 落库键一致）：
        // item.index 来源混杂（导入数据/新增片段/LLM 重生成），与回退键 i+1 相撞
        // 曾导致两个片段命中同一 scene 行、视频互相覆盖错串
        dataToSave.episodes = scenes.map((item, index) => {
          return { scene_id: sceneIdMap.get(index) };
        });
      } else {
        delete dataToSave.episodes;
      }
    } else {
      // 不带 episodes 键：沿用现有 episodes 引用（如有），避免整体覆盖丢失
      const existingRecord = await this.dramaEpisodeDataRepo.findOne({
        where: { episode_id: episodeId },
      });
      if (
        existingRecord?.data &&
        typeof existingRecord.data === 'object' &&
        Array.isArray((existingRecord.data as Record<string, any>).episodes)
      ) {
        dataToSave.episodes = (existingRecord.data as Record<string, any>)
          .episodes;
      }
    }

    const dataSize = this.calcDataSize(dataToSave);

    const record = await this.dramaEpisodeDataRepo.findOne({
      where: { episode_id: episodeId },
    });

    let result: CreatorDramaEpisodeDataEntity;

    if (record) {
      // 陈旧检测：客户端传入其加载时的 expectedVersion，与当前版本不符即 409，
      // 防止另一会话（网页/iOS）已保存更新后，本端用旧快照覆盖
      const currentVersion = record.version;
      if (
        dto.expectedVersion !== undefined &&
        dto.expectedVersion !== null &&
        dto.expectedVersion !== currentVersion
      ) {
        throw new ConflictException(
          `分集数据已被其他会话修改（当前版本 v${currentVersion}，你的版本 v${dto.expectedVersion}），请刷新后重试`,
        );
      }
      const updateResult = await this.dramaEpisodeDataRepo.update(
        { id: record.id, version: currentVersion },
        {
          data: dataToSave,
          version: currentVersion + 1,
          edit_count: record.edit_count + 1,
          last_editor_id: memberId,
          data_size: dataSize,
          updated_at: new Date(),
        },
      );

      if (updateResult.affected === 0) {
        throw new ConflictException('分集数据已被其他会话修改，请刷新后重试');
      }

      result = {
        ...record,
        data: dataToSave,
        version: currentVersion + 1,
        edit_count: record.edit_count + 1,
        last_editor_id: memberId,
        data_size: dataSize,
        updated_at: new Date(),
      } as CreatorDramaEpisodeDataEntity;
    } else {
      const newRecord = this.dramaEpisodeDataRepo.create({
        episode_id: episodeId,
        project_id: episode.project_id,
        member_id: memberId,
        data: dataToSave,
        version: 1,
        edit_count: 1,
        last_editor_id: memberId,
        data_size: dataSize,
      });
      result = await this.dramaEpisodeDataRepo.save(newRecord);
    }

    // 同时更新分集元数据的 updated_at
    episode.updated_at = new Date();
    await this.dramaEpisodeRepo.save(episode);

    return result;
  }

  /**
   * 从分集 JSON 数据同步片段到 creator_drama_scenes 及 creator_drama_scene_data
   */
  /**
   * 判断 episodes 数组是否为 scene 引用格式（scene_id 映射）
   */
  private isSceneRefArray(episodes: any[]): boolean {
    if (!Array.isArray(episodes) || episodes.length === 0) return false;
    const first = episodes[0];
    return (
      first &&
      typeof first === 'object' &&
      'scene_id' in first &&
      typeof first.scene_id === 'string'
    );
  }

  /**
   * 从 scene 引用数组组装完整 episodes 数据
   */
  private async assembleEpisodesFromRefs(
    refs: any[],
    memberId: number,
  ): Promise<any[]> {
    const sceneIds = refs.map((ref) => ref.scene_id).filter(Boolean);
    if (sceneIds.length === 0) return [];

    const sceneDataList = await this.episodeDataRepo.find({
      where: { episode_id: In(sceneIds), member_id: memberId },
    });

    const sceneDataMap = new Map(
      sceneDataList.map((sd) => [sd.episode_id, sd.data]),
    );

    return refs.map((ref) => {
      const fullData = sceneDataMap.get(ref.scene_id);
      return fullData || ref;
    });
  }

  /**
   * 从分集 JSON 数据同步片段到 creator_drama_scenes 及 creator_drama_scene_data
   * 返回 episode_number → scene_id 的映射
   */
  private async syncScenesFromEpisodeData(
    memberId: number,
    projectId: string,
    episodeId: string,
    scenes: any[],
    manager?: any,
  ): Promise<Map<number, string>> {
    const doSync = async (m: any) => {
      const validNumbers = new Set<number>();
      const sceneIdMap = new Map<number, string>();

      for (let i = 0; i < scenes.length; i++) {
        const item = scenes[i];
        // 数组位置即唯一键（0 基）。item.index 多来源混合（导入/「新增片段」/LLM 重生成）
        // 时会与回退键 i+1 相撞，两个片段命中同一 scene 行导致视频错串；
        // 写回 item.index 保证 scene_data 内保存的键与落库键一致，下次加载依旧自洽
        const sceneNumber = i;
        item.index = sceneNumber;
        validNumbers.add(sceneNumber);

        // 查找或创建 scene
        let scene = await m.findOne(CreatorEpisodeEntity, {
          where: { episode_id: episodeId, episode_number: sceneNumber },
        });

        const status = item.isGenerating
          ? 'generating'
          : item.generatedVideoUrl || item.videoUrl
            ? 'completed'
            : 'draft';
        // 片段实际出片时长 = 分镜时长之和(视频时长口径已统一为「分镜时长之和」)。
// item.videoDuration 是 UI 滑块的历史值,不代表实际出片时长,用它会让片段时长偏小。
const shotDurationSum = (item.shots || []).reduce(
          (sum: number, sh: any) => sum + (Number(sh?.duration) || 0),
          0,
        );
        const duration = shotDurationSum || item.videoDuration || item.duration || 0;
        const coverUrl = item.firstFrameImageUrl || item.coverUrl || '';
        const generationJobId = item.videoTaskId || item.generationJobId || '';
        const script = item.description || item.script || '';

        if (!scene) {
          scene = m.create(CreatorEpisodeEntity, {
            episode_id: episodeId,
            project_id: projectId,
            member_id: memberId,
            episode_number: sceneNumber,
            title: item.title || `片段${sceneNumber + 1}`,
            status,
            script,
            duration,
            cover_url: coverUrl,
            generation_job_id: generationJobId,
          });
          scene = await m.save(scene);

          // 初始化 scene_data
          const sceneData = m.create(CreatorEpisodeDataEntity, {
            episode_id: scene.id,
            project_id: projectId,
            member_id: memberId,
            data: item,
            version: 1,
            edit_count: 1,
            last_editor_id: memberId,
            data_size: this.calcDataSize(item),
          });
          await m.save(sceneData);
        } else {
          // 更新 scene 元数据
          scene.title = item.title || scene.title || `片段${sceneNumber}`;
          scene.status = status;
          scene.script = script;
          scene.duration = duration;
          scene.cover_url = coverUrl;
          scene.generation_job_id = generationJobId;
          scene.updated_at = new Date();
          await m.save(scene);

          // 更新或创建 scene_data
          const sceneData = await m.findOne(CreatorEpisodeDataEntity, {
            where: { episode_id: scene.id },
          });
          if (sceneData) {
            const currentVersion = sceneData.version;
            await m.update(
              CreatorEpisodeDataEntity,
              { id: sceneData.id, version: currentVersion },
              {
                data: item,
                version: currentVersion + 1,
                edit_count: sceneData.edit_count + 1,
                last_editor_id: memberId,
                data_size: this.calcDataSize(item),
                updated_at: new Date(),
              },
            );
          } else {
            const newSceneData = m.create(CreatorEpisodeDataEntity, {
              episode_id: scene.id,
              project_id: projectId,
              member_id: memberId,
              data: item,
              version: 1,
              edit_count: 1,
              last_editor_id: memberId,
              data_size: this.calcDataSize(item),
            });
            await m.save(newSceneData);
          }
        }

        // 记录 scene_id 映射
        sceneIdMap.set(sceneNumber, scene.id);
      }

      // 删除该分集下不再存在的 scenes（级联删除会自动清理 scene_data）
      const existingScenes = await m.find(CreatorEpisodeEntity, {
        where: { episode_id: episodeId },
      });
      for (const scene of existingScenes) {
        if (!validNumbers.has(scene.episode_number)) {
          await m.remove(scene);
        }
      }

      return sceneIdMap;
    };

    if (manager) {
      return doSync(manager);
    } else {
      return this.projectRepo.manager.transaction(async (m) => {
        return doSync(m);
      });
    }
  }

  async reorderDramaEpisodes(
    memberId: number,
    projectId: string,
    dto: { episode_ids: string[] },
  ): Promise<void> {
    await this.verifyProjectOwnership(memberId, projectId);

    await this.projectRepo.manager.transaction(async (manager) => {
      for (let i = 0; i < dto.episode_ids.length; i++) {
        await manager.update(
          CreatorDramaEpisodeEntity,
          {
            id: dto.episode_ids[i],
            project_id: projectId,
            member_id: memberId,
          },
          { episode_number: i + 1, updated_at: new Date() },
        );
      }
    });
  }

  async assignScenesToEpisode(
    memberId: number,
    episodeId: string,
    sceneIds: string[],
  ): Promise<void> {
    const episode = await this.dramaEpisodeRepo.findOne({
      where: { id: episodeId },
    });
    if (!episode) throw new NotFoundException('分集不存在');
    await this.verifyProjectOwnership(memberId, episode.project_id);

    await this.projectRepo.manager.transaction(async (manager) => {
      for (const sceneId of sceneIds) {
        await manager.update(
          CreatorEpisodeEntity,
          { id: sceneId, project_id: episode.project_id, member_id: memberId },
          { episode_id: episodeId, updated_at: new Date() },
        );
      }

      // 更新分集的 scene_count
      const count = await manager.count(CreatorEpisodeEntity, {
        where: { episode_id: episodeId },
      });
      await manager.update(
        CreatorDramaEpisodeEntity,
        { id: episodeId },
        { scene_count: count, updated_at: new Date() },
      );
    });
  }

  // ========== Drama Assets (项目资产) ==========

  async getProjectAssets(
    memberId: number,
    projectId: string,
    category?: string,
    episode_number?: number,
  ): Promise<CreatorDramaAssetEntity | null> {
    await this.verifyProjectOwnership(memberId, projectId);

    const where: any = {
      project_id: projectId,
      member_id: memberId,
      deleted_at: IsNull(),
    };
    if (category) where.category = category;
    // 未指定 episode_number 时，必须限定为项目级资产（episode_number=0），
    // 防止 findOne 因数据库默认排序返回某一分集资产，造成数据污染。
    where.episode_number = episode_number ?? 0;

    return this.assetRepo.findOne({ where });
  }

  async saveProjectAssets(
    memberId: number,
    projectId: string,
    dto: {
      category: string;
      data: Record<string, any>;
      episode_number?: number;
    },
  ): Promise<CreatorDramaAssetEntity> {
    await this.verifyProjectOwnership(memberId, projectId);

    // script 资产默认按第1集存储，与项目初始化保持一致；其他类别默认项目级（0）。
    const episodeNumber =
      dto.episode_number ?? (dto.category === 'script' ? 1 : 0);

    const record = await this.assetRepo.findOne({
      where: {
        project_id: projectId,
        member_id: memberId,
        category: dto.category,
        episode_number: episodeNumber,
        deleted_at: IsNull(),
      },
    });

    // 关键修复：drama 项目级资产（episode_number=0）跨集共享 characters/scenes，
    // 后端必须与前端一致地做“并集合并”，防止某一分集保存时把其他分集的角色/场景冲掉。
    let dataToSave = dto.data;
    if (dto.category === 'drama' && episodeNumber === 0 && record?.data) {
      dataToSave = this.mergeDramaProjectAssets(record.data, dto.data);
    }

    const dataSize = this.calcDataSize(dataToSave);

    let result: CreatorDramaAssetEntity;

    if (record) {
      const currentVersion = record.version;
      const updateResult = await this.assetRepo.update(
        { id: record.id, version: currentVersion },
        {
          data: dataToSave,
          version: currentVersion + 1,
          edit_count: record.edit_count + 1,
          last_editor_id: memberId,
          data_size: dataSize,
          updated_at: new Date(),
        },
      );

      if (updateResult.affected === 0) {
        throw new ConflictException('资产数据已被其他会话修改，请刷新后重试');
      }

      result = {
        ...record,
        data: dataToSave,
        version: currentVersion + 1,
        edit_count: record.edit_count + 1,
        last_editor_id: memberId,
        data_size: dataSize,
        updated_at: new Date(),
      } as CreatorDramaAssetEntity;
    } else {
      const newRecord = this.assetRepo.create({
        project_id: projectId,
        member_id: memberId,
        category: dto.category,
        episode_number: episodeNumber,
        data: dataToSave,
        version: 1,
        edit_count: 1,
        last_editor_id: memberId,
        data_size: dataSize,
      });
      result = await this.assetRepo.save(newRecord);
    }

    return result;
  }

  // ========== Character / Scene Assets (按行存储) ==========

  /**
   * 按 category 列表批量查询项目资产
   */
  async listProjectAssets(
    memberId: number,
    projectId: string,
    categories?: string[],
    episode_number?: number,
  ): Promise<CreatorDramaAssetEntity[]> {
    await this.verifyProjectOwnership(memberId, projectId);

    const where: any = {
      project_id: projectId,
      member_id: memberId,
      deleted_at: IsNull(),
    };
    if (categories && categories.length > 0) {
      where.category = In(categories);
    }
    if (episode_number !== undefined) {
      where.episode_number = episode_number;
    }

    return this.assetRepo.find({
      where,
      order: { created_at: 'ASC', id: 'ASC' },
    });
  }

  /**
   * 批量保存/更新项目资产（character / scene 等按行存储）。
   * 按传入的 id 匹配现有记录，存在则乐观锁更新，不存在则插入。
   * 返回保存后的完整记录数组。
   */
  async bulkSaveProjectAssets(
    memberId: number,
    projectId: string,
    dto: BulkSaveProjectAssetsDto,
  ): Promise<{
    assets: CreatorDramaAssetEntity[];
    /** 载荷新 id → 既有行旧 id（同名合并时产生），前端据此回写本地引用 */
    idRemap: Record<string, string>;
  }> {
    await this.verifyProjectOwnership(memberId, projectId);

    return this.projectRepo.manager.transaction(async (manager) => {
      const assetRepo = manager.getRepository(CreatorDramaAssetEntity);

      const incomingIds = dto.assets.map((item) => item.id).filter(Boolean);

      const existingAssets =
        incomingIds.length > 0
          ? await assetRepo.find({
              where: {
                project_id: projectId,
                member_id: memberId,
                id: In(incomingIds),
                deleted_at: IsNull(),
              },
            })
          : [];

      const existingMap = new Map(existingAssets.map((a) => [a.id, a]));
      const results: CreatorDramaAssetEntity[] = [];
      /** 载荷新 id → 既有行旧 id（同名合并产生），前端据此回写本地引用 */
      const idRemap: Record<string, string> = {};

      // 角色/场景按名称合并：取出该项目全部存活的 character/scene 行（episode_number=0）
      // 目的：前端续集分解异常时可能为同名角色/场景生成全新 id，
      // 此时必须复用旧行（保持 id 稳定），否则其他分集的 activeIds/提示词引用全部断裂
      const NAME_MERGE_CATEGORIES = new Set(['character', 'scene', 'prop']);
      const payloadCategoriesForMerge = [
        ...new Set(
          dto.assets
            .map((item) => item.category)
            .filter((c): c is string => !!c && NAME_MERGE_CATEGORIES.has(c)),
        ),
      ];
      const liveNameRows =
        payloadCategoriesForMerge.length > 0
          ? await assetRepo.find({
              where: {
                project_id: projectId,
                member_id: memberId,
                category: In(payloadCategoriesForMerge),
                episode_number: 0,
                deleted_at: IsNull(),
              },
            })
          : [];
      const liveRowByCategoryName = new Map<string, CreatorDramaAssetEntity>();
      for (const row of liveNameRows) {
        const name = (row.data as any)?.name;
        if (name) liveRowByCategoryName.set(`${row.category}::${name}`, row);
      }

      for (const item of dto.assets) {
        const itemName = (item.data as any)?.name;
        // 同名行（名称合并仅对 character/scene 生效）
        const nameMatch =
          item.category && NAME_MERGE_CATEGORIES.has(item.category) && itemName
            ? liveRowByCategoryName.get(`${item.category}::${itemName}`)
            : undefined;
        // id 精确匹配优先；否则同名复用旧行（保持旧 id，防止跨集引用断裂）
        const existing = existingMap.get(item.id) ?? nameMatch;
        // 数据落库以既有行为准：id/asset_key 统一为旧行的值
        const dataToSave =
          existing && item.id !== existing.id
            ? ({ ...item.data, id: existing.id } as any)
            : item.data;
        if (existing && item.id !== existing.id) {
          idRemap[item.id] = existing.id;
          console.warn(
            `[bulkSaveProjectAssets] 同名${item.category}「${itemName}」载荷 id=${item.id} 与既有行 id=${existing.id} 不一致，已按既有行合并（载荷 id 需前端回写）`,
          );
        }
        const dataSize = this.calcDataSize(dataToSave);

        if (existing) {
          // 乐观锁更新:读取(existingMap/liveNameRows)→更新之间存在竞态窗口
          // (衍生片段准备尾帧场景 prepareDerivativeFirstFrame 与批量保存并发改同一行),
          // 窗口内版本被推高会导致 affected===0 误报「已被其他会话修改」。
          // 服务端按最新版本原地重试一次,重试仍失败才是真冲突
          let updateResult = await assetRepo.update(
            { id: existing.id, version: existing.version },
            {
              data: dataToSave,
              asset_key: item.asset_key || existing.asset_key,
              version: existing.version + 1,
              edit_count: existing.edit_count + 1,
              last_editor_id: memberId,
              data_size: dataSize,
              updated_at: new Date(),
            },
          );
          if (updateResult.affected === 0) {
            const fresh = await assetRepo.findOne({ where: { id: existing.id } });
            if (fresh) {
              console.warn(
                `[bulkSaveProjectAssets] 资产 ${existing.id} 版本竞态(v${existing.version}→v${fresh.version}),按最新版本重试`,
              );
              updateResult = await assetRepo.update(
                { id: fresh.id, version: fresh.version },
                {
                  data: dataToSave,
                  asset_key: item.asset_key || fresh.asset_key,
                  version: fresh.version + 1,
                  edit_count: fresh.edit_count + 1,
                  last_editor_id: memberId,
                  data_size: dataSize,
                  updated_at: new Date(),
                },
              );
              if (updateResult.affected === 1) {
                results.push({
                  ...fresh,
                  data: dataToSave,
                  asset_key: item.asset_key || fresh.asset_key,
                  version: fresh.version + 1,
                  edit_count: fresh.edit_count + 1,
                  last_editor_id: memberId,
                  data_size: dataSize,
                  updated_at: new Date(),
                } as any);
                continue;
              }
            }
            throw new ConflictException(
              `资产 ${existing.id} 已被其他会话修改，请刷新后重试`,
            );
          }

          results.push({
            ...existing,
            data: dataToSave,
            asset_key: item.asset_key || existing.asset_key,
            version: existing.version + 1,
            edit_count: existing.edit_count + 1,
            last_editor_id: memberId,
            data_size: dataSize,
            updated_at: new Date(),
          } as CreatorDramaAssetEntity);
        } else {
          const newRecord = assetRepo.create({
            id: item.id,
            project_id: projectId,
            member_id: memberId,
            category: item.category,
            episode_number: item.episode_number ?? 0,
            asset_key: item.asset_key,
            data: dataToSave,
            version: 1,
            edit_count: 1,
            last_editor_id: memberId,
            data_size: dataSize,
          });
          const saved = await assetRepo.save(newRecord);
          results.push(saved);
        }
      }

      // 权威保存（带双重护栏）：payload 未包含的同 category（episode_number=0）行视为已移除，软删除。
      // 护栏1：某 category 的载荷为空（空数组/未提交）→ 跳过该 category 的删除
      //        （空载荷只可能是前端状态异常，绝不可能是"有意清空全部"）。
      // 护栏2：character/scene 行额外按名称判断——名称仍出现在载荷中的行不删除
      //        （配合上方同名合并，名称在而 id 不在说明前端换了新 id，旧行已被合并更新而非移除）。
      const payloadCategories = [
        ...new Set(dto.assets.map((item) => item.category).filter(Boolean)),
      ];
      for (const category of payloadCategories) {
        const payloadItems = dto.assets.filter((a) => a.category === category);
        if (payloadItems.length === 0) {
          console.warn(
            `[bulkSaveProjectAssets] 跳过 ${category} 的权威删除：载荷为空（疑似前端状态异常）`,
          );
          continue;
        }
        const isNameMerge = NAME_MERGE_CATEGORIES.has(category);
        const payloadNames = new Set(
          payloadItems.map((a) => (a.data as any)?.name).filter(Boolean),
        );
        const liveRows = await assetRepo.find({
          where: {
            project_id: projectId,
            member_id: memberId,
            category: category,
            episode_number: 0,
            deleted_at: IsNull(),
          },
        });
        let toDeleteIds = liveRows
          .filter((row) => {
            if (incomingIds.includes(row.id)) return false; // 载荷明确包含
            // 同名行已被合并更新（名称仍在载荷中），不视为移除
            if (isNameMerge) {
              const name = (row.data as any)?.name;
              if (name && payloadNames.has(name)) return false;
            }
            return true;
          })
          .map((row) => row.id);
        if (toDeleteIds.length > 0) {
          // ===== 跨集引用护栏 =====
          // character/scene/prop 是项目级跨集共享资产（episode_number=0）。单分集解析/重新分解的
          // 载荷只包含当前分集资产，缺失的其他分集资产会被上方逻辑误判为"已移除"。
          // 若这些行被任一 EpisodeData 引用（activeCharacterIds/activeSceneIds/activePropIds
          // 或片段提示词标签内的 id），软删会让对应分集的图片/引用全部"丢失"（2026-10-09 事故）。
          // 这里整体序列化分集数据做引用检查，被引用的行一律跳过删除。
          if (isNameMerge) {
            const episodeDataRows = await manager
              .getRepository(CreatorDramaEpisodeDataEntity)
              .find({ where: { project_id: projectId } });
            const referencedIds = new Set<string>();
            for (const ed of episodeDataRows) {
              const serialized = JSON.stringify(ed.data || {});
              for (const id of toDeleteIds) {
                if (serialized.includes(id)) referencedIds.add(id);
              }
            }
            if (referencedIds.size > 0) {
              console.warn(
                `[bulkSaveProjectAssets] 跳过删除 ${referencedIds.size} 行：仍被分集数据引用（跨集共享资产）: ${[...referencedIds].join(', ')}`,
              );
              toDeleteIds = toDeleteIds.filter((id) => !referencedIds.has(id));
            }
          }
          if (toDeleteIds.length > 0) {
            console.log(
              `[bulkSaveProjectAssets] 权威删除 ${category}: ${toDeleteIds.length} 行（项目存活 ${liveRows.length} 行）`,
            );
            await assetRepo.update(
              { id: In(toDeleteIds) },
              { deleted_at: new Date() },
            );
          }
        }
      }

      return { assets: results, idRemap };
    });
  }

  /**
   * 删除单条项目资产（按 category + asset_key + episode_number 定位）
   * 采用软删除：设置 deleted_at 时间戳，保留数据便于审计/恢复。
   */
  async deleteProjectAsset(
    memberId: number,
    projectId: string,
    category: string,
    asset_key: string,
    episode_number?: number,
  ): Promise<void> {
    await this.verifyProjectOwnership(memberId, projectId);

    const where: any = {
      project_id: projectId,
      member_id: memberId,
      category,
      asset_key,
      deleted_at: IsNull(),
    };
    if (episode_number !== undefined) {
      where.episode_number = episode_number;
    }

    console.log(
      `[deleteProjectAsset] 软删除项目资产: projectId=${projectId}, category=${category}, asset_key=${asset_key}, episode_number=${episode_number}`,
    );

    const updateResult = await this.assetRepo.update(where, {
      deleted_at: new Date(),
    });
    console.log(
      `[deleteProjectAsset] 软删除结果: affected=${updateResult.affected}`,
    );
  }

  /**
   * 合并 drama 项目级资产：characters/scenes 按名称做并集，
   * 新数据中与旧数据同名的项复用旧数据的 id 和已生成图片资源（避免其他分集的 active IDs 失效），
   * 其他字段以新数据为准；旧数据中未在新数据中出现的项保留。
   *
   * 角色图片额外保留 assetId（image_asset UUID），合规状态由 image_asset.data 管理。
   */
  private mergeDramaProjectAssets(
    existing: Record<string, any>,
    incoming: Record<string, any>,
  ): Record<string, any> {
    const result = { ...incoming };

    // 合并角色图片数组：仅当 URL 未变时才保留旧的 assetId（image_asset UUID）
    const mergeCharacterImages = (
      prevImages: any[] | undefined,
      incomingImages: any[] | undefined,
    ): any[] => {
      const prevArr = Array.isArray(prevImages) ? prevImages : [];
      const incomingArr = Array.isArray(incomingImages) ? incomingImages : [];
      return incomingArr.map((img: any, idx: number) => {
        const prevImg = prevArr[idx];
        if (prevImg?.imageUrl && img?.imageUrl === prevImg.imageUrl) {
          return {
            ...img,
            assetId: img?.assetId ?? prevImg.assetId,
          };
        }
        return img;
      });
    };

    const mergeCharacter = (prev: any, incomingItem: any): any => ({
      ...incomingItem,
      id: prev.id ?? incomingItem.id,
      avatarImages: mergeCharacterImages(
        prev.avatarImages,
        incomingItem.avatarImages,
      ),
      fullBodyImages: mergeCharacterImages(
        prev.fullBodyImages,
        incomingItem.fullBodyImages,
      ),
    });

    const mergeByName = (
      existingList: any[] | undefined,
      incomingList: any[] | undefined,
      isCharacter = false,
    ): any[] => {
      const existingArr = Array.isArray(existingList) ? existingList : [];
      const incomingArr = Array.isArray(incomingList) ? incomingList : [];
      const existingByName = new Map<string, any>();
      for (const item of existingArr) {
        if (item?.name) {
          existingByName.set(item.name, item);
        }
      }

      const mergedIncoming = incomingArr.map((item: any) => {
        const prev = item?.name ? existingByName.get(item.name) : undefined;
        if (!prev) return item;
        if (isCharacter) {
          return mergeCharacter(prev, item);
        }
        // 同名：复用旧 id 与已生成资源，其他字段以新数据为准
        return {
          ...item,
          id: prev.id ?? item.id,
        };
      });

      const mergedNames = new Set(
        mergedIncoming.map((item: any) => item?.name).filter(Boolean),
      );
      const preserved = existingArr.filter(
        (item: any) => item?.name && !mergedNames.has(item.name),
      );

      return [...mergedIncoming, ...preserved];
    };

    result.characters = mergeByName(
      existing.characters,
      incoming.characters,
      true,
    );
    result.scenes = mergeByName(existing.scenes, incoming.scenes);

    return result;
  }

  /**
   * 批量软删除项目资产
   */
  async deleteProjectAssets(
    memberId: number,
    projectId: string,
    category?: string,
    episode_number?: number,
  ): Promise<void> {
    await this.verifyProjectOwnership(memberId, projectId);
    const where: any = {
      project_id: projectId,
      member_id: memberId,
      deleted_at: IsNull(),
    };
    if (category) where.category = category;
    if (episode_number !== undefined) where.episode_number = episode_number;
    await this.assetRepo.update(where, { deleted_at: new Date() });
  }

  /**
   * 彻底清空项目的所有业务数据（保留项目本身），用于导入前清空，避免新旧数据混合残留。
   * 与 deleteDramaEpisode 一致采用硬删（唯一索引占位考虑），llm_tasks 软删保留审计。
   */
  async clearProjectData(memberId: number, projectId: string): Promise<void> {
    await this.verifyProjectOwnership(memberId, projectId);
    await this.projectRepo.manager.transaction(async (manager) => {
      // 收集 episode/scene ids（供 llm_tasks 清理，须在删主体前）
      const episodes = await manager.find(CreatorDramaEpisodeEntity, {
        where: { project_id: projectId },
        select: ['id'],
      });
      const scenes = await manager.find(CreatorEpisodeEntity, {
        where: { project_id: projectId },
        select: ['id'],
      });
      const taskSubIds = [
        ...episodes.map((e) => e.id),
        ...scenes.map((s) => s.id),
      ];

      // 1. 硬删片段数据 + 片段（creator_drama_scene_data / creator_drama_scenes）
      await manager.delete(CreatorEpisodeDataEntity, { project_id: projectId });
      await manager.delete(CreatorEpisodeEntity, { project_id: projectId });
      // 2. 硬删分集数据 + 分集（creator_drama_episode_data / creator_drama_episodes）
      await manager.delete(CreatorDramaEpisodeDataEntity, {
        project_id: projectId,
      });
      await manager.delete(CreatorDramaEpisodeEntity, {
        project_id: projectId,
      });
      // 3. 硬删所有项目资产（全 category：character/scene/script/drama/image_asset 等）
      await manager.delete(CreatorDramaAssetEntity, {
        project_id: projectId,
        member_id: memberId,
      });
      // 4. 硬删快照
      await manager.delete(CreatorProjectSnapshotEntity, {
        project_id: projectId,
      });
      // 5. 软删生成任务（sub_id 关联 episode/scene），保留审计
      if (taskSubIds.length > 0) {
        await manager.softDelete(CreatorLlmTaskEntity, {
          project_id: projectId,
          sub_id: In(taskSubIds),
        });
      }
      // 6. 重置项目分集计数
      await manager.update(
        CreatorProjectEntity,
        { id: projectId },
        { episode_count: 0, updated_at: new Date() },
      );
    });
  }
}
