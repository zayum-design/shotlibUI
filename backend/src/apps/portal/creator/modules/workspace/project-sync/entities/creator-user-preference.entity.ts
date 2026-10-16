import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  UpdateDateColumn,
  Index,
} from 'typeorm';

@Entity('creator_user_preferences', { comment: '创作者用户偏好设置' })
export class CreatorUserPreferenceEntity {
  @PrimaryGeneratedColumn('uuid', { comment: 'ID' })
  id: string;

  @Index()
  @Column({
    type: 'int',
    name: 'member_id',
    unique: true,
    comment: '会员用户ID',
  })
  member_id: number;

  @Column({
    type: 'varchar',
    length: 20,
    default: 'dark',
    comment: '主题(dark/light)',
  })
  theme: string;

  @Column({ type: 'json', default: '{}', comment: '其他设置(JSON格式)' })
  settings: Record<string, any>;

  @Column({ type: 'int', default: 1, comment: '版本号(乐观锁)' })
  version: number;

  @Column({ type: 'int', default: 0, name: 'edit_count', comment: '编辑次数' })
  edit_count: number;

  @UpdateDateColumn({
    type: 'timestamp',
    name: 'updated_at',
    comment: '更新时间',
  })
  updated_at: Date;

  // 协议相关字段
  @Column({
    type: 'varchar',
    length: 50,
    nullable: true,
    name: 'agreement_type',
    comment: '协议类型: drama/mv/music/advertisement/novel',
  })
  agreement_type: string;

  @Column({
    type: 'varchar',
    length: 20,
    nullable: true,
    name: 'agreement_version',
    comment: '协议版本号',
  })
  agreement_version: string;

  @Column({
    type: 'boolean',
    default: false,
    name: 'agreement_accepted',
    comment: '是否同意协议',
  })
  agreement_accepted: boolean;

  @Column({
    type: 'timestamp',
    nullable: true,
    name: 'agreement_signed_at',
    comment: '协议签署时间',
  })
  agreement_signed_at: Date;
}
