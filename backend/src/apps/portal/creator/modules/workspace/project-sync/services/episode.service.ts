import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CreatorEpisodeEntity } from '../entities/creator-episode.entity';
import { CreatorEpisodeDataEntity } from '../entities/creator-episode-data.entity';
import { CreatorProjectEntity } from '../entities/creator-project.entity';
import {
  CreateEpisodeDto,
  UpdateEpisodeDto,
  SaveEpisodeDataDto,
  BulkSaveEpisodesDto,
  ReorderEpisodesDto,
} from '../dto/episode.dto';
import { ProjectSyncCacheService } from '../project-sync.cache.service';

/**
 * 普通分集服务
 * 处理普通项目分集的 CRUD 与数据管理
 */
@Injectable()
export class EpisodeService {
  constructor(
    @InjectRepository(CreatorEpisodeEntity)
    private episodeRepo: Repository<CreatorEpisodeEntity>,
    @InjectRepository(CreatorEpisodeDataEntity)
    private episodeDataRepo: Repository<CreatorEpisodeDataEntity>,
    @InjectRepository(CreatorProjectEntity)
    private projectRepo: Repository<CreatorProjectEntity>,
    private cacheService: ProjectSyncCacheService,
  ) {}

  private calcDataSize(data: Record<string, any>): number {
    try {
      return Buffer.byteLength(JSON.stringify(data), 'utf8');
    } catch {
      return 0;
    }
  }

  private async verifyEpisodeOwnership(
    memberId: number,
    episodeId: string,
  ): Promise<{ episode: CreatorEpisodeEntity; project: CreatorProjectEntity }> {
    const episode = await this.episodeRepo.findOne({
      where: { id: episodeId },
    });
    if (!episode) throw new NotFoundException('分集不存在');

    const project = await this.projectRepo.findOne({
      where: { id: episode.project_id },
    });
    if (!project) throw new NotFoundException('项目不存在');
    if (project.member_id !== memberId)
      throw new ForbiddenException('无权操作此项目');

    return { episode, project };
  }

  // ========== Episode Data ==========

  async getEpisodeData(
    memberId: number,
    episodeId: string,
  ): Promise<{
    episode: CreatorEpisodeEntity;
    episodeData: CreatorEpisodeDataEntity | null;
  }> {
    const { episode } = await this.verifyEpisodeOwnership(memberId, episodeId);

    const episodeData = await this.episodeDataRepo.findOne({
      where: { episode_id: episodeId },
    });

    // 尝试按版本缓存
    if (episodeData) {
      const cached = await this.cacheService.getEpisodeData(
        episodeId,
        episodeData.version,
      );
      if (cached && cached.episodeData) {
        return { episode, episodeData: cached.episodeData };
      }
      // 写入缓存
      await this.cacheService.setEpisodeData(episodeId, episodeData.version, {
        episodeData,
      });
    }

    return { episode, episodeData };
  }

  // ========== Episodes CRUD ==========

  async createEpisode(
    memberId: number,
    projectId: string,
    dto: CreateEpisodeDto,
  ): Promise<CreatorEpisodeEntity> {
    const project = await this.projectRepo.findOne({
      where: { id: projectId },
    });
    if (!project) throw new NotFoundException('项目不存在');
    if (project.member_id !== memberId)
      throw new ForbiddenException('无权操作此项目');

    return this.projectRepo.manager.transaction(async (manager) => {
      // 1. 创建分集元数据
      const episode = manager.create(CreatorEpisodeEntity, {
        project_id: projectId,
        member_id: memberId,
        episode_number: dto.episode_number,
        title: dto.title,
        script: dto.script,
        duration: dto.duration || 0,
        cover_url: dto.cover_url,
        status: 'draft',
      });
      const savedEpisode = await manager.save(episode);

      // 2. 初始化分集数据
      const episodeData = manager.create(CreatorEpisodeDataEntity, {
        episode_id: savedEpisode.id,
        project_id: projectId,
        member_id: memberId,
        data: {},
        version: 1,
        edit_count: 0,
        data_size: 0,
      });
      await manager.save(episodeData);

      // 3. 更新项目分集计数
      project.episode_count = (project.episode_count || 0) + 1;
      project.updated_at = new Date();
      await manager.save(project);

      return savedEpisode;
    });
  }

  async updateEpisode(
    memberId: number,
    episodeId: string,
    dto: UpdateEpisodeDto,
  ): Promise<CreatorEpisodeEntity> {
    const { episode } = await this.verifyEpisodeOwnership(memberId, episodeId);

    Object.assign(episode, dto);
    episode.updated_at = new Date();
    return this.episodeRepo.save(episode);
  }

  async saveEpisodeData(
    memberId: number,
    episodeId: string,
    dto: SaveEpisodeDataDto,
  ): Promise<CreatorEpisodeDataEntity> {
    const { episode } = await this.verifyEpisodeOwnership(memberId, episodeId);

    const record = await this.episodeDataRepo.findOne({
      where: { episode_id: episodeId },
    });

    const dataSize = this.calcDataSize(dto.data);

    let result: CreatorEpisodeDataEntity;

    if (record) {
      // 乐观锁更新
      const currentVersion = record.version;
      const updateResult = await this.episodeDataRepo.update(
        { id: record.id, version: currentVersion },
        {
          data: dto.data,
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

      // 同时更新分集元数据的 updated_at
      episode.updated_at = new Date();
      await this.episodeRepo.save(episode);

      result = {
        ...record,
        data: dto.data,
        version: currentVersion + 1,
        edit_count: record.edit_count + 1,
        last_editor_id: memberId,
        data_size: dataSize,
        updated_at: new Date(),
      } as CreatorEpisodeDataEntity;
    } else {
      // 新建记录（理论上不应走到这里，因为 createEpisode 时已初始化）
      const newRecord = this.episodeDataRepo.create({
        episode_id: episodeId,
        project_id: episode.project_id,
        member_id: memberId,
        data: dto.data,
        version: 1,
        edit_count: 1,
        last_editor_id: memberId,
        data_size: dataSize,
      });

      episode.updated_at = new Date();
      await this.episodeRepo.save(episode);

      result = await this.episodeDataRepo.save(newRecord);
    }

    // 失效旧版本缓存，写入新版本缓存
    await this.cacheService.invalidateEpisodeData(episodeId);
    await this.cacheService.setEpisodeData(episodeId, result.version, {
      episodeData: result,
    });
    await this.cacheService.invalidateProjectData(episode.project_id);

    return result;
  }

  async bulkSaveEpisodes(
    memberId: number,
    projectId: string,
    dto: BulkSaveEpisodesDto,
  ): Promise<{
    success: number;
    conflicts: number;
    results: CreatorEpisodeDataEntity[];
  }> {
    const project = await this.projectRepo.findOne({
      where: { id: projectId },
    });
    if (!project) throw new NotFoundException('项目不存在');
    if (project.member_id !== memberId)
      throw new ForbiddenException('无权操作此项目');

    return this.projectRepo.manager.transaction(async (manager) => {
      let success = 0;
      let conflicts = 0;
      const results: CreatorEpisodeDataEntity[] = [];

      for (const item of dto.episodes) {
        const record = await manager.findOne(CreatorEpisodeDataEntity, {
          where: {
            episode_id: item.episode_id,
            project_id: projectId,
            member_id: memberId,
          },
        });

        if (!record) {
          conflicts++;
          continue;
        }

        const currentVersion = record.version;
        const dataSize = this.calcDataSize(item.data);

        const updateResult = await manager.update(
          CreatorEpisodeDataEntity,
          { id: record.id, version: currentVersion },
          {
            data: item.data,
            version: currentVersion + 1,
            edit_count: record.edit_count + 1,
            last_editor_id: memberId,
            data_size: dataSize,
            updated_at: new Date(),
          },
        );

        if (updateResult.affected === 0) {
          conflicts++;
          continue;
        }

        success++;
        results.push({
          ...record,
          data: item.data,
          version: currentVersion + 1,
          edit_count: record.edit_count + 1,
          last_editor_id: memberId,
          data_size: dataSize,
          updated_at: new Date(),
        } as CreatorEpisodeDataEntity);

        // 更新分集元数据 updated_at
        await manager.update(
          CreatorEpisodeEntity,
          { id: item.episode_id },
          { updated_at: new Date() },
        );
      }

      return { success, conflicts, results };
    });
  }

  async deleteEpisode(memberId: number, episodeId: string): Promise<void> {
    const { episode, project } = await this.verifyEpisodeOwnership(
      memberId,
      episodeId,
    );

    await this.projectRepo.manager.transaction(async (manager) => {
      // 1. 删除分集数据和元数据（级联会处理，但显式删除更可控）
      await manager.delete(CreatorEpisodeDataEntity, { episode_id: episodeId });
      await manager.delete(CreatorEpisodeEntity, { id: episodeId });

      // 2. 更新项目分集计数
      project.episode_count = Math.max((project.episode_count || 0) - 1, 0);
      project.updated_at = new Date();
      await manager.save(project);
    });
  }

  async reorderEpisodes(
    memberId: number,
    projectId: string,
    dto: ReorderEpisodesDto,
  ): Promise<void> {
    const project = await this.projectRepo.findOne({
      where: { id: projectId },
    });
    if (!project) throw new NotFoundException('项目不存在');
    if (project.member_id !== memberId)
      throw new ForbiddenException('无权操作此项目');

    await this.projectRepo.manager.transaction(async (manager) => {
      // scene 的 episode_number 即数组位置（0 基），与 syncScenesFromEpisodeData 落库键一致
      for (let i = 0; i < dto.episode_ids.length; i++) {
        await manager.update(
          CreatorEpisodeEntity,
          {
            id: dto.episode_ids[i],
            project_id: projectId,
            member_id: memberId,
          },
          { episode_number: i, updated_at: new Date() },
        );
      }
    });
  }
}
