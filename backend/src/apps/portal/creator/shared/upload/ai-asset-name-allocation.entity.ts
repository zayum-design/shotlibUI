import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * 确定性 AI 资产名称分配记录。
 *
 * 随机 ai_ 文件不登记；只有调用方显式传入命名提示时才使用。
 * taskId+输出下标 的幂等键保证轮询/重启复用同一对象，storage_key 唯一约束
 * 保证并发生成不会分配到同一个最终文件。表由 TypeORM synchronize 自动创建。
 */
@Entity('creator_ai_asset_name_allocations')
@Index('idx_ai_asset_name_alloc_idempotency', ['scope', 'idempotency_key'], {
  unique: true,
})
@Index('idx_ai_asset_name_alloc_storage', ['storage_key'], { unique: true })
@Index('idx_ai_asset_name_alloc_base', ['base_key', 'extension', 'version'])
export class AiAssetNameAllocationEntity {
  @PrimaryGeneratedColumn()
  id: number;

  /** 存储隔离范围：uploads/ai-assets/{uid}/{type}/{project}/{module}[/{subdir}] */
  @Column({ type: 'varchar', length: 700 })
  scope: string;

  /** 原始 taskId:outputIndex 的 SHA-256，避免厂商长任务 ID 进入索引 */
  @Column({ type: 'varchar', length: 64, name: 'idempotency_key' })
  idempotency_key: string;

  /** 不含版本后缀和扩展名的完整对象 key */
  @Column({ type: 'varchar', length: 1000, name: 'base_key' })
  base_key: string;

  @Column({ type: 'varchar', length: 16 })
  extension: string;

  /** 1=基础名；2 起追加 _v2、_v3 */
  @Column({ type: 'int' })
  version: number;

  /** 含版本后缀和扩展名的完整最终对象 key，全局唯一 */
  @Column({ type: 'varchar', length: 1100, name: 'storage_key' })
  storage_key: string;

  @CreateDateColumn({ name: 'created_at' })
  created_at: Date;
}
