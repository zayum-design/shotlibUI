import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  DeleteDateColumn,
  Index,
} from 'typeorm';

/**
 * AI 创作 LLM 任务历史记录
 * 永久保存用户的所有生成任务（文本/图片/视频/音频）
 */
@Entity('creator_llm_tasks', { comment: 'AI生成任务记录' })
@Index('idx_llm_tasks_user_id', ['user_id'])
@Index('idx_llm_tasks_project', ['project_type', 'project_id'])
@Index('idx_llm_tasks_status', ['status'])
@Index('idx_llm_tasks_created_at', ['created_at'])
@Index('idx_llm_tasks_user_created', ['user_id', 'created_at'])
export class CreatorLlmTaskEntity {
  @PrimaryGeneratedColumn({ comment: 'ID' })
  id: number;

  @Column({ type: 'int', name: 'user_id', comment: '用户ID（sys_user.id）' })
  user_id: number;

  @Column({
    type: 'varchar',
    length: 50,
    name: 'project_type',
    comment: '项目类型: drama/music/mv/advertisement/novel',
  })
  project_type: string;

  @Column({
    type: 'uuid',
    name: 'project_id',
    comment: '项目ID',
    nullable: true,
  })
  project_id: string | null;

  @Column({
    type: 'varchar',
    length: 100,
    name: 'sub_id',
    comment: '子级ID: episode_id/scene_id/segment_id/shot_id',
    nullable: true,
  })
  sub_id: string | null;

  @Column({
    type: 'varchar',
    length: 100,
    name: 'task_type',
    comment: '任务类型: script-generate/character-avatar/episode-video 等',
  })
  task_type: string;

  @Column({
    type: 'varchar',
    length: 255,
    name: 'task_name',
    comment: '任务显示名称',
    nullable: true,
  })
  task_name: string | null;

  @Column({
    type: 'varchar',
    length: 20,
    name: 'status',
    comment: '状态: running/polling/completed/failed/cancelled',
    default: 'running',
  })
  status: 'running' | 'polling' | 'completed' | 'failed' | 'cancelled';

  @Column({
    type: 'text',
    name: 'prompt',
    comment: '生成提示词',
    nullable: true,
  })
  prompt: string | null;

  @Column({
    type: 'jsonb',
    name: 'request_data',
    comment: '请求参数JSON（模型、参考图、尺寸等）',
    nullable: true,
  })
  request_data: Record<string, unknown> | null;

  @Column({
    type: 'jsonb',
    name: 'response_data',
    comment: '返回结果JSON',
    nullable: true,
  })
  response_data: Record<string, unknown> | null;

  @Column({
    type: 'text',
    array: true,
    name: 'resource_urls',
    comment: '生成的资源URL数组（图片/视频/音频）',
    nullable: true,
  })
  resource_urls: string[] | null;

  @Column({
    type: 'text',
    name: 'error_message',
    comment: '失败时的错误信息',
    nullable: true,
  })
  error_message: string | null;

  @Column({
    type: 'varchar',
    length: 100,
    name: 'model_id',
    comment: '使用的模型ID',
    nullable: true,
  })
  model_id: string | null;

  @Column({
    type: 'int',
    name: 'credits_used',
    comment: '消耗的积分',
    default: 0,
  })
  credits_used: number;

  @Column({
    type: 'int',
    name: 'duration_ms',
    comment: '执行耗时（毫秒）',
    nullable: true,
  })
  duration_ms: number | null;

  @CreateDateColumn({
    type: 'timestamp',
    name: 'created_at',
    comment: '创建时间',
  })
  created_at: Date;

  @UpdateDateColumn({
    type: 'timestamp',
    name: 'updated_at',
    comment: '更新时间',
  })
  updated_at: Date;

  @Column({
    type: 'timestamp',
    name: 'completed_at',
    comment: '完成时间',
    nullable: true,
  })
  completed_at: Date | null;

  @DeleteDateColumn({
    type: 'timestamp',
    name: 'deleted_at',
    comment: '删除时间（软删除）',
    nullable: true,
  })
  deleted_at: Date | null;
}
