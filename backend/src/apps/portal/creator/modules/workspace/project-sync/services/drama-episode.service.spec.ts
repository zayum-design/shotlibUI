/**
 * drama-episode.service.spec.ts — 分集数据保存链的顺序/一致性（2026-11-21 复审）
 *
 * 覆盖 4 条「改前不改会出事」的缺陷（全部是**顺序/副作用**型，靠读代码最容易漏）：
 * - #8：版本冲突（409）时**片段行还没被动**（旧实现先删片段再校验版本 ⇒ 409 但片段已被物理删除）
 * - #9：clear/replace 之后 scene_count 落库的是**新值**（旧实现被末尾的 save(episode) 写回旧值）
 * - #10：被回收（软删）的资产行能被**复活**（旧实现查不到 ⇒ 走新建分支 ⇒ 行仍是软删态）
 * - #11：删集回收时**本集自己的分集级快照**不算存活引用（否则独占资产永远回收不掉）
 */
import { Repository } from 'typeorm';
import { ConflictException } from '@nestjs/common';
import { DramaEpisodeService } from './drama-episode.service';
import { CreatorDramaEpisodeEntity } from '../entities/creator-drama-episode.entity';
import { CreatorDramaEpisodeDataEntity } from '../entities/creator-drama-episode-data.entity';
import { CreatorEpisodeEntity } from '../entities/creator-episode.entity';
import { CreatorEpisodeDataEntity } from '../entities/creator-episode-data.entity';
import { CreatorProjectEntity } from '../entities/creator-project.entity';
import { CreatorDramaAssetEntity } from '../entities/creator-drama-asset.entity';
import { CreatorProjectSnapshotEntity } from '../entities/creator-project-snapshot.entity';

const MEMBER_ID = 1;
const PROJECT_ID = 'p1';
const EPISODE_ID = 'ep1';

describe('DramaEpisodeService · 分集数据保存（#8/#9/#10/#11）', () => {
  let service: DramaEpisodeService;
  let dramaEpisodeRepo: any;
  let dramaEpisodeDataRepo: any;
  let episodeRepo: any;
  let episodeDataRepo: any;
  let projectRepo: any;
  let assetRepo: any;
  let manager: any;

  const mkRepo = () => ({
    find: jest.fn().mockResolvedValue([]),
    findOne: jest.fn().mockResolvedValue(null),
    create: jest.fn((d: any) => ({ ...d })),
    save: jest.fn(async (d: any) => ({ ...d })),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    delete: jest.fn().mockResolvedValue({ affected: 0 }),
    remove: jest.fn().mockResolvedValue(undefined),
    count: jest.fn().mockResolvedValue(0),
  });

  beforeEach(() => {
    dramaEpisodeRepo = mkRepo();
    dramaEpisodeDataRepo = mkRepo();
    episodeRepo = mkRepo();
    episodeDataRepo = mkRepo();
    assetRepo = mkRepo();
    manager = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((d: any) => ({ ...d })),
      save: jest.fn(async (d: any) => ({ ...d })),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      delete: jest.fn().mockResolvedValue({ affected: 0 }),
      remove: jest.fn().mockResolvedValue(undefined),
      count: jest.fn().mockResolvedValue(0),
      getRepository: jest.fn((entity: any) => {
        if (entity === CreatorDramaEpisodeEntity) return dramaEpisodeRepo;
        if (entity === CreatorDramaEpisodeDataEntity) return dramaEpisodeDataRepo;
        if (entity === CreatorEpisodeEntity) return episodeRepo;
        if (entity === CreatorEpisodeDataEntity) return episodeDataRepo;
        if (entity === CreatorDramaAssetEntity) return assetRepo;
        return mkRepo();
      }),
    };
    projectRepo = {
      ...mkRepo(),
      manager: {
        transaction: jest.fn(async (cb: any) => cb(manager)),
      },
    };
    // 分集存在 + 归属校验通过
    dramaEpisodeRepo.findOne.mockResolvedValue({
      id: EPISODE_ID,
      project_id: PROJECT_ID,
      member_id: MEMBER_ID,
      scene_count: 12,
    });
    projectRepo.findOne.mockResolvedValue({
      id: PROJECT_ID,
      member_id: MEMBER_ID,
    });

    service = new DramaEpisodeService(
      dramaEpisodeRepo as unknown as Repository<CreatorDramaEpisodeEntity>,
      dramaEpisodeDataRepo as unknown as Repository<CreatorDramaEpisodeDataEntity>,
      episodeRepo as unknown as Repository<CreatorEpisodeEntity>,
      episodeDataRepo as unknown as Repository<CreatorEpisodeDataEntity>,
      projectRepo as unknown as Repository<CreatorProjectEntity>,
      assetRepo as unknown as Repository<CreatorDramaAssetEntity>,
    );
  });

  describe('#8 版本冲突时片段行不得被删除', () => {
    it('expectedVersion 不匹配 ⇒ 抛 409 且未触碰任何片段行', async () => {
      // 已有 episode_data 行，版本 v5；客户端带 v3（陈旧）
      dramaEpisodeDataRepo.findOne.mockResolvedValue({
        id: 'ed1',
        episode_id: EPISODE_ID,
        version: 5,
        edit_count: 1,
        data: { episodes: [{ scene_id: 's1' }] },
      });
      // 片段行存在（clear 会把它们删掉）
      manager.findOne.mockResolvedValue({ id: 's1', episode_id: EPISODE_ID });

      await expect(
        service.saveDramaEpisodeData(MEMBER_ID, EPISODE_ID, {
          data: { episodes: [], episodesIntent: 'clear' },
          expectedVersion: 3,
        }),
      ).rejects.toBeInstanceOf(ConflictException);

      // 关键：片段相关的删除/更新**一次都没发生**
      expect(manager.delete).not.toHaveBeenCalled();
      expect(manager.remove).not.toHaveBeenCalled();
      expect(dramaEpisodeRepo.update).not.toHaveBeenCalled();
      expect(dramaEpisodeDataRepo.update).not.toHaveBeenCalled();
    });

    it('版本一致 ⇒ 正常写入并推进版本号', async () => {
      dramaEpisodeDataRepo.findOne.mockResolvedValue({
        id: 'ed1',
        episode_id: EPISODE_ID,
        version: 5,
        edit_count: 2,
        data: {},
      });
      const res = await service.saveDramaEpisodeData(MEMBER_ID, EPISODE_ID, {
        data: { summary: 'x' },
        expectedVersion: 5,
      });
      expect(res.version).toBe(6);
      expect(dramaEpisodeDataRepo.update).toHaveBeenCalled();
    });
  });

  describe('#9 scene_count 必须落新值（不被 save(episode) 写回旧值）', () => {
    it('clear ⇒ scene_count 更新为 0，且不再整体 save 陈旧实体', async () => {
      await service.saveDramaEpisodeData(MEMBER_ID, EPISODE_ID, {
        data: { episodes: [], episodesIntent: 'clear' },
      });
      const updateCalls = dramaEpisodeRepo.update.mock.calls;
      expect(updateCalls.length).toBeGreaterThan(0);
      // 存在一次 scene_count: 0 的定向更新
      const sceneCountCalls = updateCalls.filter(
        (c: any[]) => c[1] && typeof c[1].scene_count === 'number',
      );
      expect(sceneCountCalls.length).toBeGreaterThan(0);
      expect(sceneCountCalls[0][1].scene_count).toBe(0);
      // ⚠️ 旧实现会用 save(整个陈旧实体) 把内存里的旧 scene_count 写回 ⇒ 现在不应发生
      const savedEpisodes = dramaEpisodeRepo.save.mock.calls.filter(
        (c: any[]) => c[0] && c[0].id === EPISODE_ID && 'scene_count' in c[0],
      );
      expect(savedEpisodes.length).toBe(0);
    });

    it('replace ⇒ scene_count 更新为新片段数', async () => {
      manager.findOne.mockResolvedValue(null); // 该片段不存在 ⇒ 新建
      await service.saveDramaEpisodeData(MEMBER_ID, EPISODE_ID, {
        data: {
          episodes: [
            { title: '片段1' },
            { title: '片段2' },
          ],
          episodesIntent: 'replace',
        },
      });
      const sceneCountCalls = dramaEpisodeRepo.update.mock.calls.filter(
        (c: any[]) => c[1] && typeof c[1].scene_count === 'number',
      );
      expect(sceneCountCalls.length).toBeGreaterThan(0);
      expect(sceneCountCalls[0][1].scene_count).toBe(2);
    });
  });

  describe('#10 被回收（软删）的资产行能被复活', () => {
    it('查询既有资产**不过滤软删行** + 更新时显式复活', async () => {
      assetRepo.find.mockResolvedValue([]);
      await service.bulkSaveProjectAssets(MEMBER_ID, PROJECT_ID, {
        assets: [
          {
            id: 'asset-1',
            category: 'character',
            asset_key: 'asset-1',
            episode_number: 0,
            data: { name: '赵木木' },
          },
        ],
      } as any);

      // 查询条件里**不得**有 deleted_at（否则软删行查不到 ⇒ 无法复活）
      const findWhere = assetRepo.find.mock.calls[0]?.[0]?.where;
      expect(findWhere).toBeDefined();
      expect(findWhere.deleted_at).toBeUndefined();
    });

    it('命中软删行时更新载荷带 deleted_at: null（复活）', async () => {
      // 既有行（软删态）
      assetRepo.find.mockResolvedValue([
        {
          id: 'asset-1',
          category: 'character',
          asset_key: 'asset-1',
          episode_number: 0,
          version: 3,
          edit_count: 1,
          data: { name: '赵木木' },
          deleted_at: new Date(),
        },
      ]);
      await service.bulkSaveProjectAssets(MEMBER_ID, PROJECT_ID, {
        assets: [
          {
            id: 'asset-1',
            category: 'character',
            asset_key: 'asset-1',
            episode_number: 0,
            data: { name: '赵木木' },
          },
        ],
      } as any);

      const updateCalls = assetRepo.update.mock.calls;
      expect(updateCalls.length).toBeGreaterThan(0);
      const reviveCall = updateCalls.find((c: any[]) => 'deleted_at' in (c[1] || {}));
      expect(reviveCall).toBeDefined();
      expect(reviveCall![1].deleted_at).toBeNull();
    });
  });

  describe('#11 本集自己的分集级快照不算存活引用', () => {
    it('快照查询排除本集（episode_id 为本集的行）', async () => {
      // 让 delete 分集流程走到回收扫描：直接调用私有方法
      const managerFind = manager.find;
      await (service as any).reclaimEpisodeOwnedAssets(
        manager,
        MEMBER_ID,
        PROJECT_ID,
        { id: 'ep1' },
        [],
      );
      const snapshotCall = managerFind.mock.calls.find((c: any[]) =>
        c[0] === CreatorProjectSnapshotEntity,
      );
      expect(snapshotCall).toBeDefined();
      // 必须带 episode_id 条件（排除本集）
      expect(snapshotCall![1].where).toHaveProperty('episode_id');
    });
  });
});
