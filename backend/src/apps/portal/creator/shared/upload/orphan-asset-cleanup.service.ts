import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { IsNull } from 'typeorm';
import * as fs from 'fs/promises';
import * as path from 'path';
import { AppConfigService } from '@/shared/config/config.service';
import {
  CloudStorageService,
  CloudProvider,
} from '../../modules/workspace/application/services/cloud-storage.service';
import { AiAssetProxyService } from './ai-asset-proxy.service';
import { ImageAssetService } from './image-asset.service';
import { CreatorDramaAssetEntity } from '../../modules/workspace/project-sync/entities/creator-drama-asset.entity';
import { CreatorDramaEpisodeDataEntity } from '../../modules/workspace/project-sync/entities/creator-drama-episode-data.entity';
import { CreatorProjectDataEntity } from '../../modules/workspace/project-sync/entities/creator-project-data.entity';
import { CreatorEpisodeDataEntity } from '../../modules/workspace/project-sync/entities/creator-episode-data.entity';
import { CreatorEpisodeEntity } from '../../modules/workspace/project-sync/entities/creator-episode.entity';
import { CreatorDramaEpisodeEntity } from '../../modules/workspace/project-sync/entities/creator-drama-episode.entity';
import { CreatorProjectSnapshotEntity } from '../../modules/workspace/project-sync/entities/creator-project-snapshot.entity';
import { CreatorLlmTaskEntity } from '../task-history/entities/creator-llm-task.entity';

export interface OrphanCleanupResult {
  /** 本项目路径下的对象总数 */
  scanned: number;
  /** 仍被库行引用（保留） */
  kept: number;
  /** 已删除的孤儿对象数 */
  deleted: number;
  /** 删除失败的 key（不阻断其余） */
  failed: string[];
  /** 存储模式：oss | local */
  mode: 'oss' | 'local';
  /** 使用的对象前缀 */
  prefix: string;
}

/**
 * 孤儿资产清理服务
 *
 * 背景：数据导入到本项目时，附件会被**复制**到本项目路径
 * （`uploads/ai-assets/{uid}/{projectType}/{projectId}/...`）。
 * 重复导入同一项目时，上一次导入产生的副本**不再被任何库行引用**，
 * 却仍留在存储里白占空间（后端全程没有任何 OSS 对象删除逻辑）。
 *
 * 清理口径（**极保守**，宁可多留不可误删）：
 * 1. 先校验项目归属（不是本人的项目直接拒绝）；
 * 2. 存活集合 = 本项目**所有库行**（项目数据 / 分集数据 / 片段数据 / 资产行 /
 *    场景行 / 分集行 / 快照）里出现的、指向本项目路径的**全部字符串**——
 *    包括没有资产行的引用（整集合成视频、分镜上传的参考附件、参考音频等）；
 * 3. 只删除「本项目路径下 + 不在存活集合里」的对象；
 * 4. 单条删除失败不影响其余。
 *
 * ⚠ 只会动**本项目路径前缀**下的对象：其它项目（含来源项目）的文件不受影响。
 */
@Injectable()
export class OrphanAssetCleanupService {
  private readonly logger = new Logger(OrphanAssetCleanupService.name);

  constructor(
    private readonly configService: AppConfigService,
    private readonly cloudStorageService: CloudStorageService,
    private readonly aiAssetProxyService: AiAssetProxyService,
    private readonly imageAssetService: ImageAssetService,
    @InjectRepository(CreatorDramaAssetEntity)
    private readonly dramaAssetRepo: Repository<CreatorDramaAssetEntity>,
    @InjectRepository(CreatorDramaEpisodeDataEntity)
    private readonly episodeDataRepo: Repository<CreatorDramaEpisodeDataEntity>,
    @InjectRepository(CreatorProjectDataEntity)
    private readonly projectDataRepo: Repository<CreatorProjectDataEntity>,
    @InjectRepository(CreatorEpisodeDataEntity)
    private readonly sceneDataRepo: Repository<CreatorEpisodeDataEntity>,
    @InjectRepository(CreatorEpisodeEntity)
    private readonly sceneRepo: Repository<CreatorEpisodeEntity>,
    @InjectRepository(CreatorDramaEpisodeEntity)
    private readonly dramaEpisodeRepo: Repository<CreatorDramaEpisodeEntity>,
    @InjectRepository(CreatorProjectSnapshotEntity)
    private readonly snapshotRepo: Repository<CreatorProjectSnapshotEntity>,
    @InjectRepository(CreatorLlmTaskEntity)
    private readonly llmTaskRepo: Repository<CreatorLlmTaskEntity>,
  ) {}

  /**
   * 清理本项目路径下已不被引用的孤儿对象
   */
  async cleanup(
    memberId: number,
    projectId: string,
    projectType = 'drama',
  ): Promise<OrphanCleanupResult> {
    // 1. 归属校验（破坏性操作，必须先确认项目属于当前用户）
    await this.imageAssetService.assertProjectOwnership(memberId, projectId);

    const prefix = this.aiAssetProxyService.getAssetPrefix(
      memberId,
      projectType,
      projectId,
    );

    // 2. 存活集合：库行里所有指向本项目路径的字符串
    const aliveKeys = await this.collectAliveKeys(memberId, projectId, prefix);

    // 3. 列举本项目路径下的对象
    const mode = ((this.configService.get('upload.mode') as string) || 'local') as
      | 'oss'
      | 'local';
    const provider = ((this.configService.get('upload.ossProvider') as string) ||
      'aliyun') as CloudProvider;

    if (mode === 'oss') {
      return this.cleanupOss(provider, prefix, aliveKeys);
    }
    return this.cleanupLocal(prefix, aliveKeys);
  }

  // ===== OSS 模式 =====

  private async cleanupOss(
    provider: CloudProvider,
    prefix: string,
    aliveKeys: Set<string>,
  ): Promise<OrphanCleanupResult> {
    const result: OrphanCleanupResult = {
      scanned: 0,
      kept: 0,
      deleted: 0,
      failed: [],
      mode: 'oss',
      prefix,
    };

    let allKeys: string[] = [];
    try {
      allKeys = await this.cloudStorageService.listObjects(provider, prefix);
    } catch (error: any) {
      this.logger.error(`[孤儿清理] 列举对象失败: ${error?.message || error}`);
      return result;
    }
    result.scanned = allKeys.length;

    const orphans = allKeys.filter((k) => !aliveKeys.has(k));
    result.kept = allKeys.length - orphans.length;
    if (orphans.length === 0) return result;

    this.logger.log(
      `[孤儿清理] 本项目 ${allKeys.length} 个对象，孤儿 ${orphans.length} 个待删除`,
    );
    const deleted = await this.cloudStorageService.deleteObjects(
      provider,
      prefix,
      orphans,
    );
    result.deleted = deleted;
    // ⚠️ 失败列表**不能**用 `orphans.slice(deleted)` 推导（2026-11-21 复审 M22）：
    //   deleteObjects 是逐对象语义（部分失败也返回成功计数）⇒ slice 推导出的
    //   「失败列表」既**含已删的**（谎报失败）又**漏真正失败的**（漏报）。
    //   ⇒ 数量不符时如实标注，不谎报成功。
    if (deleted < orphans.length) {
      result.failed = [
        `（未逐对象定位）共 ${orphans.length - deleted} 个对象删除失败`,
      ];
      this.logger.warn(
        `[孤儿清理] OSS 删除数(${deleted}) < 待删数(${orphans.length})：` +
          `逐对象失败信息见 cloud-storage 的删除日志`,
      );
    }
    return result;
  }

  // ===== 本地存储模式 =====

  private async cleanupLocal(
    prefix: string,
    aliveKeys: Set<string>,
  ): Promise<OrphanCleanupResult> {
    const result: OrphanCleanupResult = {
      scanned: 0,
      kept: 0,
      deleted: 0,
      failed: [],
      mode: 'local',
      prefix,
    };

    const rootDir = path.resolve(process.cwd(), prefix);
    const allFiles = await this.listFilesRecursively(rootDir);
    result.scanned = allFiles.length;

    const orphans = allFiles.filter((rel) => !aliveKeys.has(rel));
    result.kept = allFiles.length - orphans.length;
    if (orphans.length === 0) return result;

    this.logger.log(
      `[孤儿清理] 本地 ${allFiles.length} 个文件，孤儿 ${orphans.length} 个待删除`,
    );
    for (const rel of orphans) {
      try {
        await fs.unlink(path.join(rootDir, rel));
        result.deleted += 1;
      } catch (error: any) {
        result.failed.push(rel);
        this.logger.warn(
          `[孤儿清理] 删除本地文件失败 ${rel}: ${error?.message || error}`,
        );
      }
    }
    return result;
  }

  /** 递归列出目录下的相对文件路径 */
  private async listFilesRecursively(
    dir: string,
    base = dir,
  ): Promise<string[]> {
    const out: string[] = [];
    let entries: Array<{ name: string; isDirectory(): boolean }> = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return out; // 目录不存在 → 没有对象
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...(await this.listFilesRecursively(full, base)));
      } else {
        out.push(path.relative(base, full).split(path.sep).join('/'));
      }
    }
    return out;
  }

  // ===== 存活集合 =====

  /**
   * 收集本项目所有库行里、指向本项目路径的字符串 → 相对 key 集合
   */
  private async collectAliveKeys(
    memberId: number,
    projectId: string,
    prefix: string,
  ): Promise<Set<string>> {
    const alive = new Set<string>();
    const addStrings = (value: any) => {
      for (const s of this.collectStrings(value)) {
        const key = this.keyFromUrl(s, prefix);
        if (key) alive.add(key);
      }
    };

    // 项目资产行（含 image_asset：图片/视频资产行的 original_url 在 data 里）
    //
    // ⚠️ 必须排除**软删行**（2026-11-21 复审 M21）：删集回收时图片资产行是**软删**的，
    //   其 data.original_url 仍指向本项目前缀下的文件 ⇒ 这些文件进了存活集合 ⇒
    //   **永远不会被清理** ⇒「重复导入堆积的旧附件」这个清理目标达不到（资源泄漏）。
    const assetRows = await this.dramaAssetRepo.find({
      where: {
        project_id: projectId,
        member_id: memberId,
        deleted_at: IsNull(),
      },
    });
    assetRows.forEach((row) => addStrings(row.data));

    // 项目级数据（角色/场景/道具/音频资产等）
    const projectRows = await this.projectDataRepo.find({
      where: { project_id: projectId, member_id: memberId },
    });
    projectRows.forEach((row) => addStrings(row.data));

    // 分集数据（片段视频/首尾帧/参考附件/整集合成视频等）
    const episodeRows = await this.episodeDataRepo.find({
      where: { project_id: projectId, member_id: memberId },
    });
    episodeRows.forEach((row) => addStrings(row.data));

    // 片段/场景数据（分镜参考图、参考音频等）
    const sceneDataRows = await this.sceneDataRepo.find({
      where: { project_id: projectId, member_id: memberId },
    });
    sceneDataRows.forEach((row) => addStrings(row.data));

    // 场景行 / 分集行的封面 URL（列式字段，非 JSON）
    const sceneRows = await this.sceneRepo.find({
      where: { project_id: projectId, member_id: memberId },
    });
    sceneRows.forEach((row) => addStrings((row as any).cover_url));
    const dramaEpisodeRows = await this.dramaEpisodeRepo.find({
      where: { project_id: projectId, member_id: memberId },
    });
    dramaEpisodeRows.forEach((row) => addStrings((row as any).cover_url));

    // 快照（旧快照可能仍引用旧文件 → 保守保留）
    const snapshotRows = await this.snapshotRepo.find({
      where: { project_id: projectId },
    });
    snapshotRows.forEach((row) => addStrings(row.data));

    // AI 生成任务（请求/响应里可能带参考图 URL；未完成的任务还在用这些图）
    const taskRows = await this.llmTaskRepo.find({
      where: { project_id: projectId },
    });
    taskRows.forEach((row) => {
      addStrings((row as any).request_data);
      addStrings((row as any).response_data);
    });

    return alive;
  }

  /** 递归收集对象里的所有字符串 */
  private collectStrings(obj: any, out: string[] = []): string[] {
    if (typeof obj === 'string') {
      out.push(obj);
      return out;
    }
    if (Array.isArray(obj)) {
      obj.forEach((v) => this.collectStrings(v, out));
      return out;
    }
    if (obj && typeof obj === 'object') {
      Object.values(obj).forEach((v) => this.collectStrings(v, out));
    }
    return out;
  }

  /**
   * 从 URL/路径中提取本项目前缀下的相对 key；不属于本项目前缀返回 null
   *
   * 兼容三种形态：
   * - `https://<域名>/uploads/ai-assets/1/drama/<pid>/image/x.png`
   * - `/uploads/ai-assets/1/drama/<pid>/image/x.png`（相对路径）
   * - `uploads/ai-assets/1/drama/<pid>/image/x.png`（裸 key）
   */
  keyFromUrl(url: string, prefix: string): string | null {
    if (!url || typeof url !== 'string') return null;
    let p = url.trim();
    // 去掉 origin
    const m = p.match(/^https?:\/\/[^/]+(\/.*)$/i);
    if (m) p = m[1];
    // 去掉查询串/锚点
    p = p.split('?')[0].split('#')[0];
    if (!p.startsWith('/')) p = `/${p}`;
    if (!p.startsWith('/')) return null;
    const withoutSlash = p.slice(1);
    if (!withoutSlash.startsWith(prefix)) return null;
    return withoutSlash.slice(prefix.length);
  }
}
