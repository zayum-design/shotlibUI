import {
  Injectable,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, IsNull } from 'typeorm';
import { CreatorLlmTaskEntity } from './entities/creator-llm-task.entity';
import { CreateLlmTaskDto } from './dto/create-llm-task.dto';
import { UpdateLlmTaskDto } from './dto/update-llm-task.dto';
import { QueryLlmTaskDto } from './dto/query-llm-task.dto';

@Injectable()
export class CreatorLlmTaskService {
  constructor(
    @InjectRepository(CreatorLlmTaskEntity)
    private readonly taskRepo: Repository<CreatorLlmTaskEntity>,
  ) {}

  async create(
    userId: number,
    dto: CreateLlmTaskDto,
  ): Promise<CreatorLlmTaskEntity> {
    const task = this.taskRepo.create({
      user_id: userId,
      ...dto,
      // task_name 列为 varchar(255)，前端可能把整段文本拼进名称，超长截断避免插入报错
      task_name: dto.task_name ? dto.task_name.slice(0, 255) : dto.task_name,
    });
    return this.taskRepo.save(task);
  }

  async update(
    userId: number,
    taskId: number,
    dto: UpdateLlmTaskDto,
  ): Promise<CreatorLlmTaskEntity> {
    const task = await this.findOneOrFail(userId, taskId);

    const updateData: Partial<CreatorLlmTaskEntity> = { ...dto };

    // request_data **合并**而不是整体覆盖：
    // 前端常只回写局部字段（如绑定队列 jobId、远端 taskId），
    // 整体覆盖会把已落库的其它字段（prompt / episodeId / subId…）冲掉，
    // 导致刷新后恢复逻辑拿不到必要信息。合并对"整体回写"的存量调用无差别。
    if (dto.request_data) {
      updateData.request_data = {
        ...(task.request_data || {}),
        ...dto.request_data,
      };
    }

    // 如果状态变为 completed/failed/cancelled，记录完成时间
    if (['completed', 'failed', 'cancelled'].includes(dto.status || '')) {
      updateData.completed_at = new Date();
    }

    await this.taskRepo.update(taskId, updateData as any);
    return this.taskRepo.findOne({
      where: { id: taskId },
    }) as Promise<CreatorLlmTaskEntity>;
  }

  /**
   * 按 id 查单条任务（前端轮询兜底用）
   *
   * 为什么需要：队列 job（Bull）被清理后，前端轮询 /queue/job/:id 会拿到 404，
   * 音乐弹窗就会一直 loading。任务行是可靠的数据源（前端提交时已落库），
   * 轮询 404 时改查行，就能拿到终态与产物。
   */
  async findOneById(userId: number, taskId: number): Promise<CreatorLlmTaskEntity> {
    return this.findOneOrFail(userId, taskId);
  }

  /**
   * 按队列 jobId 完成音乐任务行（worker 侧调用）
   *
   * 为什么需要（2026-11-21）：任务的产物此前**只存在 Bull job 的返回值**里，
   * Bull job 被清理（removeOnComplete / Redis 抖动）后前端永远拿不到结果
   * → 音乐弹窗卡在 loading。worker 完成时把结果写回任务行，
   * 前端刷新或 404 兜底都能从行里取到产物。
   *
   * 关联键：前端提交后会把队列 jobId 回写进行的 request_data（attachJobId）。
   *
   * 幂等性（2026-11-23 修复）：白名单里**必须包含 'failed'**。
   *   Bull 全局 defaultJobOptions.attempts=3 → 任务第 1 次失败时行会被写成 'failed'，
   *   第 2/3 次重试成功后如果只认 running/polling/pending/queued 就**查不到这行**
   *   → 产物永远写不回任务行（前端刷新后只能看到「失败」，真实产物丢失）。
   *   同时过滤软删行（deleted_at IS NULL），避免把用户已删除的任务复活。
   */
  async completeByJobId(
    jobId: string,
    payload: {
      responseData?: Record<string, unknown>;
      resourceUrls?: string[];
      durationMs?: number;
      errorMessage?: string;
      /** 远端任务 ID（ComfyUI prompt_id）：一并写进 request_data，
       *  刷新后即使队列记录已消失，也能凭它反查 ComfyUI 产物 */
      remoteTaskId?: string;
    },
  ): Promise<boolean> {
    const row = await this.taskRepo
      .createQueryBuilder('t')
      .where(`t.request_data->>'jobId' = :jobId`, { jobId })
      .andWhere(`t.status IN (:...statuses)`, {
        // 'failed' 也允许覆盖：Bull 重试成功后要把 failed 的行改回 completed 并写入产物
        statuses: ['running', 'polling', 'pending', 'queued', 'failed'],
      })
      // 软删行不复活：用户删掉的任务不该被队列回写重新「点亮」
      .andWhere(`t.deleted_at IS NULL`)
      .orderBy('t.id', 'DESC')
      .getOne();
    if (!row) return false;
    const updateData: Partial<CreatorLlmTaskEntity> = {
      status: payload.errorMessage ? 'failed' : 'completed',
      error_message: payload.errorMessage || null,
      completed_at: new Date(),
    };
    if (payload.responseData) {
      updateData.response_data = payload.responseData;
    }
    if (payload.resourceUrls && payload.resourceUrls.length > 0) {
      updateData.resource_urls = payload.resourceUrls;
    }
    if (payload.durationMs !== undefined) {
      updateData.duration_ms = payload.durationMs;
    }
    if (payload.remoteTaskId) {
      updateData.request_data = {
        ...(row.request_data || {}),
        remoteTaskId: payload.remoteTaskId,
      };
    }
    await this.taskRepo.update(row.id, updateData as any);
    return true;
  }

  async findAll(
    userId: number,
    query: QueryLlmTaskDto,
  ): Promise<{ items: CreatorLlmTaskEntity[]; total: number }> {
    const {
      project_type,
      project_id,
      status,
      task_type,
      page = 1,
      limit = 50,
    } = query;

    const qb = this.taskRepo
      .createQueryBuilder('t')
      .where('t.user_id = :userId', { userId })
      .andWhere('t.deleted_at IS NULL')
      .orderBy('t.created_at', 'DESC');

    if (project_type) {
      qb.andWhere('t.project_type = :project_type', { project_type });
    }
    if (project_id) {
      qb.andWhere('t.project_id = :project_id', { project_id });
    }
    if (status) {
      qb.andWhere('t.status = :status', { status });
    }
    if (task_type) {
      qb.andWhere('t.task_type = :task_type', { task_type });
    }

    const [items, total] = await qb
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    return { items, total };
  }

  async remove(userId: number, taskId: number): Promise<void> {
    const task = await this.findOneOrFail(userId, taskId);
    await this.taskRepo.softDelete(task.id);
  }

  async removeCompleted(userId: number): Promise<void> {
    await this.taskRepo.softDelete({
      user_id: userId,
      status: 'completed',
    });
  }

  async removeAll(userId: number): Promise<void> {
    await this.taskRepo.softDelete({ user_id: userId });
  }

  /**
   * 查询用户指定 sub_id 和 task_type 的 running/polling 状态任务（防重复提交用）
   */
  async findRunningTaskBySubId(
    userId: number,
    subId: string,
    taskType: string,
  ): Promise<CreatorLlmTaskEntity | null> {
    return this.taskRepo.findOne({
      where: {
        user_id: userId,
        sub_id: subId,
        task_type: taskType,
        status: In(['running', 'polling']),
        deleted_at: IsNull(),
      },
      order: { created_at: 'DESC' },
    });
  }

  private async findOneOrFail(
    userId: number,
    taskId: number,
  ): Promise<CreatorLlmTaskEntity> {
    const task = await this.taskRepo.findOne({ where: { id: taskId } });
    if (!task) {
      throw new NotFoundException('任务记录不存在');
    }
    if (task.user_id !== userId) {
      throw new ForbiddenException('无权操作此任务记录');
    }
    return task;
  }
}
