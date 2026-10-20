import { Injectable, Logger } from '@nestjs/common';
import Redis from 'ioredis';

/**
 * 票据一次性消费存储：
 * - Redis 可用时 `SET NX EX` 原子占位，多实例部署下也严格一次性；
 * - Redis 不可用时退化进程内 Map + 惰性过期清扫（单实例等效）。
 * 票据本身只有 5 分钟有效期，存储 TTL 与之一致。
 */
@Injectable()
export class MobileTicketStore {
  private readonly logger = new Logger(MobileTicketStore.name);
  private readonly redis: Redis | null = null;
  private readonly enabled: boolean;
  private readonly memoryStore = new Map<string, number>();
  private readonly ttlSeconds = 300;

  constructor() {
    const redisEnabled = process.env.REDIS_ENABLED !== 'false';
    if (redisEnabled) {
      try {
        this.redis = new Redis({
          host: process.env.REDIS_HOST || 'localhost',
          port: parseInt(process.env.REDIS_PORT || '6379', 10),
          password: process.env.REDIS_PASSWORD || undefined,
          // 与 Bull 队列同逻辑库：dev.sh(:1)/build.sh(:2) 隔离票据 keyspace
          db: parseInt(process.env.REDIS_DB || '0', 10),
          maxRetriesPerRequest: 2,
          enableReadyCheck: false,
          lazyConnect: true,
        });
        this.enabled = true;
      } catch (error) {
        this.logger.warn('Redis 连接失败，票据消费退化为内存存储:', error.message);
        this.enabled = false;
      }
    } else {
      this.enabled = false;
    }
  }

  /**
   * 尝试消费票据（按 jti）。返回 true 表示消费成功（首次），
   * false 表示已存在（重复消费）或存储不可用时的占位失败。
   */
  async consume(jti: string): Promise<boolean> {
    const key = `mobile:tkt:${jti}`;
    if (this.enabled && this.redis) {
      try {
        const result = await this.redis.set(key, '1', 'EX', this.ttlSeconds, 'NX');
        return result === 'OK';
      } catch (error) {
        this.logger.warn(`票据消费存储异常，按已消费拒绝: ${error.message}`);
        return false;
      }
    }
    return this.consumeInMemory(jti);
  }

  /** 进程内兜底：惰性清扫过期项后原子占位 */
  private consumeInMemory(jti: string): Promise<boolean> {
    const now = Date.now();
    for (const [k, exp] of this.memoryStore) {
      if (exp <= now) this.memoryStore.delete(k);
    }
    if (this.memoryStore.has(jti)) return Promise.resolve(false);
    this.memoryStore.set(jti, now + this.ttlSeconds * 1000);
    return Promise.resolve(true);
  }
}
