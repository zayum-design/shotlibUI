import {
  Entity,
  PrimaryColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * 项目创作锁：skill（agent 票据）创作期间锁定项目，阻止网页/pilot 旧快照反向覆盖。
 * project_id 即锁主键——同一项目同时最多一把锁；expires_at 到期自动失效，
 * 防止 skill 进程异常退出后项目永久无法编辑。
 */
@Entity('creator_project_edit_locks', { comment: '项目创作锁(Skill 独占编辑)' })
export class CreatorProjectEditLockEntity {
  @PrimaryColumn({ type: 'varchar', name: 'project_id', comment: '项目ID' })
  project_id: string;

  @Column({ type: 'int', name: 'member_id', comment: '持锁会员ID' })
  member_id: number;

  @Column({
    type: 'timestamp',
    name: 'expires_at',
    comment: '锁到期时间(到期后自动失效)',
  })
  expires_at: Date;

  @CreateDateColumn({ type: 'timestamp', name: 'created_at', comment: '创建时间' })
  created_at: Date;

  @UpdateDateColumn({ type: 'timestamp', name: 'updated_at', comment: '更新时间' })
  updated_at: Date;
}
