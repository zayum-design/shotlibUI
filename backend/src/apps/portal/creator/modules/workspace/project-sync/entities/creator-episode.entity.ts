import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';

@Entity('creator_drama_scenes', { comment: '短剧场景' })
export class CreatorEpisodeEntity {
  @PrimaryGeneratedColumn('uuid', { comment: '分集ID' })
  id: string;

  @Index()
  @Column({
    type: 'uuid',
    name: 'episode_id',
    nullable: true,
    comment: '所属分集ID',
  })
  episode_id: string | null;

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

  @Column({ type: 'text', nullable: true, comment: '分集剧本' })
  script: string;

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
