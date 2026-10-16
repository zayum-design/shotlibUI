import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  UpdateDateColumn,
  Index,
} from 'typeorm';

@Entity('creator_instant_segment_data', { comment: '即时创作短剧片段数据' })
export class CreatorInstantSegmentDataEntity {
  @PrimaryGeneratedColumn('uuid', { comment: 'ID' })
  id: string;

  @Index()
  @Column({ type: 'uuid', name: 'segment_id', comment: '片段ID' })
  segment_id: string;

  @Index()
  @Column({ type: 'uuid', name: 'project_id', comment: '项目ID' })
  project_id: string;

  @Index()
  @Column({ type: 'int', name: 'member_id', comment: '会员用户ID' })
  member_id: number;

  @Column({
    type: 'json',
    default: '{}',
    comment: '片段创作数据(场景列表/视频/帧等)',
  })
  data: Record<string, any>;

  @Column({ type: 'int', default: 1, comment: '数据版本号(乐观锁)' })
  version: number;

  @Column({
    type: 'int',
    default: 0,
    name: 'edit_count',
    comment: '编辑次数统计',
  })
  edit_count: number;

  @Column({
    type: 'int',
    nullable: true,
    name: 'last_editor_id',
    comment: '最后编辑者member_id',
  })
  last_editor_id: number;

  @Column({
    type: 'int',
    default: 0,
    name: 'data_size',
    comment: 'JSONB数据字节大小',
  })
  data_size: number;

  @UpdateDateColumn({
    type: 'timestamp',
    name: 'updated_at',
    comment: '更新时间',
  })
  updated_at: Date;
}
