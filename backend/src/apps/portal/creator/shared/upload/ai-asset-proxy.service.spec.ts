import { AiAssetProxyService } from './ai-asset-proxy.service';
import { AppConfigService } from '@/shared/config/config.service';
import { CloudStorageService } from '../../modules/workspace/cloud-storage.service';
import { ImageAssetService } from './image-asset.service';
import { Repository } from 'typeorm';
import { AiAssetNameAllocationEntity } from './ai-asset-name-allocation.entity';
import { fetchAssetBuffer } from './asset-fetch.util';

// 转存下载走网络：单测里 mock 掉，避免真实回源
jest.mock('./asset-fetch.util', () => ({
  fetchAssetBuffer: jest.fn(async () => Buffer.from('FAKE_IMAGE')),
}));

describe('AiAssetProxyService', () => {
  let service: AiAssetProxyService;
  let allocationRepo: any;
  let cloudStorageService: any;

  beforeEach(() => {
    const configService = {
      get: jest.fn().mockReturnValue('http://localhost:3000'),
    } as unknown as AppConfigService;
    cloudStorageService = { objectExists: jest.fn() };
    const imageAssetService = {} as ImageAssetService;
    allocationRepo = { findOne: jest.fn(), insert: jest.fn() };
    service = new AiAssetProxyService(
      configService,
      cloudStorageService as CloudStorageService,
      imageAssetService,
      allocationRepo as Repository<AiAssetNameAllocationEntity>,
    );
  });

  it('data: URI 应解码并转存为文件 URL，不再原样返回 base64', async () => {
    const uploadSpy = jest
      .spyOn(service as any, 'uploadBufferToStorage')
      .mockResolvedValue('http://localhost:3000/uploads/ai-assets/1/drama/p1/image/ai_x.png');

    // "ABC" 的 base64
    const result = await service.proxyUrl(
      'data:image/png;base64,QUJD',
      'image',
      1,
      'drama',
      'p1',
    );

    expect(uploadSpy).toHaveBeenCalledTimes(1);
    const [moduleName, filename, buffer, userId, projectType, projectId] =
      uploadSpy.mock.calls[0];
    expect(moduleName).toBe('image');
    expect(filename).toMatch(/^ai_\d+_[0-9a-f]+\.png$/);
    expect((buffer as Buffer).toString()).toBe('ABC');
    expect(userId).toBe(1);
    expect(projectType).toBe('drama');
    expect(projectId).toBe('p1');
    expect(result).toBe(
      'http://localhost:3000/uploads/ai-assets/1/drama/p1/image/ai_x.png',
    );
  });

  it('视频无法识别 MIME 时缺省使用 mp4 而不是 bin', async () => {
    const uploadSpy = jest
      .spyOn(service as any, 'uploadBufferToStorage')
      .mockResolvedValue('http://localhost:3000/video.mp4');

    await service.proxyUrl(
      'data:application/octet-stream;base64,QUJD',
      'video',
      1,
      'drama',
      'p1',
    );

    expect(uploadSpy.mock.calls[0][1]).toMatch(/^ai_\d+_[0-9a-f]+\.mp4$/);
  });

  it('转存失败时应降级返回原 data URI（不阻断生成流程）', async () => {
    jest
      .spyOn(service as any, 'uploadBufferToStorage')
      .mockRejectedValue(new Error('磁盘满'));

    const dataUri = 'data:image/png;base64,QUJD';
    const result = await service.proxyUrl(dataUri, 'image', 1, 'drama', 'p1');

    expect(result).toBe(dataUri);
  });

  it('非法格式的 data URI 应原样返回', async () => {
    const uploadSpy = jest.spyOn(service as any, 'uploadBufferToStorage');

    const badUri = 'data:text/plain,hello';
    const result = await service.proxyUrl(badUri, 'image');

    expect(result).toBe(badUri);
    expect(uploadSpy).not.toHaveBeenCalled();
  });

  it('多产物命名使用 taskId + 输出下标作为独立幂等键', async () => {
    const proxySpy = jest
      .spyOn(service, 'proxyUrl')
      .mockResolvedValue('https://oss/video.mp4');
    await service.proxyUrls(
      ['https://vendor/1.mp4', 'https://vendor/2.mp4'],
      'video',
      1,
      'drama',
      'p1',
      {
        subdirectory: 'E05',
        baseName: 'ep_2_minimax-h3-r2v-turbo-fast_720p',
        idempotencyKey: 'task-1',
      },
    );

    expect(proxySpy.mock.calls.map((call) => call[5]?.idempotencyKey)).toEqual([
      'task-1:0',
      'task-1:1',
    ]);
  });

  it('确定性命名首版使用基础名并登记完整 storage_key', async () => {
    allocationRepo.findOne.mockResolvedValue(null);
    cloudStorageService.objectExists.mockResolvedValue(false);
    const result = await (service as any).allocateVersionedFilename(
      'uploads/ai-assets/1/drama/p1/video/E05',
      {
        baseName: 'ep_2_minimax-h3-r2v-turbo-fast_720p',
        idempotencyKey: 'task-1:0',
      },
      'mp4',
      'oss',
      'aliyun',
    );

    expect(result).toBe('ep_2_minimax-h3-r2v-turbo-fast_720p.mp4');
    expect(allocationRepo.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        version: 1,
        storage_key:
          'uploads/ai-assets/1/drama/p1/video/E05/ep_2_minimax-h3-r2v-turbo-fast_720p.mp4',
      }),
    );
  });

  it('相同任务重启后直接复用原版本，不再次登记', async () => {
    allocationRepo.findOne.mockResolvedValue({
      storage_key:
        'uploads/ai-assets/1/drama/p1/video/E05/ep_2_model_720p_v2.mp4',
      version: 2,
    });
    const result = await (service as any).allocateVersionedFilename(
      'uploads/ai-assets/1/drama/p1/video/E05',
      { baseName: 'ep_2_model_720p', idempotencyKey: 'task-1:0' },
      'mp4',
      'oss',
      'aliyun',
    );

    expect(result).toBe('ep_2_model_720p_v2.mp4');
    expect(allocationRepo.insert).not.toHaveBeenCalled();
    expect(cloudStorageService.objectExists).not.toHaveBeenCalled();
  });

  it('上线前遗留同名对象存在时跳到 _v2', async () => {
    allocationRepo.findOne.mockResolvedValue(null);
    cloudStorageService.objectExists
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const result = await (service as any).allocateVersionedFilename(
      'uploads/ai-assets/1/drama/p1/video/E05',
      { baseName: 'ep_2_model_720p', idempotencyKey: 'task-2:0' },
      'mp4',
      'oss',
      'aliyun',
    );

    expect(result).toBe('ep_2_model_720p_v2.mp4');
  });

  it('并发登记 storage_key 冲突时递增版本而非覆盖', async () => {
    allocationRepo.findOne.mockResolvedValue(null);
    allocationRepo.insert
      .mockRejectedValueOnce({ code: '23505' })
      .mockResolvedValueOnce(undefined);
    cloudStorageService.objectExists.mockResolvedValue(false);
    const result = await (service as any).allocateVersionedFilename(
      'uploads/ai-assets/1/drama/p1/video/E05',
      { baseName: 'ep_2_model_720p', idempotencyKey: 'task-3:0' },
      'mp4',
      'oss',
      'aliyun',
    );

    expect(result).toBe('ep_2_model_720p_v2.mp4');
    expect(allocationRepo.insert).toHaveBeenCalledTimes(2);
  });

  // ===== 导入转存白名单（2026-11-07 修复）=====
  // 原口径「URL 前缀 + 固定路径 /uploads/ai-assets/」把本站自己的其它资产路径
  // （用户上传的角色图、视频帧图）和跨 bucket 的旧数据全部拒掉 →
  // 「数据导入把资产转存到新的项目 id」整批失效。
  describe('导入转存白名单', () => {
    const CUSTOM_DOMAIN = 'https://local-dev.shotlib.com';
    const BUCKET = 'local-shotlib-test';

    const buildService = (transferSourceOrigins: string[] = []) => {
      const values: Record<string, any> = {
        'upload.baseUrl': '',
        'upload.ossProvider': 'aliyun',
        'storage.ossSquare': undefined,
      };
      const configService = {
        get: jest.fn((key: string) => values[key]),
        getOSSConfig: jest.fn(() => ({
          region: 'oss-cn-beijing',
          bucket: BUCKET,
          accessKeyId: 'ak',
          accessKeySecret: 'sk',
          endpoint: '',
          customDomain: CUSTOM_DOMAIN,
          transferSourceOrigins,
          enabled: true,
        })),
        getS3Config: jest.fn(() => ({ region: '', bucket: '', endpoint: '' })),
      } as unknown as AppConfigService;
      return new AiAssetProxyService(
        configService,
        { objectExists: jest.fn() } as unknown as CloudStorageService,
        { createFromUrl: jest.fn() } as unknown as ImageAssetService,
        { findOne: jest.fn(), insert: jest.fn() } as unknown as Repository<AiAssetNameAllocationEntity>,
      );
    };

    const isAllowed = (svc: AiAssetProxyService, url: string) =>
      (svc as any).isPlatformAssetUrl(
        url,
        (svc as any).getPlatformAssetOrigins(),
      );

    it('本站自定义域名下的 ai-assets 应允许转存', () => {
      const svc = buildService();
      expect(
        isAllowed(svc, `${CUSTOM_DOMAIN}/uploads/ai-assets/1/drama/p1/image/ai_x.png`),
      ).toBe(true);
    });

    it('本站域名下的用户上传角色图(/uploads/{uid}/drama/*)应允许转存', () => {
      const svc = buildService();
      expect(
        isAllowed(svc, `${CUSTOM_DOMAIN}/uploads/1/drama/portrait/1234-abcd.png`),
      ).toBe(true);
      expect(
        isAllowed(svc, `${CUSTOM_DOMAIN}/uploads/1/drama/fullbody/1234-abcd.png`),
      ).toBe(true);
      expect(
        isAllowed(svc, `${CUSTOM_DOMAIN}/uploads/1/drama/avatar/1234-abcd.png`),
      ).toBe(true);
    });

    it('本站域名下的视频帧图(/uploads/{uid}/image-assets/video-frame/*)应允许转存', () => {
      const svc = buildService();
      expect(
        isAllowed(svc, `${CUSTOM_DOMAIN}/uploads/1/image-assets/video-frame/1234-abcd.jpg`),
      ).toBe(true);
    });

    it('非本站域名应拒绝(防止借导入转存 SSRF 任取外站资源)', () => {
      const svc = buildService();
      expect(isAllowed(svc, 'https://evil.example.com/uploads/ai-assets/1/a.png')).toBe(false);
      expect(isAllowed(svc, 'https://cdn.example.com/uploads/x.png')).toBe(false);
    });

    it('后缀伪装域名应拒绝(cdn.example.com.evil.com 不等于 cdn.example.com)', () => {
      const svc = buildService();
      expect(
        isAllowed(svc, 'https://local-dev.shotlib.com.evil.com/uploads/ai-assets/1/a.png'),
      ).toBe(false);
    });

    it('本站域名下的非静态资源路径(/api/...)应拒绝', () => {
      const svc = buildService();
      expect(isAllowed(svc, `${CUSTOM_DOMAIN}/api/creator/projects/x`)).toBe(false);
      expect(isAllowed(svc, `${CUSTOM_DOMAIN}/uploads/../api/secret`)).toBe(false);
    });

    it('官方 bucket 域名(跨 bucket 导入旧数据)应允许', () => {
      const svc = buildService();
      expect(
        isAllowed(
          svc,
          'https://chuan-cool-0260708.oss-cn-beijing.aliyuncs.com/uploads/ai-assets/2/drama/p1/video/a.mp4',
        ),
      ).toBe(true);
    });

    it('管理员显式声明的额外来源 origin 应允许(未声明则拒绝)', () => {
      const svc = buildService();
      const svc2 = buildService(['https://old-server.example.com']);
      expect(isAllowed(svc2, 'https://old-server.example.com/uploads/ai-assets/1/a.png')).toBe(true);
      expect(isAllowed(svc, 'https://old-server.example.com/uploads/ai-assets/1/a.png')).toBe(false);
    });

    it('相对路径 /uploads/... (本地存储模式)应允许', () => {
      const svc = buildService();
      expect(isAllowed(svc, '/uploads/ai-assets/1/drama/p1/image/a.png')).toBe(true);
    });

    it('同一 URL 多次提交只转存一次(避免重复下载/重复建行)', async () => {
      const svc = buildService();
      (fetchAssetBuffer as jest.Mock).mockResolvedValue(Buffer.from('FAKE_IMAGE'));
      const uploadSpy = jest
        .spyOn(svc as any, 'uploadBufferToStorage')
        .mockResolvedValue(`${CUSTOM_DOMAIN}/uploads/ai-assets/1/drama/new/image/a.png`);
      const createSpy = jest
        .spyOn((svc as any).imageAssetService, 'createFromUrl')
        .mockResolvedValue({ id: 'asset-1' } as any);

      const results = await svc.transferAssets(
        [
          { url: `${CUSTOM_DOMAIN}/uploads/ai-assets/1/drama/p1/image/a.png`, assetType: 'scene_image' },
          { url: `${CUSTOM_DOMAIN}/uploads/ai-assets/1/drama/p1/image/a.png`, assetType: 'character_image' },
        ],
        { userId: 1, projectId: 'new-project' },
      );

      expect(uploadSpy).toHaveBeenCalledTimes(1);
      expect(createSpy).toHaveBeenCalledTimes(1);
      // 对外契约：结果与入参顺序一致（两条都拿到同一份转存结果）
      expect(results).toHaveLength(2);
      expect(results[0].assetId).toBe('asset-1');
      expect(results[1].assetId).toBe('asset-1');
      expect(results[0].url).toBe(results[1].url);
    });

    it('非平台地址应返回错误而不是抛异常', async () => {
      const svc = buildService();
      const results = await svc.transferAssets(
        [{ url: 'https://evil.example.com/uploads/ai-assets/1/a.png', assetType: 'character_image' }],
        { userId: 1, projectId: 'new-project' },
      );
      expect(results).toHaveLength(1);
      expect(results[0].error).toContain('非本平台资产地址');
    });
  });
});
