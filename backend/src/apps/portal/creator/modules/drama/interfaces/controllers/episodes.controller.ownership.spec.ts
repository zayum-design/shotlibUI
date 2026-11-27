/**
 * episodes.controller.ownership.spec.ts — 片段级接口「登录隔离」归属校验的回归测试
 *
 * 背景（2026-11-26）：给 IR / 视频任务等片段级接口加归属校验时，拿**片段 id** 去查了
 * **分集表**（creator_drama_episodes），而片段 id 只存在于 creator_drama_scene_data.data->>'id'
 * ⇒ 本人请求也全部 404。当时的 spec 不触达校验，没能拦住。本 spec 专门守这条口径：
 *   1. 校验查的是片段数据表（data->>'id' + member_id），不碰分集表；
 *   2. 视频任务查询 / 取消还要认 instant 项目 id（即时创作把项目 id 当 :id 传）；
 *   3. 同一片段 id 多行、重复 id、空值、非 uuid 的边界。
 *
 * 用假仓储，不连库、不连网。
 */
import { NotFoundException } from '@nestjs/common';
import { EpisodesController } from './episodes.controller';
// 直接引用真实实体类（只定义类、无副作用）：用来区分校验代码「取的是哪个仓库」
import { CreatorEpisodeDataEntity } from '@/modules/workspace/project-sync/entities/creator-episode-data.entity';
import { CreatorInstantProjectEntity } from '@/modules/workspace/project-sync/entities/creator-instant-project.entity';

const ME = 7;
const EP1 = '11111111-1111-4111-8111-111111111111';
const EP2 = '22222222-2222-4222-8222-222222222222';
const EP3 = '33333333-3333-4333-8333-333333333333';
const INSTANT_PROJECT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

interface FakeOptions {
  /** 该会员在片段数据表里的行（允许重复，模拟同一片段 id 多行） */
  dramaRows: string[];
  /** 该会员的 instant 项目 id */
  instantProjectIds: string[];
}

/** 记录查询调用，便于断言「查了哪张表、带了什么条件」 */
function buildController(opts: FakeOptions) {
  const sceneQueries: Array<{ wheres: string[]; params: Record<string, any> }> = [];
  const instantQueries: any[] = [];
  const sceneDataRepo = {
    createQueryBuilder: () => {
      const state = { wheres: [] as string[], params: {} as Record<string, any> };
      sceneQueries.push(state);
      const qb = {
        select: () => qb,
        where: (cond: string, params?: Record<string, any>) => {
          state.wheres.push(cond);
          Object.assign(state.params, params);
          return qb;
        },
        andWhere: (cond: string, params?: Record<string, any>) => {
          state.wheres.push(cond);
          Object.assign(state.params, params);
          return qb;
        },
        getRawMany: async () => {
          const wanted: string[] = state.params.uuids || [];
          // 只回「member_id 过滤后」的行：入参里的 memberId 不参与模拟，由断言保证它被带上
          return opts.dramaRows
            .filter((eid) => wanted.includes(eid))
            .map((eid) => ({ eid }));
        },
      };
      return qb;
    },
  };
  const instantRepo = {
    findOne: async (q: any) => {
      instantQueries.push(q);
      // 项目属于会员 ME：别的会员来查就拿不到
      return q.where.member_id === ME && opts.instantProjectIds.includes(q.where.id)
        ? { id: q.where.id }
        : null;
    },
  };
  const episodeTableRepo = {
    // 分集表：新口径下**不应该**被触碰
    findOne: jest.fn(),
    find: jest.fn(),
    manager: {
      getRepository: (entity: any) =>
        entity === CreatorEpisodeDataEntity
          ? sceneDataRepo
          : entity === CreatorInstantProjectEntity
            ? instantRepo
            : (() => {
                throw new Error('归属校验取了预期之外的仓库');
              })(),
    },
  };
  const controller: any = Object.create(EpisodesController.prototype);
  controller.dramaEpisodeRepo = episodeTableRepo;
  return { controller, sceneQueries, instantQueries, episodeTableRepo };
}

const notFound = (p: Promise<unknown>) =>
  expect(p).rejects.toThrow(new NotFoundException('分集不存在'));

describe('EpisodesController 片段级接口的登录隔离校验', () => {
  describe('IR 系列（assertEpisodeOwned / assertEpisodesOwned）', () => {
    it('本人的片段 → 放行，且查的是片段数据表而不是分集表', async () => {
      const { controller, sceneQueries, episodeTableRepo } = buildController({
        dramaRows: [EP1, EP2],
        instantProjectIds: [],
      });
      await controller.assertEpisodeOwned(EP1, ME);

      expect(sceneQueries).toHaveLength(1);
      expect(sceneQueries[0].wheres).toEqual([
        'sd.member_id = :memberId',
        "sd.data->>'id' IN (:...uuids)",
      ]);
      expect(sceneQueries[0].params).toEqual({ memberId: ME, uuids: [EP1] });
      // 关键回归点：不能再去分集表按 id 查
      expect(episodeTableRepo.findOne).not.toHaveBeenCalled();
      expect(episodeTableRepo.find).not.toHaveBeenCalled();
    });

    it('不是本人的片段 → 404「分集不存在」（不区分无权与不存在）', async () => {
      const { controller } = buildController({ dramaRows: [EP2], instantProjectIds: [] });
      await notFound(controller.assertEpisodeOwned(EP1, ME));
    });

    it('非 uuid 的 id → 直接 404，不查库', async () => {
      const { controller, sceneQueries } = buildController({ dramaRows: [], instantProjectIds: [] });
      await notFound(controller.assertEpisodeOwned('not-a-uuid', ME));
      await notFound(controller.assertEpisodeOwned("x' OR 1=1 --", ME));
      expect(sceneQueries).toHaveLength(0);
    });

    it('空 id → 可选路径，放行且不查库', async () => {
      const { controller, sceneQueries } = buildController({ dramaRows: [], instantProjectIds: [] });
      await controller.assertEpisodeOwned(undefined, ME);
      await controller.assertEpisodeOwned(null, ME);
      await controller.assertEpisodeOwned('', ME);
      expect(sceneQueries).toHaveLength(0);
    });

    it('批量：全部是本人的 → 一次查询放行，重复 id 与空值先剔除', async () => {
      const { controller, sceneQueries } = buildController({
        dramaRows: [EP1, EP2],
        instantProjectIds: [],
      });
      await controller.assertEpisodesOwned([EP1, EP2, EP1, undefined, null, ''], ME);

      expect(sceneQueries).toHaveLength(1);
      expect(sceneQueries[0].params.uuids).toEqual([EP1, EP2]);
    });

    it('批量：任一 id 不是本人的 → 整批 404', async () => {
      const { controller } = buildController({ dramaRows: [EP1, EP2], instantProjectIds: [] });
      await notFound(controller.assertEpisodesOwned([EP1, EP2, EP3], ME));
    });

    it('批量：同一个片段 id 在库里对应多行（存量实测有 1 例）→ 不能因行数多于 id 数而误判', async () => {
      const { controller } = buildController({ dramaRows: [EP1, EP1, EP2], instantProjectIds: [] });
      await expect(
        controller.assertEpisodesOwned([EP1, EP2], ME),
      ).resolves.toBeUndefined();
    });

    it('批量：全是空值 → 放行且不查库', async () => {
      const { controller, sceneQueries } = buildController({ dramaRows: [], instantProjectIds: [] });
      await controller.assertEpisodesOwned([undefined, null], ME);
      expect(sceneQueries).toHaveLength(0);
    });
  });

  describe('视频任务查询 / 取消（assertVideoTaskContextOwned）', () => {
    it('drama 片段（本人的）→ 放行', async () => {
      const { controller } = buildController({ dramaRows: [EP1], instantProjectIds: [] });
      await expect(controller.assertVideoTaskContextOwned(EP1, ME)).resolves.toBeUndefined();
    });

    it('instant 项目 id（本人的）→ 放行：即时创作把项目 id 当 :id 传', async () => {
      const { controller, sceneQueries } = buildController({
        dramaRows: [],
        instantProjectIds: [INSTANT_PROJECT],
      });
      await expect(
        controller.assertVideoTaskContextOwned(INSTANT_PROJECT, ME),
      ).resolves.toBeUndefined();
      // 项目表先命中，不必再去解析片段数据
      expect(sceneQueries).toHaveLength(0);
    });

    it('既不是本人的片段、也不是本人的项目 → 404', async () => {
      const { controller } = buildController({ dramaRows: [EP2], instantProjectIds: [] });
      await notFound(controller.assertVideoTaskContextOwned(EP1, ME));
    });

    it('instant 项目属于别的会员 → 404', async () => {
      const { controller } = buildController({ dramaRows: [], instantProjectIds: [INSTANT_PROJECT] });
      // findOne 的模拟按 member_id 判定：换成别的会员就拿不到项目
      await notFound(controller.assertVideoTaskContextOwned(INSTANT_PROJECT, ME + 1));
    });

    it('非 uuid 或空 → 404，不查库', async () => {
      const { controller, sceneQueries, instantQueries } = buildController({
        dramaRows: [],
        instantProjectIds: [],
      });
      await notFound(controller.assertVideoTaskContextOwned('not-a-uuid', ME));
      await notFound(controller.assertVideoTaskContextOwned(undefined, ME));
      await notFound(controller.assertVideoTaskContextOwned('', ME));
      expect(instantQueries).toHaveLength(0);
      expect(sceneQueries).toHaveLength(0);
    });
  });
});
