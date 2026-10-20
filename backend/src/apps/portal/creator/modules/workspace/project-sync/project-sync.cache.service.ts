import { Injectable, Logger } from '@nestjs/common';
import Redis from 'ioredis';

@Injectable()
export class ProjectSyncCacheService {
  private readonly logger = new Logger(ProjectSyncCacheService.name);
  private readonly redis: Redis | null = null;
  private readonly enabled: boolean;

  // TTL 配置（秒）
  private readonly TTL = {
    PROJECT_LIST: 60,
    PROJECT_DATA: 300,
    EPISODE_DATA: 300,
    USER_PREFERENCE: 300,
    SNAPSHOT_LIST: 60,
  };

  constructor() {
    const redisEnabled = process.env.REDIS_ENABLED !== 'false';
    if (redisEnabled) {
      try {
        this.redis = new Redis({
          host: process.env.REDIS_HOST || 'localhost',
          port: parseInt(process.env.REDIS_PORT || '6379', 10),
          password: process.env.REDIS_PASSWORD || undefined,
          // 与 Bull 队列同逻辑库：dev.sh(:1)/build.sh(:2) 隔离缓存 keyspace
          db: parseInt(process.env.REDIS_DB || '0', 10),
          maxRetriesPerRequest: 2,
          enableReadyCheck: false,
          lazyConnect: true,
        });
        this.enabled = true;
        this.logger.log('Redis 缓存已启用');
      } catch (error) {
        this.logger.warn('Redis 连接失败，缓存已禁用:', error.message);
        this.enabled = false;
      }
    } else {
      this.enabled = false;
      this.logger.log('Redis 缓存已禁用（REDIS_ENABLED=false）');
    }
  }

  private key(...parts: string[]): string {
    return `creator:${parts.join(':')}`;
  }

  async get<T>(cacheKey: string): Promise<T | null> {
    if (!this.enabled || !this.redis) return null;
    try {
      const raw = await this.redis.get(cacheKey);
      if (!raw) return null;
      return JSON.parse(raw) as T;
    } catch (error) {
      this.logger.warn(`[Cache] get ${cacheKey} failed:`, error.message);
      return null;
    }
  }

  async set(cacheKey: string, value: any, ttlSeconds: number): Promise<void> {
    if (!this.enabled || !this.redis) return;
    try {
      await this.redis.setex(cacheKey, ttlSeconds, JSON.stringify(value));
    } catch (error) {
      this.logger.warn(`[Cache] set ${cacheKey} failed:`, error.message);
    }
  }

  async del(...cacheKeys: string[]): Promise<void> {
    if (!this.enabled || !this.redis || cacheKeys.length === 0) return;
    try {
      await this.redis.del(...cacheKeys);
    } catch (error) {
      this.logger.warn(`[Cache] del failed:`, error.message);
    }
  }

  async delPattern(pattern: string): Promise<void> {
    if (!this.enabled || !this.redis) return;
    try {
      const keys = await this.redis.keys(pattern);
      if (keys.length > 0) {
        await this.redis.del(...keys);
      }
    } catch (error) {
      this.logger.warn(`[Cache] delPattern ${pattern} failed:`, error.message);
    }
  }

  // ========== Project List Cache ==========

  async getProjectList(
    memberId: number,
    status: string,
    page: number,
    pageSize: number,
  ) {
    return this.get<any>(
      this.key(
        'projects',
        String(memberId),
        status,
        String(page),
        String(pageSize),
      ),
    );
  }

  async setProjectList(
    memberId: number,
    status: string,
    page: number,
    pageSize: number,
    data: any,
  ) {
    await this.set(
      this.key(
        'projects',
        String(memberId),
        status,
        String(page),
        String(pageSize),
      ),
      data,
      this.TTL.PROJECT_LIST,
    );
  }

  async invalidateProjectList(memberId: number) {
    await this.delPattern(this.key('projects', String(memberId), '*'));
  }

  // ========== Project Data Cache ==========

  async getProjectData(projectId: string, category?: string) {
    const suffix = category || 'all';
    return this.get<any>(this.key('project', projectId, suffix));
  }

  async setProjectData(
    projectId: string,
    category: string | undefined,
    data: any,
  ) {
    const suffix = category || 'all';
    await this.set(
      this.key('project', projectId, suffix),
      data,
      this.TTL.PROJECT_DATA,
    );
  }

  async invalidateProjectData(projectId: string) {
    await this.delPattern(this.key('project', projectId, '*'));
  }

  // ========== Episode Data Cache ==========

  async getEpisodeData(episodeId: string, version: number) {
    return this.get<any>(this.key('episode', episodeId, `v${version}`));
  }

  async setEpisodeData(episodeId: string, version: number, data: any) {
    await this.set(
      this.key('episode', episodeId, `v${version}`),
      data,
      this.TTL.EPISODE_DATA,
    );
  }

  async invalidateEpisodeData(episodeId: string) {
    await this.delPattern(this.key('episode', episodeId, '*'));
  }

  // ========== User Preference Cache ==========

  async getUserPreference(memberId: number) {
    return this.get<any>(this.key('preference', String(memberId)));
  }

  async setUserPreference(memberId: number, data: any) {
    await this.set(
      this.key('preference', String(memberId)),
      data,
      this.TTL.USER_PREFERENCE,
    );
  }

  async invalidateUserPreference(memberId: number) {
    await this.del(this.key('preference', String(memberId)));
  }

  // ========== Snapshot List Cache ==========

  async getSnapshotList(projectId: string) {
    return this.get<any>(this.key('snapshots', projectId));
  }

  async setSnapshotList(projectId: string, data: any) {
    await this.set(
      this.key('snapshots', projectId),
      data,
      this.TTL.SNAPSHOT_LIST,
    );
  }

  async invalidateSnapshotList(projectId: string) {
    await this.del(this.key('snapshots', projectId));
  }
}
