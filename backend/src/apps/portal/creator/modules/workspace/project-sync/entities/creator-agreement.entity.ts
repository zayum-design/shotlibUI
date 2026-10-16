import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';

/**
 * 创作平台协议数据表
 * 存储各类型创作模块的协议内容
 */
@Entity('creator_agreements', { comment: '创作者协议' })
export class CreatorAgreementEntity {
  @PrimaryGeneratedColumn('uuid', { comment: 'ID' })
  id: string;

  @Index()
  @Column({
    type: 'varchar',
    length: 50,
    name: 'agreement_type',
    comment: '协议类型: drama/mv/music/advertisement/novel',
  })
  agreement_type: string;

  @Index()
  @Column({
    type: 'varchar',
    length: 20,
    name: 'agreement_version',
    comment: '协议版本号',
  })
  agreement_version: string;

  @Column({
    type: 'text',
    comment: '协议内容',
  })
  content: string;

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
