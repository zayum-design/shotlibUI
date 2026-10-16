import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  Unique,
} from 'typeorm';

@Entity('creator_drama_episodes', { comment: '短剧分集' })
@Unique(['project_id', 'episode_number'])
export class CreatorDramaEpisodeEntity {
  @PrimaryGeneratedColumn('uuid', { comment: '分集ID' })
  id: string;

  @Index()
  @Column({ type: 'uuid', name: 'project_id', comment: '项目ID' })
  project_id: string;

  @Index()
  @Column({ type: 'int', name: 'member_id', comment: '会员用户ID' })
  member_id: number;

  @Column({
    type: 'int',
    name: 'episode_number',
    comment: '分集序号(1,2,3...)',
  })
  episode_number: number;

  @Column({ type: 'varchar', length: 255, nullable: true, comment: '分集标题' })
  title: string;

  @Index()
  @Column({
    type: 'varchar',
    length: 20,
    default: 'draft',
    comment: '状态: draft/generating/completed/failed',
  })
  status: string;

  // 注：剧本(script)已迁移到 creator_drama_project_assets(category='script')，
  // 不再存储在分集元数据表中，避免分集元数据臃肿。
  // 历史数据迁移：见 migration 1781100000000-DropDramaEpisodesScript.ts

  @Column({ type: 'int', default: 0, comment: '时长(秒)' })
  duration: number;

  @Column({
    type: 'varchar',
    length: 500,
    nullable: true,
    name: 'cover_url',
    comment: '分集封面URL',
  })
  cover_url: string;

  @Column({
    type: 'int',
    default: 0,
    name: 'scene_count',
    comment: '片段数量缓存',
  })
  scene_count: number;

  @Column({
    type: 'varchar',
    length: 100,
    nullable: true,
    name: 'generation_job_id',
    comment: '关联AI生成任务ID',
  })
  generation_job_id: string;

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
}
