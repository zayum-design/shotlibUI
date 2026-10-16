import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  Unique,
} from 'typeorm';

@Entity('creator_instant_segments', { comment: '即时创作短剧片段' })
@Unique(['project_id', 'segment_number'])
export class CreatorInstantSegmentEntity {
  @PrimaryGeneratedColumn('uuid', { comment: '片段ID' })
  id: string;

  @Index()
  @Column({ type: 'uuid', name: 'project_id', comment: '项目ID' })
  project_id: string;

  @Index()
  @Column({ type: 'int', name: 'member_id', comment: '会员用户ID' })
  member_id: number;

  @Column({
    type: 'int',
    name: 'segment_number',
    comment: '片段序号(1,2,3...)',
  })
  segment_number: number;

  @Column({ type: 'varchar', length: 255, nullable: true, comment: '片段名称' })
  name: string;

  @Index()
  @Column({
    type: 'varchar',
    length: 20,
    default: 'draft',
    comment: '状态: draft/generating/completed/failed',
  })
  status: string;

  @Column({ type: 'int', default: 0, comment: '时长(秒)' })
  duration: number;

  @Column({
    type: 'varchar',
    length: 500,
    nullable: true,
    name: 'cover_url',
    comment: '片段封面URL',
  })
  cover_url: string;

  @Column({
    type: 'int',
    default: 0,
    name: 'scene_count',
    comment: '场景数量缓存',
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
