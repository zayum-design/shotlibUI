import { OrphanAssetCleanupService } from './orphan-asset-cleanup.service';
import { AppConfigService } from '@/shared/config/config.service';
import { CloudStorageService } from '../../modules/workspace/application/services/cloud-storage.service';
import { AiAssetProxyService } from './ai-asset-proxy.service';
import { ImageAssetService } from './image-asset.service';

const PREFIX = 'uploads/ai-assets/1/drama/p1/';

describe('OrphanAssetCleanupService', () => {
  let service: OrphanAssetCleanupService;
  let listObjects: jest.Mock;
  let deleteObjects: jest.Mock;
  let repos: Record<string, any>;

  const buildService = (mode: 'oss' | 'local' = 'oss') => {
    listObjects = jest.fn().mockResolvedValue([]);
    deleteObjects = jest.fn().mockResolvedValue(0);
    repos = {
      dramaAsset: { find: jest.fn().mockResolvedValue([]) },
      episodeData: { find: jest.fn().mockResolvedValue([]) },
      projectData: { find: jest.fn().mockResolvedValue([]) },
      sceneData: { find: jest.fn().mockResolvedValue([]) },
      scene: { find: jest.fn().mockResolvedValue([]) },
      dramaEpisode: { find: jest.fn().mockResolvedValue([]) },
      snapshot: { find: jest.fn().mockResolvedValue([]) },
      llmTask: { find: jest.fn().mockResolvedValue([]) },
    };
    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'upload.mode') return mode;
        if (key === 'upload.ossProvider') return 'aliyun';
        return undefined;
      }),
    } as unknown as AppConfigService;
    const cloudStorageService = {
      listObjects,
      deleteObjects,
    } as unknown as CloudStorageService;
    const aiAssetProxyService = {
      getAssetPrefix: jest.fn(() => PREFIX),
    } as unknown as AiAssetProxyService;
    const imageAssetService = {
      assertProjectOwnership: jest.fn().mockResolvedValue(undefined),
    } as unknown as ImageAssetService;
    return new OrphanAssetCleanupService(
      configService,
      cloudStorageService,
      aiAssetProxyService,
      imageAssetService,
      repos.dramaAsset as any,
      repos.episodeData as any,
      repos.projectData as any,
      repos.sceneData as any,
      repos.scene as any,
      repos.dramaEpisode as any,
      repos.snapshot as any,
      repos.llmTask as any,
    );
  };

  describe('keyFromUrl', () => {
    it('应从完整 URL 中提取本项目前缀下的相对 key', () => {
      const svc = buildService();
      expect(
        (svc as any).keyFromUrl(
          `https://local-dev.shotlib.com/${PREFIX}image/a.png`,
          PREFIX,
        ),
      ).toBe('image/a.png');
    });

    it('应兼容相对路径与裸 key', () => {
      const svc = buildService();
      expect((svc as any).keyFromUrl(`/${PREFIX}video/b.mp4`, PREFIX)).toBe(
        'video/b.mp4',
      );
      expect((svc as any).keyFromUrl(`${PREFIX}image/c.png`, PREFIX)).toBe(
        'image/c.png',
      );
    });

    it('应忽略查询串与锚点', () => {
      const svc = buildService();
      expect(
        (svc as any).keyFromUrl(
          `https://x.com/${PREFIX}image/d.png?token=1#frag`,
          PREFIX,
        ),
      ).toBe('image/d.png');
    });

    it('不属于本项目前缀的地址应返回 null(不误伤其它项目)', () => {
      const svc = buildService();
      expect(
        (svc as any).keyFromUrl(
          'https://local-dev.shotlib.com/uploads/ai-assets/1/drama/OTHER/image/e.png',
          PREFIX,
        ),
      ).toBeNull();
      expect(
        (svc as any).keyFromUrl(
          'https://local-dev.shotlib.com/uploads/1/drama/portrait/f.png',
          PREFIX,
        ),
      ).toBeNull();
      expect((svc as any).keyFromUrl('', PREFIX)).toBeNull();
    });
  });

  describe('cleanup（OSS 模式）', () => {
    it('只删除未被任何库行引用的对象', async () => {
      const svc = buildService('oss');
      // 库行里引用了 image/keep.png 与 video/keep.mp4
      repos.dramaAsset.find.mockResolvedValue([
        { data: { original_url: `https://x.com/${PREFIX}image/keep.png` } },
      ]);
      repos.episodeData.find.mockResolvedValue([
        { data: { generatedVideoUrl: `https://x.com/${PREFIX}video/keep.mp4` } },
      ]);
      listObjects.mockResolvedValue([
        'image/keep.png',
        'video/keep.mp4',
        'image/orphan.png',
        'video/orphan.mp4',
      ]);
      deleteObjects.mockResolvedValue(2);

      const result = await svc.cleanup(1, 'p1');

      expect(result.scanned).toBe(4);
      expect(result.kept).toBe(2);
      expect(result.deleted).toBe(2);
      // 只删孤儿，存活对象不动
      expect(deleteObjects).toHaveBeenCalledTimes(1);
      expect(deleteObjects.mock.calls[0][2].sort()).toEqual([
        'image/orphan.png',
        'video/orphan.mp4',
      ]);
    });

    it('资产行、分集数据、项目数据、片段数据、封面、快照、生成任务的引用都要计入存活集合', async () => {
      const svc = buildService('oss');
      const url = (k: string) => `https://x.com/${PREFIX}${k}`;
      repos.dramaAsset.find.mockResolvedValue([{ data: { u: url('a.png') } }]);
      repos.projectData.find.mockResolvedValue([{ data: { u: url('b.png') } }]);
      repos.episodeData.find.mockResolvedValue([{ data: { u: url('c.png') } }]);
      repos.sceneData.find.mockResolvedValue([{ data: { u: url('d.png') } }]);
      repos.scene.find.mockResolvedValue([{ cover_url: url('e.png') }]);
      repos.dramaEpisode.find.mockResolvedValue([{ cover_url: url('f.png') }]);
      repos.snapshot.find.mockResolvedValue([{ data: { u: url('g.png') } }]);
      repos.llmTask.find.mockResolvedValue([
        { request_data: { ref: url('h.png') }, response_data: null },
      ]);
      listObjects.mockResolvedValue([
        'a.png',
        'b.png',
        'c.png',
        'd.png',
        'e.png',
        'f.png',
        'g.png',
        'h.png',
        'orphan.png',
      ]);
      deleteObjects.mockResolvedValue(1);

      const result = await svc.cleanup(1, 'p1');

      expect(result.kept).toBe(8);
      expect(result.deleted).toBe(1);
      expect(deleteObjects.mock.calls[0][2]).toEqual(['orphan.png']);
    });

    it('嵌套在 JSON 里的引用（参考附件/参考音频数组）也要计入存活集合', async () => {
      const svc = buildService('oss');
      repos.episodeData.find.mockResolvedValue([
        {
          data: {
            episodes: [
              {
                shots: [
                  {
                    referenceAssets: [
                      { type: 'image', assetId: `https://x.com/${PREFIX}image/att.png` },
                    ],
                    referenceAudios: [`https://x.com/${PREFIX}audio/a.mp3`],
                  },
                ],
              },
            ],
          },
        },
      ]);
      listObjects.mockResolvedValue(['image/att.png', 'audio/a.mp3', 'image/x.png']);
      deleteObjects.mockResolvedValue(1);

      const result = await svc.cleanup(1, 'p1');

      expect(result.kept).toBe(2);
      expect(deleteObjects.mock.calls[0][2]).toEqual(['image/x.png']);
    });

    it('项目归属校验失败时应直接抛错(不删除任何对象)', async () => {
      const svc = buildService('oss');
      (svc as any).imageAssetService.assertProjectOwnership = jest
        .fn()
        .mockRejectedValue(new Error('无权操作此项目'));
      listObjects.mockResolvedValue(['image/a.png']);

      await expect(svc.cleanup(1, 'p1')).rejects.toThrow('无权操作此项目');
      expect(listObjects).not.toHaveBeenCalled();
      expect(deleteObjects).not.toHaveBeenCalled();
    });

    it('列举失败时应返回零删除而不是抛错', async () => {
      const svc = buildService('oss');
      listObjects.mockRejectedValue(new Error('OSS 不可用'));

      const result = await svc.cleanup(1, 'p1');

      expect(result.deleted).toBe(0);
      expect(result.scanned).toBe(0);
      expect(deleteObjects).not.toHaveBeenCalled();
    });
  });
});
