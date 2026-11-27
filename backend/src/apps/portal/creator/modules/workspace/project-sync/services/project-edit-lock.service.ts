import {
  HttpException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CreatorProjectEditLockEntity } from '../entities/creator-project-edit-lock.entity';

/** 423 + 业务码：项目正被 skill 独占编辑 */
export const PROJECT_EDIT_LOCKED_CODE = 'PROJECT_EDIT_LOCKED';

/**
 * 项目创作锁(Skill 独占编辑)
 *
 * - skill 经 agent 票据调用 acquire 后持锁；网页/pilot 的写入请求一律 423，
 *   避免两端旧快照把 skill 的创作内容反向覆盖。
 * - 锁带 TTL(expires_at)，skill 进程崩溃也不会永久锁死；每次 agent 写入自动续期。
 * - 放行条件：无锁，或「持锁会员本人 + agent 票据」。网页票据即便同一会员也被拒绝。
 */
@Injectable()
export class ProjectEditLockService {
  private readonly logger = new Logger(ProjectEditLockService.name);

  constructor(
    @InjectRepository(CreatorProjectEditLockEntity)
    private readonly repo: Repository<CreatorProjectEditLockEntity>,
  ) {}

  /** 锁时长(小时)；skill 单集可达数小时，默认 24h，env 可覆盖 */
  private get ttlMs(): number {
    const hours = Number(process.env.SKILL_EDIT_LOCK_TTL_HOURS ?? 24);
    return (Number.isFinite(hours) && hours > 0 ? hours : 24) * 3600_000;
  }

  private lockedError(expiresAt: Date): HttpException {
    return new HttpException(
      {
        statusCode: 423,
        code: PROJECT_EDIT_LOCKED_CODE,
        message: `项目正在由 Skill 创作中（锁定至 ${expiresAt.toISOString()}），暂时只读；请等待 Skill 完成后再编辑`,
      },
      423,
    );
  }

  /** 读取未过期的锁；顺带清理过期行 */
  private async findActive(
    projectId: string,
  ): Promise<CreatorProjectEditLockEntity | null> {
    const row = await this.repo.findOne({ where: { project_id: projectId } });
    if (!row) return null;
    if (row.expires_at.getTime() <= Date.now()) {
      await this.repo.delete({ project_id: projectId });
      return null;
    }
    return row;
  }

  /** skill 加锁(同一会员重复 acquire 视为续期；他人持锁未到期则 423) */
  async acquire(projectId: string, memberId: number) {
    const active = await this.findActive(projectId);
    if (active && active.member_id !== memberId) {
      throw this.lockedError(active.expires_at);
    }
    const expiresAt = new Date(Date.now() + this.ttlMs);
    await this.repo.upsert(
      this.repo.create({
        project_id: projectId,
        member_id: memberId,
        expires_at: expiresAt,
      }),
      { conflictPaths: ['project_id'] },
    );
    this.logger.log(
      `[ProjectEditLock] 会员 ${memberId} 锁定项目 ${projectId} 至 ${expiresAt.toISOString()}`,
    );
    return { locked: true, expiresAt: expiresAt.getTime() };
  }

  /** skill 解锁(仅持锁会员本人可解) */
  async release(projectId: string, memberId: number) {
    const active = await this.findActive(projectId);
    if (active && active.member_id !== memberId) {
      throw this.lockedError(active.expires_at);
    }
    await this.repo.delete({ project_id: projectId });
    this.logger.log(`[ProjectEditLock] 会员 ${memberId} 释放项目 ${projectId}`);
    return { locked: false };
  }

  /** skill 续期(仅持锁会员本人) */
  async renew(projectId: string, memberId: number) {
    const active = await this.findActive(projectId);
    if (!active) return { locked: false };
    if (active.member_id !== memberId) throw this.lockedError(active.expires_at);
    const expiresAt = new Date(Date.now() + this.ttlMs);
    await this.repo.update(
      { project_id: projectId },
      { expires_at: expiresAt },
    );
    return { locked: true, expiresAt: expiresAt.getTime() };
  }

  /** 供网页/pilot 查询只读状态(不暴露持锁人信息) */
  async getStatus(projectId: string) {
    const active = await this.findActive(projectId);
    return active
      ? { locked: true, expiresAt: active.expires_at.getTime() }
      : { locked: false, expiresAt: null };
  }

  /** 写接口准入：被锁项目仅放行「持锁会员 + agent 票据」 */
  async assertWritable(
    projectId: string,
    memberId: number,
    viaAgent: boolean,
  ): Promise<void> {
    const active = await this.findActive(projectId);
    if (!active) return;
    if (active.member_id === memberId && viaAgent) {
      // agent 每次写入顺带续期，长跑任务不会因为 TTL 到期突然失去写权限
      await this.repo.update(
        { project_id: projectId, member_id: memberId },
        { expires_at: new Date(Date.now() + this.ttlMs) },
      );
      return;
    }
    throw this.lockedError(active.expires_at);
  }
}
