import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ProjectEditLockService } from '../services/project-edit-lock.service';
import { CreatorDramaEpisodeEntity } from '../entities/creator-drama-episode.entity';
import { CreatorEpisodeEntity } from '../entities/creator-episode.entity';
import { CreatorProjectSnapshotEntity } from '../entities/creator-project-snapshot.entity';

/**
 * 项目创作锁守卫：拦截「会覆盖项目内容」的写请求。
 *
 * 挂在 ProjectSync 各写接口所在 Controller 上；GET 与其他模块的生成类接口不受影响。
 * projectId 来源优先级：URL 中的 :id → 分集/快照 id 反查 → body.project_id。
 * 鉴权守卫已先写入 request.user，via=agent 的 skill 票据在锁内仍可写。
 */
@Injectable()
export class ProjectEditLockGuard implements CanActivate {
  private readonly logger = new Logger(ProjectEditLockGuard.name);

  constructor(
    private readonly locks: ProjectEditLockService,
    @InjectRepository(CreatorDramaEpisodeEntity)
    private readonly dramaEpisodes: Repository<CreatorDramaEpisodeEntity>,
    @InjectRepository(CreatorEpisodeEntity)
    private readonly episodes: Repository<CreatorEpisodeEntity>,
    @InjectRepository(CreatorProjectSnapshotEntity)
    private readonly snapshots: Repository<CreatorProjectSnapshotEntity>,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return true;

    const user = req.user as { id?: number; via?: string } | undefined;
    if (typeof user?.id !== 'number') return true;

    const projectId = await this.resolveProjectId(req);
    if (!projectId) return true;

    try {
      await this.locks.assertWritable(projectId, user.id, user.via === 'agent');
    } catch (error: any) {
      this.logger.warn(
        `[ProjectEditLock] 拦截 ${req.method} ${req.url} uid=${user.id} project=${projectId}: ${error?.message}`,
      );
      throw error;
    }
    return true;
  }

  private async resolveProjectId(req: any): Promise<string | null> {
    const routePath: string = req.route?.path ?? '';
    const id: string | undefined =
      typeof req.params?.id === 'string' ? req.params.id : undefined;

    // 快照恢复：:id 是 snapshotId，反查其 project_id
    if (routePath.includes('/snapshots/:id/restore') && id) {
      const row = await this.snapshots.findOne({ where: { id } });
      return row?.project_id ?? null;
    }

    // 项目维度路由：/projects/:id/... 的 :id 即 projectId
    if (routePath.includes('/projects/:id')) return id ?? null;

    // 短剧分集维度路由：/drama/episodes/:id/... 的 :id 是 episodeId
    if (routePath.includes('/drama/episodes/:id') && id) {
      const row = await this.dramaEpisodes.findOne({ where: { id } });
      return row?.project_id ?? null;
    }

    // 旧版分集维度路由：/episodes/:id/... 的 :id 是 episodeId
    if (/\/episodes\/:id(\/|$)/.test(routePath) && id) {
      const row = await this.episodes.findOne({ where: { id } });
      return row?.project_id ?? null;
    }

    // 批量类接口在 body 里带 project_id
    if (typeof req.body?.project_id === 'string') return req.body.project_id;

    return null;
  }
}
