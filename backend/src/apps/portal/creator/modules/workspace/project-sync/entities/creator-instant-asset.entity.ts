import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  Unique,
  DeleteDateColumn,
} from 'typeorm';

/**
 * 即时创作短剧项目资产
 *
 * 极简设计：只保留定位字段、图片字段、关联字段和 data 元数据。
 * 资产分类（asset_type）只有 4 种：
 * - character_avatar   角色头像（同时承载角色元数据）
 * - character_portrait 角色形象图
 * - character_fullbody 角色多视图/全身照
 * - scene              场景图
 *
 * 合规认证 assetId、is_compliant、is_virtual_avatar、名称、提示词、模型等
 * 全部存入 data 元数据。
 */
@Entity('creator_instant_assets', { comment: '即时创作短剧项目资产' })
@Unique('idx_creator_instant_assets_unique', [
  'project_id',
  'member_id',
  'asset_type',
  'asset_key',
])
export class CreatorInstantAssetEntity {
  @PrimaryGeneratedColumn('uuid', { comment: '资产行ID，内部关联使用' })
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
    comment:
      '资产分类：character_avatar / character_portrait / character_fullbody / scene',
  })
  asset_type: string;

  @Column({
    type: 'varchar',
    length: 100,
    nullable: false,
    default: '',
    name: 'asset_key',
    comment:
      '类型内唯一键：character_avatar/scene 用 charId/sceneId，portrait/fullbody 用图片UUID',
  })
  asset_key: string;

  @Index()
  @Column({
    type: 'varchar',
    length: 500,
    nullable: true,
    name: 'image_url',
    comment: '主图片 URL',
  })
  image_url?: string;

  @Column({
    type: 'json',
    nullable: true,
    name: 'image_urls',
    comment: '多张图片 URL 数组',
  })
  image_urls?: string[];

  @Index()
  @Column({
    type: 'varchar',
    length: 100,
    nullable: true,
    name: 'reference_id',
    comment: '关联目标行的 id（portrait/fullbody → avatar）',
  })
  reference_id?: string;

  @Column({
    type: 'varchar',
    length: 50,
    nullable: true,
    name: 'reference_type',
    comment: '关联类型：avatar / scene 等',
  })
  reference_type?: string;

  @Column({
    type: 'json',
    default: '{}',
    comment:
      '元数据：合规assetId、is_compliant、is_virtual_avatar、名称、提示词、模型、角色/场景属性等',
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
    comment: 'JSON数据字节大小',
  })
  data_size: number;

  @DeleteDateColumn({
    type: 'timestamp',
    nullable: true,
    name: 'deleted_at',
    comment: '软删除时间，NULL 表示未删除',
  })
  deleted_at?: Date;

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
