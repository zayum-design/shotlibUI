import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { CreatorDramaAssetEntity } from '../../modules/workspace/project-sync/entities/creator-drama-asset.entity';
import { CreatorProjectEntity } from '../../modules/workspace/project-sync/entities/creator-project.entity';
import { CreatorInstantAssetEntity } from '../../modules/workspace/project-sync/entities/creator-instant-asset.entity';
import { CreatorInstantProjectEntity } from '../../modules/workspace/project-sync/entities/creator-instant-project.entity';

export interface CreateImageAssetDto {
  project_id: string;
  member_id: number;
  episode_number?: number;
  asset_type: string;
  original_url: string;
  thumbnail_url?: string;
  source?: string;
  metadata?: Record<string, any>;
}

export interface ImageAssetResolved {
  url: string;
  thumbnailUrl?: string;
  status: string;
  assetType: string;
  metadata?: Record<string, any>;
  /** 整行 data（含厂商自有合规 key），供调用方按 provider 解析 */
  data?: Record<string, any>;
}

export type ProjectType = 'drama' | 'instant'
  ;

export interface ResolvedProject {
  project:
    | CreatorProjectEntity
    | CreatorInstantProjectEntity
    ;
  type: ProjectType;
}

export type ImageAssetEntity =
  | CreatorDramaAssetEntity
  | CreatorInstantAssetEntity
  ;

/**
 * 图片资产服务
 *
 * 图片资产统一存放在 creator_drama_project_assets（workflow/script 项目）表中：
 * - category = 'image_asset'（视频类资产为 'video_asset'，按 asset_type 是否 *_video 推导）
 * - asset_key = 图片资产唯一 ID（对外暴露的 assetId）
 * - episode_number = 所属分集
 * - data 中保存 asset_type / original_url / thumbnail_url / source / status / metadata
 *
 * instant 项目已改为「一角色/场景一行」设计，图片 URL 直接保存在角色/场景资产行中，
 * 不再创建 image_asset 行。因此 instant 项目调用本服务时仅返回一个临时资产对象，
 * 不实际写入数据库。
 */
@Injectable()
export class ImageAssetService {
  private readonly logger = new Logger(ImageAssetService.name);

  constructor(
    @InjectRepository(CreatorDramaAssetEntity)
    private assetRepo: Repository<CreatorDramaAssetEntity>,
    @InjectRepository(CreatorProjectEntity)
    private projectRepo: Repository<CreatorProjectEntity>,
    @InjectRepository(CreatorInstantAssetEntity)
    private instantAssetRepo: Repository<CreatorInstantAssetEntity>,
    @InjectRepository(CreatorInstantProjectEntity)
    private instantProjectRepo: Repository<CreatorInstantProjectEntity>,
  ) {
    // 项目 repo 注册表：新增项目类型只需在此注册，无需修改 resolveProject 及各方法分支
    this.projectRepos = new Map<ProjectType, Repository<any>>([
      ['drama', this.projectRepo as unknown as Repository<any>],
      ['instant', this.instantProjectRepo as unknown as Repository<any>],
    ]);
    // 资产 repo 注册表（drama/mv2/ad2 表结构一致：project_asset 表 + category='image_asset'；
    // instant 表结构不同，单独处理，不在此注册）
    this.assetReposByType = new Map<ProjectType, Repository<any>>([
      ['drama', this.assetRepo as unknown as Repository<any>],
    ]);
  }

  /** 项目 repo 注册表（type → projectRepo），新增项目类型只需注册 */
  private readonly projectRepos: ReadonlyMap<ProjectType, Repository<any>>;
  /** 资产 repo 注册表（type → assetRepo），drama/mv2/ad2 结构一致；instant 单独处理 */
  private readonly assetReposByType: ReadonlyMap<ProjectType, Repository<any>>;

  /** instant/generate 表结构一致（asset_type + asset_key + image_url + data），共用同一套逻辑 */
  private isInstantLike(type: ProjectType): boolean {
    return (
      type === 'instant'
    );
  }
  /** instant/generate 各自的资产 repo（表结构一致，按 type 选取） */
  private getInstantLikeRepo(type: ProjectType): Repository<any> | null {
    if (type === 'instant')
      return this.instantAssetRepo as unknown as Repository<any>;
    return null;
  }

  private calcDataSize(data: Record<string, any>): number {
    try {
      return Buffer.byteLength(JSON.stringify(data), 'utf8');
    } catch {
      return 0;
    }
  }

  /**
   * 资产分类（category）按 asset_type 推导：视频类资产（*_video）归 video_asset，
   * 音色类资产（*_voice）归 voice_asset，与图片（image_asset）平级，其余归 image_asset。
   * instant/generate 项目表无 category 列（asset_type 即分类），本推导仅用于 drama/mv2/ad2。
   *
   * ⚠️ public：ai-asset-proxy 的「重新生成覆盖」链需要用它校验**覆盖目标的类别**
   *   （图片生成不得覆盖视频资产 —— 同名对象被覆盖后视频彻底损坏且不可回滚）。
   */
  categoryForAssetType(assetType: string): string {
    if (assetType && assetType.endsWith('_video')) return 'video_asset';
    if (assetType && assetType.endsWith('_voice')) return 'voice_asset';
    return 'image_asset';
  }

  /** 媒体资产分类全集（按 asset_key 定位行时不区分图片/视频/音色） */
  private readonly mediaCategories = [
    'image_asset',
    'video_asset',
    'voice_asset',
  ];

  /**
   * 根据 asset_key 推断 instant 项目资产类型，用于 patch 兜底创建空行。
   * 仅对可识别的 portrait/fullbody 键返回具体类型，其他情况返回 null 表示不应兜底创建。
   */
  private inferInstantAssetType(
    assetKey: string,
  ): 'character_fullbody' | 'character_portrait' | null {
    if (assetKey.includes('-fullbody-')) return 'character_fullbody';
    if (assetKey.includes('-portrait-')) return 'character_portrait';
    return null;
  }

  private async resolveProject(
    memberId: number,
    projectId: string,
  ): Promise<ResolvedProject> {    // 遍历项目 repo 注册表，新增项目类型无需修改此方法
    for (const [type, repo] of this.projectRepos) {
      const project = await repo.findOne({ where: { id: projectId } });
      if (project) {
        if (project.member_id !== memberId) {
          throw new ForbiddenException('无权操作此项目');
        }
        return { project, type };
      }
    }
    throw new NotFoundException('项目不存在');
  }

  /**
   * 归属校验：项目不存在 → NotFound；不属于该用户 → Forbidden
   *
   * 供「按项目清理资产」这类**破坏性**操作在动手前先校验归属。
   */
  async assertProjectOwnership(
    memberId: number,
    projectId: string,
  ): Promise<void> {
    await this.resolveProject(memberId, projectId);
  }

  private buildAssetData(dto: CreateImageAssetDto): Record<string, any> {
    return {
      asset_type: dto.asset_type,
      original_url: dto.original_url,
      thumbnail_url: dto.thumbnail_url ?? null,
      status: 'active',
      source: dto.source ?? 'ai',
      metadata: dto.metadata ?? {},
    };
  }

  /**
   * 创建单条图片资产
   */
  async createImageAsset(
    memberId: number,
    dto: CreateImageAssetDto,
  ): Promise<ImageAssetEntity> {
    const { type } = await this.resolveProject(memberId, dto.project_id);
    const assetId = crypto.randomUUID();
    const data = this.buildAssetData(dto);

    if (this.isInstantLike(type)) {
      // instant/generate 项目持久化 image_asset 行到 creator_instant_assets / creator_generate_assets
      const repo = this.getInstantLikeRepo(type)!;
      const entity = repo.create({
        id: assetId,
        project_id: dto.project_id,
        member_id: memberId,
        asset_type: 'image_asset',
        asset_key: assetId,
        image_url: dto.original_url,
        data,
        version: 1,
        edit_count: 0,
        last_editor_id: memberId,
        data_size: this.calcDataSize(data),
      } as any);
      return repo.save(entity);
    }

    const repo = this.assetReposByType.get(type);
    if (!repo) {
      throw new NotFoundException(`不支持的项目类型: ${type}`);
    }
    const asset = repo.create({
      id: assetId,
      project_id: dto.project_id,
      member_id: memberId,
      category: this.categoryForAssetType(dto.asset_type),
      episode_number: dto.episode_number ?? 0,
      asset_key: assetId,
      data,
      version: 1,
      edit_count: 0,
      last_editor_id: memberId,
      data_size: this.calcDataSize(data),
    });
    return repo.save(asset);
  }

  /**
   * 批量创建图片资产
   */
  async createImageAssets(
    memberId: number,
    dtos: CreateImageAssetDto[],
  ): Promise<ImageAssetEntity[]> {
    if (!dtos || dtos.length === 0) return [];

    const projectIds = new Set(dtos.map((d) => d.project_id));
    const projectTypeMap = new Map<string, ProjectType>();
    for (const projectId of projectIds) {
      const { type } = await this.resolveProject(memberId, projectId);
      projectTypeMap.set(projectId, type);
    }

    // instant/generate 资产按 type 分组（各自 repo 保存）
    const instantLikeAssets = new Map<ProjectType, any[]>();
    // 按 type 分组（drama/mv2/ad2 表结构一致，用注册表统一保存）
    const groupedAssets = new Map<ProjectType, any[]>();

    for (const dto of dtos) {
      const assetId = crypto.randomUUID();
      const data = this.buildAssetData(dto);
      const base = {
        id: assetId,
        project_id: dto.project_id,
        member_id: memberId,
        asset_key: assetId,
        data,
        version: 1,
        edit_count: 0,
        last_editor_id: memberId,
        data_size: this.calcDataSize(data),
      };

      const type = projectTypeMap.get(dto.project_id);
      if (type && this.isInstantLike(type)) {
        // instant/generate 项目持久化 image_asset 行
        const repo = this.getInstantLikeRepo(type)!;
        const entity = repo.create({
          ...base,
          asset_type: 'image_asset',
          image_url: dto.original_url,
        } as any);
        if (!instantLikeAssets.has(type)) instantLikeAssets.set(type, []);
        instantLikeAssets.get(type)!.push(entity);
        continue;
      }
      const repo = type ? this.assetReposByType.get(type) : undefined;
      if (!repo) continue;
      const asset = repo.create({
        ...base,
        category: this.categoryForAssetType(dto.asset_type),
        episode_number: dto.episode_number ?? 0,
      });
      if (!groupedAssets.has(type!)) groupedAssets.set(type!, []);
      groupedAssets.get(type!)!.push(asset);
    }

    const saved: ImageAssetEntity[] = [];
    for (const [type, assets] of groupedAssets) {
      const repo = this.assetReposByType.get(type)!;
      saved.push(...(await repo.save(assets)));
    }
    // instant/generate 项目按各自 repo 持久化
    for (const [type, assets] of instantLikeAssets) {
      const repo = this.getInstantLikeRepo(type)!;
      saved.push(...(await repo.save(assets)));
    }
    return saved;
  }

  /**
   * 根据 URL 创建图片资产（供 AI 代理、上传等链路调用）
   */
  async createFromUrl(
    memberId: number,
    projectId: string,
    originalUrl: string,
    options: {
      episode_number?: number;
      asset_type: string;
      thumbnail_url?: string;
      source?: string;
      metadata?: Record<string, any>;
    },
  ): Promise<ImageAssetEntity> {
    const { type } = await this.resolveProject(memberId, projectId);
    const assetId = crypto.randomUUID();
    const data = {
      asset_type: options.asset_type,
      original_url: originalUrl,
      thumbnail_url: options.thumbnail_url ?? null,
      status: 'active',
      source: options.source ?? 'ai',
      metadata: options.metadata ?? {},
    };

    if (this.isInstantLike(type)) {
      // instant/generate 项目持久化 image_asset 行
      const repo = this.getInstantLikeRepo(type)!;
      const entity = repo.create({
        id: assetId,
        project_id: projectId,
        member_id: memberId,
        asset_type: 'image_asset',
        asset_key: assetId,
        image_url: originalUrl,
        data,
        version: 1,
        edit_count: 0,
        last_editor_id: memberId,
        data_size: this.calcDataSize(data),
      } as any);
      return repo.save(entity);
    }

    const repo = this.assetReposByType.get(type);
    if (!repo) {
      throw new NotFoundException(`不支持的项目类型: ${type}`);
    }
    const asset = repo.create({
      id: assetId,
      project_id: projectId,
      member_id: memberId,
      category: this.categoryForAssetType(options.asset_type),
      episode_number: options.episode_number ?? 0,
      asset_key: assetId,
      data,
      version: 1,
      edit_count: 0,
      last_editor_id: memberId,
      data_size: this.calcDataSize(data),
    });
    return repo.save(asset);
  }

  /**
   * 批量根据 assetId 解析为 URL
   */
  async resolveImageAssets(
    memberId: number,
    projectId: string,
    assetIds: string[],
  ): Promise<Record<string, ImageAssetResolved>> {
    const { type } = await this.resolveProject(memberId, projectId);

    if (!assetIds || assetIds.length === 0) return {};

    const result: Record<string, ImageAssetResolved> = {};

    if (this.isInstantLike(type)) {
      // instant/generate 项目：按 asset_key 解析（含 data.seedance 合规信息）
      const repo = this.getInstantLikeRepo(type)!;
      const instantAssets = await repo.find({
        where: {
          project_id: projectId,
          member_id: memberId,
          asset_key: In(assetIds),
        },
      });
      for (const asset of instantAssets) {
        result[asset.asset_key] = {
          url: asset.image_url || asset.data?.original_url || '',
          thumbnailUrl: asset.data?.thumbnail_url ?? undefined,
          status: asset.data?.status || 'active',
          assetType: asset.data?.asset_type || '',
          metadata: asset.data?.metadata,
          data: asset.data,
        };
      }
      return result;
    }

    const repo = this.assetReposByType.get(type);
    if (!repo) return result;
    const assets = await repo.find({
      where: {
        project_id: projectId,
        member_id: memberId,
        category: In(this.mediaCategories),
        asset_key: In(assetIds),
      },
    });
    for (const asset of assets) {
      result[asset.asset_key] = {
        url: asset.data?.original_url || '',
        thumbnailUrl: asset.data?.thumbnail_url ?? undefined,
        status: asset.data?.status || 'active',
        assetType: asset.data?.asset_type || '',
        metadata: asset.data?.metadata,
        data: asset.data,
      };
    }
    return result;
  }

  /**
   * 按 asset_key 查询单条图片资产（供「重新生成覆盖原地址」读取旧 URL 使用）。
   *
   * 仅 drama 项目有独立 image_asset 行；instant 项目图片直接存角色/场景行，
   * 无 image_asset 行 → 返回 null，由调用方回退新地址。
   * 注意：本表 deleted_at 是普通列（非 @DeleteDateColumn），须显式 IsNull() 排除软删。
   */
  async findByAssetKey(
    memberId: number,
    projectId: string,
    assetKey: string,
  ): Promise<CreatorDramaAssetEntity | null> {
    const { type } = await this.resolveProject(memberId, projectId);
    if (this.isInstantLike(type)) return null;

    const repo = this.assetReposByType.get(type);
    if (!repo) return null;
    return repo.findOne({
      where: {
        project_id: projectId,
        member_id: memberId,
        category: In(this.mediaCategories),
        asset_key: assetKey,
        deleted_at: IsNull(),
      },
    });
  }

  /**
   * 回写 image_asset 行的 original_url（仅在覆盖写入返回的新鲜 URL ≠ 旧 URL 时，
   * 即域名/前缀配置变更的罕见场景调用）。
   */
  async updateOriginalUrl(
    memberId: number,
    projectId: string,
    assetKey: string,
    newUrl: string,
  ): Promise<boolean> {
    const { type } = await this.resolveProject(memberId, projectId);
    if (this.isInstantLike(type)) return false;

    const repo = this.assetReposByType.get(type);
    if (!repo) return false;
    const asset = await repo.findOne({
      where: {
        project_id: projectId,
        member_id: memberId,
        category: In(this.mediaCategories),
        asset_key: assetKey,
        deleted_at: IsNull(),
      },
    });
    if (!asset) return false;

    const data = { ...(asset.data || {}), original_url: newUrl };
    asset.data = data;
    asset.data_size = this.calcDataSize(data);
    asset.edit_count = (asset.edit_count || 0) + 1;
    asset.last_editor_id = memberId;
    await repo.save(asset);
    return true;
  }

  /**
   * 按条件列出图片资产
   */
  async listImageAssets(
    memberId: number,
    projectId: string,
    filters: {
      episode_number?: number;
      asset_type?: string;
    } = {},
  ): Promise<ImageAssetEntity[]> {
    const { type } = await this.resolveProject(memberId, projectId);

    if (this.isInstantLike(type)) {
      // instant/generate 项目不通过 listImageAssets 列出（按 asset_key 引用）
      return [];
    }

    const where: any = {
      project_id: projectId,
      member_id: memberId,
      category: filters.asset_type
        ? this.categoryForAssetType(filters.asset_type)
        : 'image_asset',
      // 软删的行（deleted_at 非空）不应再出现在素材列表里——
      // 该表 deleted_at 是普通列（软删语义），不过滤的话「已删除的图片」
      // 仍会列出来，表现为删了还在（分集删除后的图片回收也依赖这个过滤生效）
      deleted_at: IsNull(),
    };
    if (filters.episode_number !== undefined)
      where.episode_number = filters.episode_number;
    if (filters.asset_type) {
      where.data = { asset_type: filters.asset_type };
    }

    const repo = this.assetReposByType.get(type);
    if (!repo) return [];
    return repo.find({
      where,
      order: { created_at: 'DESC' },
    });
  }

  /**
   * 通用：合并 patch 到 image_asset 行的 data（浅合并，顶层 key 覆盖）。
   *
   * 供厂商专属逻辑（如火山 Seedance 合规信息）写入自有 data key 使用，
   * 本方法不感知任何厂商 key。instant 项目不落 image_asset 行，直接返回。
   */
  async patchImageAssetData(
    memberId: number,
    projectId: string,
    assetKey: string,
    patch: Record<string, any>,
  ): Promise<boolean> {
    if (!patch || Object.keys(patch).length === 0) return false;

    const { type } = await this.resolveProject(memberId, projectId);

    // instant/generate 项目：合规信息（seedance 等）写入 asset 行 data，按 asset_key 定位
    if (this.isInstantLike(type)) {
      const repo = this.getInstantLikeRepo(type)!;
      let asset = await repo.findOne({
        where: {
          project_id: projectId,
          member_id: memberId,
          asset_key: assetKey,
        },
      });
      if (!asset) {
        // 兜底：合规检查触发时行可能尚未创建，自动创建空行以保证 seedance 有落脚处。
        // instant 推断 portrait/fullbody 类型；generate 用通用 image_asset
        const fallbackAssetType =
          type === 'instant'
            ? this.inferInstantAssetType(assetKey)
            : 'image_asset';
        if (!fallbackAssetType) {
          this.logger.warn(
            `[patchImageAssetData] 未找到 image_asset 行且无法推断类型: type=${type}, projectId=${projectId}, memberId=${memberId}, assetKey=${assetKey}`,
          );
          return false;
        }
        this.logger.log(
          `[patchImageAssetData] 行不存在，自动创建: type=${type}, projectId=${projectId}, memberId=${memberId}, assetKey=${assetKey}, assetType=${fallbackAssetType}`,
        );
        asset = repo.create({
          project_id: projectId,
          member_id: memberId,
          asset_type: fallbackAssetType,
          asset_key: assetKey,
          image_url: null,
          data: {},
          version: 1,
          edit_count: 0,
          last_editor_id: memberId,
          data_size: 0,
        } as any);
      }
      const data = { ...(asset.data || {}), ...patch };
      asset.data = data;
      asset.data_size = this.calcDataSize(data);
      asset.edit_count = (asset.edit_count || 0) + 1;
      asset.last_editor_id = memberId;
      await repo.save(asset);
      return true;
    }

    const repo = this.assetReposByType.get(type);
    if (!repo) {
      this.logger.warn(
        `[patchImageAssetData] 不支持的项目类型: type=${type}, assetKey=${assetKey}`,
      );
      return false;
    }
    let asset = await repo.findOne({
      where: {
        project_id: projectId,
        member_id: memberId,
        category: In(this.mediaCategories),
        asset_key: assetKey,
      },
    });
    if (!asset) {
      // 兜底：合规检查触发时 image_asset 行可能尚未创建，自动创建空行以保证 seedance 有落脚处
      this.logger.log(
        `[patchImageAssetData] 行不存在，自动创建: type=${type}, projectId=${projectId}, assetKey=${assetKey}`,
      );
      asset = repo.create({
        project_id: projectId,
        member_id: memberId,
        category: 'image_asset',
        asset_key: assetKey,
        data: {},
      } as any);
    }
    const data = { ...(asset.data || {}), ...patch };
    asset.data = data;
    asset.data_size = this.calcDataSize(data);
    asset.edit_count = (asset.edit_count || 0) + 1;
    asset.last_editor_id = memberId;
    await repo.save(asset);
    return true;
  }
}
