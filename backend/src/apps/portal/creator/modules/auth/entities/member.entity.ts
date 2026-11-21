import {
  Entity,
  PrimaryColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';

/**
 * 会员账号（开源版会员体系）
 *
 * 与商业版会员表完全隔离：开源版自建 creator_members 表，
 * 只保留「登录 + 超级管理员添加会员」所需的最小字段，不含手机号/订阅/支付等商业字段。
 *
 * id 即 uid：项目表 creator_drama_projects.member_id 指向本表 id，
 * 登录后按 member_id 过滤项目列表（见 ProjectController.getProjects）。
 */
@Entity('creator_members', { comment: '会员账号' })
export class CreatorMemberEntity {
  /** uid（主键，不自增：由服务端按 max(id)+1 分配，uid=1 固定为超级管理员） */
  @PrimaryColumn({ type: 'int', name: 'id', comment: '会员ID(uid)' })
  id: number;

  /** 登录用户名（唯一） */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 64, comment: '登录用户名' })
  username: string;

  /** 密码哈希（bcrypt，禁止明文落库） */
  @Column({
    type: 'varchar',
    length: 255,
    name: 'password_hash',
    comment: '密码哈希(bcrypt)',
  })
  password_hash: string;

  /** 是否超级管理员（uid=1 为超级管理员，可添加会员） */
  @Column({
    type: 'boolean',
    default: false,
    name: 'is_super_admin',
    comment: '是否超级管理员',
  })
  is_super_admin: boolean;

  /** 账号状态：active=可用 / disabled=禁用 */
  @Column({
    type: 'varchar',
    length: 20,
    default: 'active',
    comment: '账号状态(active/disabled)',
  })
  status: string;

  @CreateDateColumn({ type: 'timestamp', name: 'created_at', comment: '创建时间' })
  created_at: Date;

  @UpdateDateColumn({ type: 'timestamp', name: 'updated_at', comment: '更新时间' })
  updated_at: Date;
}
