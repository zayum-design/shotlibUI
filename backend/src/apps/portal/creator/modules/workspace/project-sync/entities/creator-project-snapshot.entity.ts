import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from 'typeorm';

@Entity('creator_drama_project_snapshots', { comment: '短剧项目快照' })
export class CreatorProjectSnapshotEntity {
  @PrimaryGeneratedColumn('uuid', { comment: '快照ID' })
  id: string;

  @Index()
  @Column({ type: 'uuid', name: 'project_id', comment: '项目ID' })
  project_id: string;

  @Column({ type: 'int', name: 'member_id', comment: '会员用户ID' })
  member_id: number;

  @Column({
    type: 'varchar',
    length: 20,
    default: 'auto',
    name: 'snapshot_type',
    comment: '快照类型: auto/manual',
  })
  snapshot_type: string;

  @Column({
    type: 'varchar',
    length: 20,
    default: 'project',
    comment: '作用域: project/episode',
  })
  scope: string;

  @Column({
    type: 'uuid',
    nullable: true,
    name: 'episode_id',
    comment: '分集ID(分集级快照时)',
  })
  episode_id: string;

  @Column({ type: 'json', comment: '快照数据' })
  data: Record<string, any>;

  @Column({ type: 'int', nullable: true, comment: '当时的版本号' })
  version: number;

  @Column({ type: 'varchar', length: 255, nullable: true, comment: '快照描述' })
  description: string;

  @CreateDateColumn({
    type: 'timestamp',
    name: 'created_at',
    comment: '创建时间',
  })
  created_at: Date;
}
