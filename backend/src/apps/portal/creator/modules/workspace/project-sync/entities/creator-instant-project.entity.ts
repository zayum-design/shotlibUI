import {
  Entity,
  PrimaryColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  DeleteDateColumn,
  Index,
} from 'typeorm';

@Entity('creator_instant_projects', { comment: '即时创作短剧项目' })
export class CreatorInstantProjectEntity {
  @PrimaryColumn({ type: 'uuid', comment: '项目ID' })
  id: string;

  @Index()
  @Column({ type: 'int', name: 'member_id', comment: '会员用户ID' })
  member_id: number;

  @Column({ type: 'varchar', length: 255, comment: '项目名称' })
  name: string;

  @Column({
    type: 'varchar',
    length: 50,
    comment: '项目分类(drama/music/mv/novel)',
  })
  category: string;

  @Column({ type: 'varchar', length: 50, nullable: true, comment: '项目类型' })
  type: string;

  @Column({
    type: 'varchar',
    length: 20,
    default: '16:9',
    name: 'aspect_ratio',
    comment: '视频比例',
  })
  aspect_ratio: string;

  @Column({
    type: 'int',
    default: 0,
    name: 'episode_count',
    comment: '片段数量缓存',
  })
  episode_count: number;

  @Column({
    type: 'int',
    default: 0,
    name: 'total_duration',
    comment: '总时长(秒)',
  })
  total_duration: number;

  @Column({
    type: 'varchar',
    length: 500,
    nullable: true,
    name: 'cover_url',
    comment: '项目封面URL',
  })
  cover_url: string;

  @Column({ type: 'varchar', length: 500, nullable: true, comment: '项目描述' })
  description: string;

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

  @DeleteDateColumn({
    type: 'timestamp',
    name: 'deleted_at',
    nullable: true,
    comment: '软删除时间(NULL=未删除)',
  })
  deleted_at: Date | null;
}
