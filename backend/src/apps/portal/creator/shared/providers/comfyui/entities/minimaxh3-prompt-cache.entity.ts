import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, Index } from 'typeorm';

/**
 * MiniMax H3 Context-IR 提示词优化专用表(minimaxh3 前缀,厂商隔离)
 *
 * 一行一个片段:adapter 提交视频前本地调 MiniMax Context-IR 优化提示词,结果落本表。
 * - ir_processed=true 且 提示词快照/时长/画幅/参考媒体签名 一致、且模型**同族**
 *   (2026-11-07 起模型维度按「IR 输入族 r2v/fl2v/t2v」判,不再按精确变体 id)→ 复用 processed_prompt
 * - 片段提示词被修改(前端调 reset 端点,或快照比对不一致) → ir_processed=false,下次生成重新优化
 * 表由 TypeORM synchronize 自动创建,无 migration。
 */
@Entity('minimaxh3_prompt_cache', { comment: 'MiniMax H3 Context-IR 片段提示词优化状态表' })
@Index('idx_minimaxh3_prompt_cache_episode', ['episode_id'], { unique: true })
export class MinimaxH3PromptCacheEntity {
  @PrimaryGeneratedColumn({ comment: 'ID' })
  id: number;

  /** 片段ID(一行一片段) */
  @Column({ type: 'varchar', length: 100, name: 'episode_id' })
  episode_id: string;

  /**
   * 模型变体 id(minimax-h3-*)
   *
   * 2026-11-07 起**不再**以「精确变体 id」作为行可用性判定条件:
   * 行可用性按「IR 输入族」(r2v/fl2v/t2v)判 —— 同族变体(r2v / r2v-accel / r2v-turbo …)
   * 的 IR 输入逐字节相同,产物可互相复用,换变体不该重跑 IR。
   * 本列记录「该产物最近被哪个变体复用」(缓存命中时刷成当前变体),仅供展示与导入侧重算参考。
   */
  @Column({ type: 'varchar', length: 64, name: 'model_variant' })
  model_variant: string;

  /** adapter 视角最终提示词快照(IR 输入:含反AI后缀+标签转换);提交时与现算值比对 */
  @Column({ type: 'text', name: 'prompt_snapshot' })
  prompt_snapshot: string;

  /** IR 优化结果(ir_processed=true 时有效;false 时保留仅供排查) */
  @Column({ type: 'text', name: 'processed_prompt', nullable: true })
  processed_prompt: string | null;

  /** 是否已优化;片段提示词修改时重置为 false,下次生成重新走 IR */
  @Column({ type: 'boolean', name: 'ir_processed', default: false })
  ir_processed: boolean;

  /** 生效时长快照(秒,已夹取 4~15) */
  @Column({ type: 'int', name: 'duration' })
  duration: number;

  /** 生效画幅快照(fl2v/r2v 为 adaptive 存空串) */
  @Column({ type: 'varchar', length: 20, name: 'ratio', default: '' })
  ratio: string;

  /** 参考媒体签名(sha1(url+role 序列));换首/尾帧/参考图同样触发重新优化 */
  @Column({ type: 'varchar', length: 64, name: 'images_sig', default: '' })
  images_sig: string;

  /**
   * 参考图 URL 序列(JSON 数组字符串,2026-11-06 新增)
   *
   * 用途:工作流导出/导入携带 IR 优化内容。images_sig 是哈希,单靠它无法在导入后
   * 重建签名(导入时图片被转存 → URL 变 → 哈希必变)。存下 URL 序列,导入侧才能
   * 按**新 URL** 重算 sig,使导入的 IR 行真正可命中缓存(省一次 MiniMax IR 调用)。
   * 旧行为空数组(不影响行可用性判定,仅影响导入重建能力)。
   */
  @Column({ type: 'text', name: 'reference_image_urls', nullable: true })
  reference_image_urls: string | null;

  /** 在途 MiniMax IR 任务 ID(轮询被一键清空/片段取消中止时保留,重启后续查复用,终态清空) */
  @Column({ type: 'varchar', length: 64, name: 'pending_task_id', nullable: true })
  pending_task_id: string | null;

  /**
   * 生成该行的 IR 后端:official(MiniMax 云端 /v2/h3_context_ir) | skill(本地 LLM
   * 按官方开源 h3-prompt-writing skill 改写)。切换 MINIMAXH3_IR_BACKEND 后旧行
   * 自动整体失效一次(行可用比较含 backend 相等校验),避免跨后端脏复用。
   * v4 起 official 不再无条件复用:旧音频协议产物按输入签名懒重算一次。
   */
  @Column({ type: 'varchar', length: 16, name: 'ir_backend', default: 'official' })
  ir_backend: string;

  @CreateDateColumn({ type: 'timestamp', name: 'created_at', comment: '创建时间' })
  created_at: Date;

  @UpdateDateColumn({ type: 'timestamp', name: 'updated_at', comment: '更新时间' })
  updated_at: Date;
}
