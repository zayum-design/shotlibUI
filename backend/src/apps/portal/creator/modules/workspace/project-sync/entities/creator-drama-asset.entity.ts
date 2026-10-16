import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  Unique,
} from 'typeorm';

@Entity('creator_drama_project_assets', { comment: '短剧项目素材' })
@Unique('idx_creator_drama_project_assets_unique', [
  'project_id',
  'member_id',
  'category',
  'episode_number',
  'asset_key',
])
export class CreatorDramaAssetEntity {
  @PrimaryGeneratedColumn('uuid', { comment: '资产ID' })
  id: string;

  @Index()
  @Column({ type: 'uuid', name: 'project_id', comment: '项目ID' })
  project_id: string;

  @Index()
  @Column({ type: 'int', name: 'member_id', comment: '会员用户ID' })
  member_id: number;

  @Column({
    type: 'varchar',
    length: 50,
    comment: '数据分类(drama/music/mv/novel/script/character/scene)',
  })
  category: string;

  @Index()
  @Column({
    type: 'int',
    default: 0,
    name: 'episode_number',
    comment: '分集序号，0表示项目级资产，>=1表示对应分集资产',
  })
  episode_number: number;

  @Column({
    type: 'varchar',
    length: 100,
    nullable: false,
    default: '',
    name: 'asset_key',
    comment: '图片资产唯一键（category=image_asset 时使用，通常为图片assetId）',
  })
  asset_key: string;

  @Column({
    type: 'json',
    default: '{}',
    comment:
      '项目资产数据(characters/scenes/era/relationshipNetwork/models/script等)、character/scene 单个对象或图片资产元数据',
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
    nullable: true,
    name: 'deleted_at',
    comment: '软删除时间，NULL 表示未删除',
  })
  deleted_at: Date | null;
}
