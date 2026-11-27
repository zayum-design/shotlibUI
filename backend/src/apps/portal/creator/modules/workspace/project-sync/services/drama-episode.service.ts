import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, IsNull, Not, MoreThan, Or } from 'typeorm';
import { CreatorDramaEpisodeEntity } from '../entities/creator-drama-episode.entity';
import { CreatorDramaEpisodeDataEntity } from '../entities/creator-drama-episode-data.entity';
import { CreatorDramaAssetEntity } from '../entities/creator-drama-asset.entity';
import { BulkSaveProjectAssetsDto } from '../dto/project-assets.dto';
import { CreatorEpisodeEntity } from '../entities/creator-episode.entity';
import { CreatorEpisodeDataEntity } from '../entities/creator-episode-data.entity';
import { CreatorProjectEntity } from '../entities/creator-project.entity';
import { CreatorProjectDataEntity } from '../entities/creator-project-data.entity';
import { CreatorProjectSnapshotEntity } from '../entities/creator-project-snapshot.entity';
import { CreatorLlmTaskEntity } from '../../../../shared/task-history/entities/creator-llm-task.entity';

/**
 * Drama 分集服务
 * 处理短剧分集管理、场景同步和项目资产管理
 */

/** 正则特殊字符转义（道具名可能含括号等，与前端 assetUsageCount 同口径） */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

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

    // 关键守卫：活跃ID为空只有「已分解过却没记活跃ID」的旧分集才需要自愈回填；
    // 没有片段的分集活跃ID为空是正确状态（还没分解），绝不回填。
    //
    // 曾经的守卫是 `无片段 && step < 1` 才跳过——但简化模式（第2集起）下
    // 「已生成剧本、尚未分解」的新分集 currentStep 恰好是 1，守卫放行 →
    // 按名匹配把项目级资产（含被删分集遗留的角色/场景/道具）激活进新分集，
    // step2 直接显示旧分集的分解结果（生产事故：删除重建第3集后刷新，
    // step2 出现旧分解角色；2026-11-14 复现：删除第9集重建第9集后重复数据）。
    // 改为「必须已有片段」才回填：走过分解的旧分集一定有片段，判定精确无歧义。
    //
    // 片段判定用**片段行**（creator_drama_scenes）而不是 episode_data.episodes：
    // 后者对旧数据可能是空的/缺失的（episodes 键是后来才引入的），
    // 而片段行只要分解过就一定在 —— 两者取并集，兼顾新旧数据。
    let hasFragments =
      Array.isArray(data.episodes) && data.episodes.length > 0;
    if (!hasFragments) {
      const sceneCount = await this.episodeRepo.count({
        where: { episode_id: episode.id },
      });
      hasFragments = sceneCount > 0;
    }
    if (!hasFragments) return;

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

  /**
   * 回收「只属于被删分集」的项目级资产（角色/场景/道具 + 图片资产）
   *
   * 项目级资产（episode_number=0）跨分集共享，正常删分集不动它们；
   * 但被删分集**独占**的那些（该集引用到、且没有任何存活分集再引用）就成了
   * 永久残留：删集后它们仍留在资产库里，新建同号分集再分解时又会被「同名合并」
   * 拉回来，表现为「删了又冒出来 / 重复数据」。
   *
   * 候选判定只认一条：**本集数据里引用到**。
   * 不按「创建时间窗口」兜底 —— 用户会在资产面板里「复制副本」手工建角色/场景/道具，
   * 那些行也会落在某集的时间窗口里，按窗口回收会把用户手工保留的资产误删。
   * 误删的代价（用户丢角色）远大于残留的代价（多几行资产），故取保守口径。
   *
   * 「无人引用」判定：把存活分集的分集数据 + 存活片段数据 + 存活资产行 +
   *   存活分集相关的快照/任务里出现的所有 UUID 收集成集合，
   *   候选行 id/asset_key 不在其中才算无人引用。
   *
   * 全部走软删（deleted_at），误判可人工恢复。
   */
  private async reclaimEpisodeOwnedAssets(
    manager: any,
    memberId: number,
    projectId: string,
    episode: CreatorDramaEpisodeEntity,
    ownSceneData: CreatorEpisodeDataEntity[],
  ): Promise<{ assetIds: string[]; imageIds: string[] }> {
    // ---- 1. 本集数据里出现过的所有 uuid → 本集「引用到的资产行」 ----
    //
    // 关键：不做逐字段枚举。片段里对图片/视频资产的引用形式很多且在演进
    // （firstFrameImageAssetId / lastFrameImageAssetId / generatedVideoAssetId /
    //   generatedVideos[].assetId / shots[].referenceImageAssetId /
    //   shots[].referenceAssets[].assetKey|assetId …），
    // 漏掉任何一种都会导致「引用的资产被当成孤儿删掉」或「该回收的没回收」。
    // 这里直接扫描本集全部数据里出现的 uuid，与实际存在的资产行求交集，
    // 形式无关、不会漏。
    const UUID_RE =
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
    const ownUuids = new Set<string>();
    const collectUuids = (text: string): void => {
      for (const m of text.matchAll(UUID_RE)) ownUuids.add(m[0].toLowerCase());
    };
    for (const sd of ownSceneData) collectUuids(JSON.stringify(sd.data ?? {}));
    const ownEpisodeDataRows = await manager.find(CreatorDramaEpisodeDataEntity, {
      where: { episode_id: episode.id },
    });
    for (const row of ownEpisodeDataRows) collectUuids(JSON.stringify(row.data ?? {}));

    const ownUuidsList = Array.from(ownUuids);
    // 分块查询：长剧集的单集片段可能有上千个，uuid 集合上万个，
    // 一次性塞进 IN() 会撞 Postgres 的 65535 参数上限（且两个 IN 都要算）。
    const CHUNK = 4000;
    const findAssetRowsByUuids = async (
      uuids: string[],
    ): Promise<CreatorDramaAssetEntity[]> => {
      const out: CreatorDramaAssetEntity[] = [];
      for (let i = 0; i < uuids.length; i += CHUNK) {
        const part = uuids.slice(i, i + CHUNK);
        out.push(
          ...(await manager.find(CreatorDramaAssetEntity, {
            where: [
              {
                project_id: projectId,
                member_id: memberId,
                id: In(part),
                deleted_at: IsNull(),
              },
              {
                project_id: projectId,
                member_id: memberId,
                asset_key: In(part),
                deleted_at: IsNull(),
              },
            ],
          })),
        );
      }
      return out;
    };
    const referencedRows = await findAssetRowsByUuids(ownUuidsList);

    // 角色/场景/道具：只回收本集引用到、且别的存活分集没引用的
    const assetCandidatesAll = new Map<string, any>();
    for (const row of referencedRows) {
      if (
        row.category === 'character' ||
        row.category === 'scene' ||
        row.category === 'prop'
      ) {
        assetCandidatesAll.set(row.id, row);
      }
    }
    // ---- 2. 候选角色/场景/道具行引用的图片资产（肖像、多视图、场景图）也一并纳入 ----
    for (const row of assetCandidatesAll.values()) {
      collectUuids(JSON.stringify(row.data ?? {}));
    }
    // 只补查新增的 uuid（Set 保序，新增的在尾部），避免把上一轮的整批再查一遍
    const expandedUuids = Array.from(ownUuids).slice(ownUuidsList.length);
    const imageRows =
      expandedUuids.length > 0
        ? [...referencedRows, ...(await findAssetRowsByUuids(expandedUuids))]
        : referencedRows;
    const imageCandidates = imageRows.filter(
      (r: any) => r.category === 'image_asset' || r.category === 'video_asset',
    );

    // 候选行自身不算「存活引用」，要从引用扫描里排除（否则每个候选都引用自己）
    const candidateRowIds = new Set<string>([
      ...Array.from(assetCandidatesAll.values()).map((r: any) => r.id),
      ...imageRows.map((r: any) => r.id),
    ]);

    // ---- 3. 存活引用扫描 ----
    const otherEpisodes = await manager.find(CreatorDramaEpisodeEntity, {
      where: {
        project_id: projectId,
        member_id: memberId,
        id: Not(episode.id),
      },
    });
    const otherEpisodeIds = otherEpisodes.map((e: any) => e.id);
    const otherScenes = otherEpisodeIds.length
      ? await manager.find(CreatorEpisodeEntity, {
          where: { episode_id: In(otherEpisodeIds) },
        })
      : [];
    const otherSceneIds = otherScenes.map((s: any) => s.id);

    const liveTexts: string[] = [];
    if (otherEpisodeIds.length) {
      const rows = await manager.find(CreatorDramaEpisodeDataEntity, {
        where: { episode_id: In(otherEpisodeIds) },
      });
      for (const row of rows) liveTexts.push(JSON.stringify(row.data ?? {}));
    }
    if (otherSceneIds.length) {
      const rows = await manager.find(CreatorEpisodeDataEntity, {
        where: { episode_id: In(otherSceneIds) },
      });
      for (const row of rows) liveTexts.push(JSON.stringify(row.data ?? {}));
    }
    // 存活资产行之间也会互相引用（肖像 assetId 等），一并扫描。
    // 只看**存活行**：已软删的行不再算「有人引用」，
    // 否则第一次删集软删掉的行会一直挡着它的图片，回收只生效一次。
    const allAssetRows = await manager.find(CreatorDramaAssetEntity, {
      where: {
        project_id: projectId,
        member_id: memberId,
        deleted_at: IsNull(),
      },
    });
    for (const row of allAssetRows) {
      if (candidateRowIds.has(row.id)) continue;
      liveTexts.push(JSON.stringify(row.data ?? {}));
    }
    // 项目级数据行（creator_drama_project_data）也引用角色 id ——
    // relationshipNetwork 的 fromCharacterId/toCharacterId 指向角色行。
    // 漏掉它会把「只进了关系网、没进任何分集活跃列表」的角色误删（连同形象照）。
    const projectDataRows = await manager.find(CreatorProjectDataEntity, {
      where: { project_id: projectId, member_id: memberId },
    });
    for (const row of projectDataRows) liveTexts.push(JSON.stringify(row.data ?? {}));
    // 快照与生成任务里也会记录图片资产 id（快照是历史全量数据，任务是审计记录），
    // 一并计入「存活引用」，避免删掉历史数据仍然引用的图片。
    // 注意：任务表只增不减（已 1900+ 行 / 近 10MB），全量拉进内存会随项目增长
    // 把删除操作拖垮——只取「存活分集相关」的任务（sub_id 关联分集或片段）。
    // ⚠️ 排除**本集自己的分集级快照**（2026-11-21 复审 #11）：
    //   分集级快照是该集数据的**全量快照**（含该集独占的角色/场景/道具 UUID）
    //   ⇒ 只被本集快照引用的独占资产被判「仍被引用」⇒ **永远回收不掉**。
    //   而本集的快照在同事务的第 6 步就会被硬删 ⇒ 此刻已不该算存活引用。
    //   （episode_id 可空 ⇒ Or(IsNull(), Not(...)) 保住项目级快照）
    const snapshotRows = await manager.find(CreatorProjectSnapshotEntity, {
      where: {
        project_id: projectId,
        episode_id: Or(IsNull(), Not(episode.id)),
      },
    });
    for (const row of snapshotRows) liveTexts.push(JSON.stringify(row.data ?? {}));
    const liveSubIds = [...otherEpisodeIds, ...otherSceneIds];
    const taskRows = liveSubIds.length
      ? await manager.find(CreatorLlmTaskEntity, {
          where: [
            {
              project_id: projectId,
              sub_id: In(liveSubIds),
            },
            {
              project_id: projectId,
              sub_id: IsNull(),
            },
          ],
        })
      : [];
    for (const row of taskRows) {
      liveTexts.push(JSON.stringify(row.request_data ?? {}));
      liveTexts.push(JSON.stringify(row.response_data ?? {}));
      for (const url of row.resource_urls || []) liveTexts.push(url);
    }

    const liveUuids = new Set<string>();
    for (const text of liveTexts) {
      for (const m of text.matchAll(UUID_RE)) liveUuids.add(m[0].toLowerCase());
    }

    // ---- 4. 判定 + 回收 ----
    const isReferenced = (row: any): boolean => {
      if (liveUuids.has(String(row.id).toLowerCase())) return true;
      if (row.asset_key && liveUuids.has(String(row.asset_key).toLowerCase()))
        return true;
      return false;
    };
    const deadAssets = Array.from(assetCandidatesAll.values()).filter(
      (r: any) => !isReferenced(r),
    );
    const deadImages = imageCandidates.filter((r: any) => !isReferenced(r));

    if (deadAssets.length > 0) {
      await manager.update(
        CreatorDramaAssetEntity,
        { id: In(deadAssets.map((r: any) => r.id)) },
        { deleted_at: new Date() },
      );
      console.log(
        `[deleteDramaEpisode] 回收本集独占的项目资产 ${deadAssets.length} 行: ` +
          deadAssets
            .map((r: any) => `${r.category}/${(r.data as any)?.name ?? r.id}`)
            .join(', '),
      );
    }
    if (deadImages.length > 0) {
      await manager.update(
        CreatorDramaAssetEntity,
        { id: In(deadImages.map((r: any) => r.id)) },
        { deleted_at: new Date() },
      );
      console.log(
        `[deleteDramaEpisode] 回收本集独占的图片资产 ${deadImages.length} 行`,
      );
    }

    return {
      assetIds: deadAssets.map((r: any) => r.id),
      imageIds: deadImages.map((r: any) => r.id),
    };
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

      // 0. 回收「只属于本集」的项目级资产（角色/场景/道具 + 图片资产）
      //    必须在删本集数据之前做：判定「无人引用」时要排除本集自身的数据，
      //    同时本集片段里的图片资产 id 也只有在本集数据还在时才读得到。
      const ownSceneData =
        sceneIds.length > 0
          ? await manager.find(CreatorEpisodeDataEntity, {
              where: { episode_id: In(sceneIds) },
            })
          : [];
      try {
        await this.reclaimEpisodeOwnedAssets(
          manager,
          memberId,
          episode.project_id,
          episode,
          ownSceneData,
        );
      } catch (e) {
        // 资产回收失败不应阻断删分集（分集本体删除是用户明确诉求）
        console.error('[deleteDramaEpisode] 回收本集独占资产失败（继续删分集）:', e);
      }

      // 1. 硬删片段数据（creator_drama_scene_data）
      //    关键：creator_drama_scene_data.episode_id 存的是「片段(scene)的 id」，
      //    不是分集 id（见 syncScenesFromEpisodeData 落库与 assembleEpisodesFromRefs 读回）。
      //    按分集 id 删恒定命中 0 行 → 删分集后该集全部片段数据残留成孤儿行，
      //    且两表之间无外键/级联，孤儿行永远不会被自动回收（实测每删一集残留 N 行）。
      if (sceneIds.length > 0) {
        await manager.delete(CreatorEpisodeDataEntity, {
          episode_id: In(sceneIds),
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

    // ===== 片段写入意图（2026-11-15 新增，见 updates/2026-11-15-ep1-fragments-lost.md）=====
    //
    // 历史语义：只要请求带 `episodes` 键就同步片段，空数组 = **物理删除该集全部片段**
    // （creator_drama_scenes / creator_drama_scene_data 行被 delete，episodes 引用键被删）。
    // 客户端因此无法表达「我只想改元数据，别碰片段」——
    // 一次「载荷写错分集行 + 空数组」的保存即可让整集片段永久消失
    // （生产事故：第1集 12 个片段被空数组保存删除，见 updates 文档）。
    //
    // 新语义（data.episodesIntent，缺省时按下面规则推断）：
    //   'replace' —— 用请求里的 episodes 数组替换该集片段（默认；数组非空时）
    //   'keep'   —— 完全不动该集片段（保留既有场景行与引用键）
    //   'clear'  —— 显式清空该集片段（删除全部场景行 + 引用键）
    // 缺省推断：episodes 键缺省 或 值为空数组 → 'keep'（**不再因为空数组就删片段**）；
    //           episodes 非空数组 → 'replace'。
    // 前端真正要清空片段的路径（重新分解剧本/重新生成片段）必须显式传 'clear'。
    const episodesIntent = this.resolveEpisodesIntent(dataToSave);
    delete dataToSave.episodesIntent;

    // ===== 单事务：先校验版本 → 再动片段 → 最后写 episode_data =====
    // ⚠️ 2026-11-21 复审 #8（顺序 bug）：旧实现的顺序是
    //   ① clear/replace **先删/覆盖片段行** → ② 之后才校验 expectedVersion → 409。
    //   ⇒ 409 抛出时**片段行已被物理删除**，而 episode_data 未更新（引用键指向已删的 scene）
    //   ⇒ 刷新后该集片段为空且**无法自愈**。
    //   且 syncScenesFromEpisodeData 未传 manager 时**自开事务** ⇒ 与 episode_data
    //   的写入不在同一事务（半途失败 ⇒ 片段已改、数据未改）。
    // ⇒ 现在：① 先查 record 校验版本（此刻还没动任何片段）② 片段同步 ③ episode_data 写入
    //   三步在**同一个事务**里（失败整体回滚）。
    return this.projectRepo.manager.transaction(async (manager) => {
      const episodeRepo = manager.getRepository(CreatorDramaEpisodeEntity);
      const episodeDataRepo = manager.getRepository(CreatorDramaEpisodeDataEntity);

      // ① 陈旧检测（客户端传入其加载时的 expectedVersion，与当前版本不符即 409，
      //    防止另一会话（网页/iOS）已保存更新后，本端用旧快照覆盖）
      const record = await episodeDataRepo.findOne({
        where: { episode_id: episodeId },
      });
      if (
        record &&
        dto.expectedVersion !== undefined &&
        dto.expectedVersion !== null &&
        dto.expectedVersion !== record.version
      ) {
        throw new ConflictException(
          `分集数据已被其他会话修改（当前版本 v${record.version}，你的版本 v${dto.expectedVersion}），请刷新后重试`,
        );
      }

      // 同步片段数据到 creator_drama_scenes，并获取 scene_id 映射
      const hasEpisodesKey =
        dataToSave.episodes !== undefined && dataToSave.episodes !== null;
      if (episodesIntent === 'clear') {
        // 显式清空：删除该集全部片段行与引用键
        await this.syncScenesFromEpisodeData(
          memberId,
          episode.project_id,
          episodeId,
          [],
          manager,
        );
        // ⚠️ scene_count 用**定向列更新**（#9）：旧实现先 update 再被末尾的
        //   `save(episode)` 把**内存里的旧值**写回去 ⇒ DB 的 scene_count 永远等于
        //   「保存开始前」的旧值 ⇒ 前端「服务器有片段但组装为空」的阻断式导出校验命中
        //   ⇒ 导出被永久阻断。定向更新还顺带避免陈旧实体覆盖他人改动。
        await episodeRepo.update({ id: episodeId }, { scene_count: 0 });
        delete dataToSave.episodes;
      } else if (episodesIntent === 'replace') {
        const scenes = Array.isArray(dataToSave.episodes)
          ? dataToSave.episodes
          : [];
        const sceneIdMap = await this.syncScenesFromEpisodeData(
          memberId,
          episode.project_id,
          episodeId,
          scenes,
          manager,
        );
        await episodeRepo.update(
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
        // keep：沿用现有 episodes 引用（如有），不动场景行，防止误清片段
        if (
          record?.data &&
          typeof record.data === 'object' &&
          Array.isArray((record.data as Record<string, any>).episodes)
        ) {
          dataToSave.episodes = (record.data as Record<string, any>)
            .episodes;
        } else if (hasEpisodesKey) {
          // 该集本来就没有片段：保持「无 episodes 键」
          delete dataToSave.episodes;
        }
      }

      const dataSize = this.calcDataSize(dataToSave);

      let result: CreatorDramaEpisodeDataEntity;

      if (record) {
        const currentVersion = record.version;
        const updateResult = await episodeDataRepo.update(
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
          throw new ConflictException(
            '分集数据已被其他会话修改，请刷新后重试',
          );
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
        const newRecord = episodeDataRepo.create({
          episode_id: episodeId,
          project_id: episode.project_id,
          member_id: memberId,
          data: dataToSave,
          version: 1,
          edit_count: 1,
          last_editor_id: memberId,
          data_size: dataSize,
        });
        result = await episodeDataRepo.save(newRecord);
      }

      // 分集元数据的 updated_at：**定向列更新**
      // （旧实现 `save(episode)` 会把内存里的**整个陈旧实体**写回 ⇒ 见 #9）
      await episodeRepo.update({ id: episodeId }, { updated_at: new Date() });

      return result;
    });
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
   * 解析「本次保存对片段的意图」（2026-11-15）
   *
   * - 显式 data.episodesIntent: 'replace' | 'keep' | 'clear' → 直接采用（非法值按缺省推断）
   * - 缺省推断：
   *   · episodes 键缺省 / 非数组 → 'keep'（只改元数据，不碰片段）
   *   · episodes 为**空数组** → 'keep'
   *     （历史语义是「物理删除该集全部片段」，一次写错分集行的空数组保存即可毁掉整集片段；
   *      生产事故：第1集 12 个片段被删，见 updates/2026-11-15-ep1-fragments-lost.md）
   *   · episodes 非空数组 → 'replace'（用新数组替换该集片段）
   */
  private resolveEpisodesIntent(
    data: Record<string, any>,
  ): 'replace' | 'keep' | 'clear' {
    const raw = data?.episodesIntent;
    if (raw === 'replace' || raw === 'keep' || raw === 'clear') {
      return raw;
    }
    const episodes = data?.episodes;
    if (!Array.isArray(episodes) || episodes.length === 0) {
      return 'keep';
    }
    return 'replace';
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

      // 删除该分集下不再存在的 scenes
      // 关键：creator_drama_scene_data 与 creator_drama_scenes 之间没有外键/级联，
      // 只删 scene 行会留下孤儿片段数据（片段数变少时同样残留），
      // 故先按 scene id 删掉对应的 scene_data 行再删 scene 行。
      const existingScenes = await m.find(CreatorEpisodeEntity, {
        where: { episode_id: episodeId },
      });
      for (const scene of existingScenes) {
        if (!validNumbers.has(scene.episode_number)) {
          await m.delete(CreatorEpisodeDataEntity, { episode_id: scene.id });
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

      // ⚠️ 查询**不过滤软删行**（2026-11-21 复审 #10）：
      //   旧实现带 `deleted_at: IsNull()` ⇒ 已被回收（软删）的行查不到
      //   ⇒ 走「新建」分支 ⇒ TypeORM 对**已存在主键**的行是 UPDATE 而非 INSERT，
      //   且 deleted_at 未在载荷里（undefined，diff 阶段被跳过）⇒ **行仍是软删态**
      //   ⇒ 前端读资产列表（按 deleted_at: IsNull() 过滤）查不到 ⇒ 用户看到的角色「消失」。
      //   ⇒ 现在能命中软删行，并在更新分支显式复活（deleted_at: null）。
      const existingAssets =
        incomingIds.length > 0
          ? await assetRepo.find({
              where: {
                project_id: projectId,
                member_id: memberId,
                id: In(incomingIds),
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
              // ⚠️ 显式**复活**被回收（软删）的行（2026-11-21 复审 #10）：
              //   不置 deleted_at=null ⇒ 行仍是软删态 ⇒ 前端资产列表查不到 ⇒
              //   接口 200 但角色「消失」、编辑静默丢失。
              deleted_at: null,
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
                  deleted_at: null, // 复活（#10）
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
          // 关键：把新建行回填进同名映射。
          // liveRowByCategoryName 是在循环外查库时构建的，循环内新建的行不回填 →
          // 同一载荷里出现两条同名项时，第二条找不到同名行，会被再 INSERT 一次 →
          // 库里留下两行同名资产；而且「权威删除」阶段会跳过「名称仍在载荷中」的行，
          // 这两行永远删不掉，成为永久重复行（前端列表里同名资产出现两次）。
          // 回填后，第二条同名项会命中 nameMatch 合并到第一行（并产出 idRemap）。
          if (itemName && item.category && NAME_MERGE_CATEGORIES.has(item.category)) {
            liveRowByCategoryName.set(`${item.category}::${itemName}`, saved);
          }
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
   * 统计项目下仍引用该场景/道具的片段数（删除前的权威引用检查）
   *
   * 口径与前端 `utils/assetUsageCount.ts` 对齐（少扫一处就会漏判 ⇒ 误删）：
   * - 场景按 **id** 判定：主体清单 subjects 命中 + 提示词里的 `scene-id="<id>"` 标记
   * - 道具按 **名字** 判定（道具图 URL 会变，名字才是稳定身份）：主体清单命中 +
   *   提示词里的 `【道具:名字】` / `!<ref …>名字</ref>` 标记
   * - 片段级文本（首尾帧提示词 / 简介 / videoPrompt）与分镜级文本（正文 + 两套参考图提示词）都要扫
   */
  private async findAssetUsage(
    memberId: number,
    projectId: string,
    category: 'scene' | 'prop',
    assetKey: string,
  ): Promise<{ episodeCount: number } | null> {
    // 道具的提示词标记里写的是**名字** ⇒ 先从资产行取名字
    let assetName = '';
    if (category === 'prop') {
      const row = await this.assetRepo.findOne({
        where: {
          project_id: projectId,
          member_id: memberId,
          category: 'prop',
          asset_key: assetKey,
          deleted_at: IsNull(),
        },
      });
      assetName = (row?.data as any)?.name || '';
    }

    // drama 分集数据 + 通用分集数据（两种模式都可能有片段引用）
    const [dramaRows, genericRows] = await Promise.all([
      this.dramaEpisodeDataRepo.find({
        where: { project_id: projectId, member_id: memberId },
      }),
      this.episodeDataRepo.find({
        where: { project_id: projectId, member_id: memberId },
      }),
    ]);

    const sceneMarker = `scene-id="${assetKey}"`;
    const propNameRe = assetName
      ? new RegExp(
          `(?:【道具[:：]\\s*${escapeRegExp(assetName)}\\s*】|!<ref[^>]*>\\s*${escapeRegExp(assetName)}\\s*</ref>)`,
        )
      : null;

    let episodeCount = 0;
    for (const row of [...dramaRows, ...genericRows]) {
      const episodes = (row.data as any)?.episodes;
      if (!Array.isArray(episodes)) continue;
      for (const ep of episodes) {
        if (
          this.episodeReferencesAsset(ep, category, assetKey, assetName, sceneMarker, propNameRe)
        ) {
          episodeCount += 1;
        }
      }
    }
    return { episodeCount };
  }

  /** 单个片段是否引用了该场景/道具 */
  private episodeReferencesAsset(
    episode: any,
    category: 'scene' | 'prop',
    assetKey: string,
    assetName: string,
    sceneMarker: string,
    propNameRe: RegExp | null,
  ): boolean {
    if (!episode || typeof episode !== 'object') return false;

    // ① 主体清单命中（当主体用过 —— 清单是权威信号，即使提示词标记被改过也算引用）
    const subjects = Array.isArray(episode.subjects) ? episode.subjects : [];
    const inSubjects = subjects.some((s: any) => {
      if (!s) return false;
      if (category === 'scene') return s.kind === 'scene' && s.id === assetKey;
      return s.kind === 'prop' && (s.id === assetKey || (!!assetName && s.name === assetName));
    });
    if (inSubjects) return true;

    const matchText = (text: string): boolean => {
      if (!text) return false;
      if (category === 'scene') return text.includes(sceneMarker);
      return propNameRe ? propNameRe.test(text) : false;
    };

    // ② 片段级文本（首尾帧提示词 / 简介 / videoPrompt）
    const episodeTexts = [
      episode.videoPrompt || '',
      episode.firstFramePrompt || '',
      episode.lastFramePrompt || '',
      episode.description || '',
    ];
    if (episodeTexts.some(matchText)) return true;

    // ③ 分镜级文本（正文 + 两套参考图提示词）
    const shots = Array.isArray(episode.shots) ? episode.shots : [];
    for (const shot of shots) {
      const texts = [
        shot?.prompt || '',
        shot?.referencePrompt || '',
        shot?.rawReferencePrompt || '',
      ];
      if (texts.some(matchText)) return true;
    }
    return false;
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

    // ★引用检查（2026-11-23）：前端弹窗里的「被引用禁止删除」是 best-effort
    //   （分集清单读不到时会静默漏判），直接调 DELETE 接口即可绕过前端，
    //   删掉仍被片段引用的场景/道具 ⇒ 片段失去参考图（画面元素缺失）。
    //   后端是权威来源，删除前必须自查引用。
    if (category === 'scene' || category === 'prop') {
      const usage = await this.findAssetUsage(memberId, projectId, category, asset_key);
      if (usage && usage.episodeCount > 0) {
        console.warn(
          `[deleteProjectAsset] 拒绝删除：${category}=${asset_key} 仍被 ${usage.episodeCount} 个片段引用`,
        );
        throw new ConflictException(
          `该${category === 'scene' ? '场景' : '道具'}正被 ${usage.episodeCount} 个片段引用，不能删除；请先删除引用它的片段。`,
        );
      }
    }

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
      // 4.5 硬删项目级数据行（creator_drama_project_data）
      //     这行存着画风锚点/era/关系网/audioAssets 等项目级数据，
      //     其中的 relationshipNetwork.fromCharacterId/toCharacterId 指向角色行——
      //     角色行已随上面 3 硬删，留着这行就是「悬空引用」，
      //     导入新数据后关系网会指向不存在的角色。
      //     （导入流程随后会用导入文件里的项目数据重新写回这一行。）
      await manager.delete(CreatorProjectDataEntity, {
        project_id: projectId,
        member_id: memberId,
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
