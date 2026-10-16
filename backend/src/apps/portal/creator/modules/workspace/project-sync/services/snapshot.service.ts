import {
  Injectable,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CreatorProjectSnapshotEntity } from '../entities/creator-project-snapshot.entity';
import { CreatorProjectDataEntity } from '../entities/creator-project-data.entity';
import { CreatorEpisodeDataEntity } from '../entities/creator-episode-data.entity';
import { CreatorProjectEntity } from '../entities/creator-project.entity';
import { CreateSnapshotDto } from '../dto/snapshot.dto';
import { ProjectSyncCacheService } from '../project-sync.cache.service';

/**
 * 快照管理服务
 * 处理项目快照的创建、查询和恢复
 */
@Injectable()
export class SnapshotService {
  constructor(
    @InjectRepository(CreatorProjectSnapshotEntity)
    private snapshotRepo: Repository<CreatorProjectSnapshotEntity>,
    @InjectRepository(CreatorProjectDataEntity)
    private projectDataRepo: Repository<CreatorProjectDataEntity>,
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

  /**
   * 项目归属校验（安全修复：快照读/写/恢复均须校验，防跨用户篡改他人分集数据）
   */
  private async verifyOwnership(
    memberId: number,
    projectId: string,
  ): Promise<void> {
    const project = await this.projectRepo.findOne({
      where: { id: projectId },
      select: ['id', 'member_id'],
    });
    if (!project) throw new NotFoundException('项目不存在');
    if (project.member_id !== memberId) {
      throw new ForbiddenException('无权操作此项目');
    }
  }

  async getSnapshots(
    memberId: number,
    projectId: string,
    options?: { scope?: string; episode_id?: string; limit?: number },
  ): Promise<CreatorProjectSnapshotEntity[]> {
    await this.verifyOwnership(memberId, projectId);

    // 尝试缓存
    const cached = await this.cacheService.getSnapshotList(projectId);
    if (cached && !options?.scope && !options?.episode_id) {
      return cached;
    }

    const query = this.snapshotRepo
      .createQueryBuilder('s')
      .where('s.project_id = :projectId', { projectId })
      .orderBy('s.created_at', 'DESC');

    if (options?.scope) {
      query.andWhere('s.scope = :scope', { scope: options.scope });
    }
    if (options?.episode_id) {
      query.andWhere('s.episode_id = :episode_id', {
        episode_id: options.episode_id,
      });
    }
    if (options?.limit) {
      query.take(options.limit);
    }

    const result = await query.getMany();

    // 写入缓存（仅无过滤条件时）
    if (!options?.scope && !options?.episode_id) {
      await this.cacheService.setSnapshotList(projectId, result);
    }

    return result;
  }

  async createSnapshot(
    memberId: number,
    projectId: string,
    dto: CreateSnapshotDto,
  ): Promise<CreatorProjectSnapshotEntity> {
    await this.verifyOwnership(memberId, projectId);

    const snapshot = this.snapshotRepo.create({
      project_id: projectId,
      member_id: memberId,
      snapshot_type: dto.snapshot_type || 'manual',
      scope: dto.scope || 'project',
      episode_id: dto.episode_id,
      data: dto.data,
      version: dto.version,
      description: dto.description,
    });

    const result = await this.snapshotRepo.save(snapshot);

    // 失效快照列表缓存
    await this.cacheService.invalidateSnapshotList(projectId);

    return result;
  }

  async restoreSnapshot(
    memberId: number,
    snapshotId: string,
  ): Promise<{ scope: string; restored: boolean }> {
    const snapshot = await this.snapshotRepo.findOne({
      where: { id: snapshotId },
    });
    if (!snapshot) throw new NotFoundException('快照不存在');

    // 安全修复：恢复前校验快照所属项目的归属（含快照创建者与当前操作者一致性）
    await this.verifyOwnership(memberId, snapshot.project_id);
    if (snapshot.member_id !== memberId) {
      throw new ForbiddenException('无权恢复此快照');
    }

    if (snapshot.scope === 'episode' && snapshot.episode_id) {
      // 恢复分集数据
      const episodeData = await this.episodeDataRepo.findOne({
        where: { episode_id: snapshot.episode_id },
      });
      if (!episodeData) throw new NotFoundException('分集数据不存在');

      const currentVersion = episodeData.version;
      await this.episodeDataRepo.update(
        { id: episodeData.id, version: currentVersion },
        {
          data: snapshot.data,
          version: currentVersion + 1,
          edit_count: episodeData.edit_count + 1,
          last_editor_id: memberId,
          data_size: this.calcDataSize(snapshot.data),
          updated_at: new Date(),
        },
      );

      // 失效相关缓存
      await this.cacheService.invalidateEpisodeData(snapshot.episode_id);
      await this.cacheService.invalidateProjectData(snapshot.project_id);

      return { scope: 'episode', restored: true };
    }

    // 恢复项目全局数据
    const projectData = await this.projectDataRepo.findOne({
      where: { project_id: snapshot.project_id },
    });
    if (!projectData) throw new NotFoundException('项目数据不存在');

    const currentVersion = projectData.version;
    await this.projectDataRepo.update(
      { id: projectData.id, version: currentVersion },
      {
        data: snapshot.data,
        version: currentVersion + 1,
        edit_count: projectData.edit_count + 1,
        last_editor_id: memberId,
        data_size: this.calcDataSize(snapshot.data),
        updated_at: new Date(),
      },
    );

    // 失效相关缓存
    await this.cacheService.invalidateProjectData(snapshot.project_id);

    return { scope: 'project', restored: true };
  }
}
