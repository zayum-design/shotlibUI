import {
  Entity,
  PrimaryColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * 会员个人接口配置(SaaS 模式)
 *
 * 一行一个会员;values 只存白名单内的键(白名单见 member-env.keys.ts),
 * 明文 json 落库(与 .env 同级保护;对外接口只回传给会员本人,日志已脱敏)。
 *
 * 表结构由 TypeORM synchronize 自动建(DB_SYNCHRONIZE=true);
 * 实体经 app.module 的 **\/\*.entity 自动扫描,无需集中登记。
 */
@Entity('creator_member_env_settings', { comment: '会员个人接口配置(SaaS模式)' })
export class CreatorMemberEnvSettingEntity {
  /** 会员ID(uid,即 creator_members.id) */
  @PrimaryColumn({ type: 'int', name: 'member_id', comment: '会员ID(uid)' })
  member_id: number;

  /** 配置键值(白名单内;空串表示未填) */
  @Column({
    type: 'json',
    default: '{}',
    comment: '配置键值(白名单内,明文)',
  })
  values: Record<string, string>;

  @CreateDateColumn({ type: 'timestamp', name: 'created_at', comment: '创建时间' })
  created_at: Date;

  @UpdateDateColumn({ type: 'timestamp', name: 'updated_at', comment: '更新时间' })
  updated_at: Date;
}
