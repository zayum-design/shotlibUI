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

    // 如果状态变为 completed/failed/cancelled，记录完成时间
    if (['completed', 'failed', 'cancelled'].includes(dto.status || '')) {
      updateData.completed_at = new Date();
    }

    await this.taskRepo.update(taskId, updateData as any);
    return this.taskRepo.findOne({
      where: { id: taskId },
    }) as Promise<CreatorLlmTaskEntity>;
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
