import { AiAssetProxyService } from './ai-asset-proxy.service';
import { AppConfigService } from '@/shared/config/config.service';
import { CloudStorageService } from '../../modules/workspace/application/services/cloud-storage.service';
import { ImageAssetService } from './image-asset.service';
import { Repository } from 'typeorm';
import { AiAssetNameAllocationEntity } from './ai-asset-name-allocation.entity';
import { fetchAssetBuffer } from './asset-fetch.util';

// 转存下载走网络：单测里 mock 掉，避免真实回源
jest.mock('./asset-fetch.util', () => ({
  fetchAssetBuffer: jest.fn(async () => Buffer.from('FAKE_IMAGE')),
}));

// 厂商对象存储分支走 safeFetch（内含「DNS 解析后拦截私网/环回/链路本地」），
// ⇒ 单测里 mock DNS：① 不依赖真实网络（离线 CI 不会解析失败误报）；
//    ② 可构造「厂商域名解析到内网地址」的 SSRF 场景做回归。
// 工厂里不直接引用外部变量（jest.mock 工厂不允许），统一走 globalThis 取实现。
(globalThis as any).__shotlibDnsLookup = async () => [
  { address: '203.0.113.10', family: 4 },
];
jest.mock('dns', () => {
  const actual = jest.requireActual('dns');
  return {
    ...actual,
    promises: {
      ...actual.promises,
      lookup: (hostname: string, options?: any) =>
        (globalThis as any).__shotlibDnsLookup(hostname, options),
    },
  };
});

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

    it('同一 URL + 同一 assetType 多次提交只转存一次(避免重复下载/重复建行)', async () => {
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
          { url: `${CUSTOM_DOMAIN}/uploads/ai-assets/1/drama/p1/image/a.png`, assetType: 'character_image' },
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

    it('同一 URL + 不同 assetType 各自转存并建行（2026-11-21 复审 M18：去重键必须是 assetType+URL）', async () => {
      // 同一张图被角色/道具/场景以不同 assetType 引用 ⇒ 行上的 asset_type/metadata
      // （propId/sceneId 等）必须分别落到各自的行 ⇒ 只用 URL 做键会让归属信息丢失
      const svc = buildService();
      (fetchAssetBuffer as jest.Mock).mockResolvedValue(Buffer.from('FAKE_IMAGE'));
      const uploadSpy = jest
        .spyOn(svc as any, 'uploadBufferToStorage')
        .mockImplementation(async (_m: string, fileName: string) =>
          `${CUSTOM_DOMAIN}/uploads/ai-assets/1/drama/new/image/${fileName}`,
        );
      let seq = 0;
      const createSpy = jest
        .spyOn((svc as any).imageAssetService, 'createFromUrl')
        .mockImplementation(async () => ({ id: `asset-${++seq}` } as any));

      const url = `${CUSTOM_DOMAIN}/uploads/ai-assets/1/drama/p1/image/a.png`;
      const results = await svc.transferAssets(
        [
          { url, assetType: 'character_image' },
          { url, assetType: 'prop_image' },
          { url, assetType: 'scene_image' },
        ],
        { userId: 1, projectId: 'new-project' },
      );

      expect(uploadSpy).toHaveBeenCalledTimes(3);
      expect(createSpy).toHaveBeenCalledTimes(3);
      // 每条都拿到**自己的** assetId（不共用一行）
      expect(results).toHaveLength(3);
      expect(new Set(results.map((r) => r.assetId)).size).toBe(3);
      // 每个 assetType 都落到自己的行上（createFromUrl(userId, projectId, url, {asset_type})）
      const types = createSpy.mock.calls.map((c: any[]) => c[3]?.asset_type);
      expect(types).toEqual(['character_image', 'prop_image', 'scene_image']);
    });

    it('自定义域名带路径前缀时，其下的 /uploads/ 应放行，前缀之外不放行（M20）', () => {
      const PREFIXED = 'https://cdn.example.com/oss';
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
          customDomain: PREFIXED,
          transferSourceOrigins: [],
          enabled: true,
        })),
        getS3Config: jest.fn(() => ({ region: '', bucket: '', endpoint: '' })),
      } as unknown as AppConfigService;
      const svc = new AiAssetProxyService(
        configService,
        { objectExists: jest.fn() } as unknown as CloudStorageService,
        { createFromUrl: jest.fn() } as unknown as ImageAssetService,
        { findOne: jest.fn(), insert: jest.fn() } as unknown as Repository<AiAssetNameAllocationEntity>,
      );
      const allowed = (svc as any).getPlatformAssetOrigins();
      const isAllowed = (u: string) => (svc as any).isPlatformAssetUrl(u, allowed);

      // 前缀下的 uploads ⇒ 放行
      expect(isAllowed(`${PREFIXED}/uploads/ai-assets/1/drama/p1/image/a.png`)).toBe(true);
      // 前缀之外（根路径下的 uploads）⇒ 不放行（该 origin 的路径根是 /oss/uploads/）
      expect(isAllowed(`https://cdn.example.com/uploads/ai-assets/1/drama/p1/image/a.png`)).toBe(false);
      // 非静态资源路径 ⇒ 不放行
      expect(isAllowed(`${PREFIXED}/api/creator/projects/x`)).toBe(false);
      // 路径穿越 ⇒ URL 构造器已归一化 ⇒ 不放行
      expect(isAllowed(`${PREFIXED}/uploads/../api/secret`)).toBe(false);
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

    describe('厂商对象存储白名单（火山引擎 TOS）', () => {
      const TOS_URL =
        'https://ark-acg-cn-beijing.tos-cn-beijing.volces.com/doubao-seedream-5-0-pro/abc/Image/2105309091/xyz.jpeg' +
        '?X-Tos-Algorithm=TOS4-HMAC-SHA256&X-Tos-Credential=AKLT%2F20261119%2Fcn-beijing%2Ftos%2Frequest' +
        '&X-Tos-Date=20261119T150235Z&X-Tos-Expires=86400&X-Tos-Signature=deadbeef&X-Tos-SignedHeaders=host';

      // DNS 解析结果默认给公网地址；用例里可临时改成内网地址构造 SSRF 场景
      const resetDnsLookup = () => {
        (globalThis as any).__shotlibDnsLookup = async () => [
          { address: '203.0.113.10', family: 4 },
        ];
      };
      afterEach(resetDnsLookup);

      it('火山引擎 TOS 签名地址应放行（厂商私有路径，非 /uploads/）', () => {
        const svc = buildService();
        expect((svc as any).isVendorObjectStoreUrl(TOS_URL)).toBe(true);
      });

      it('后缀伪装域名应拒绝（不能借 .volces.com 结尾绕过）', () => {
        const svc = buildService();
        expect(
          (svc as any).isVendorObjectStoreUrl(
            'https://ark-acg-cn-beijing.tos-cn-beijing.volces.com.evil.com/doubao/abc.jpeg',
          ),
        ).toBe(false);
      });

      it('缺少 bucket 段的裸 TOS 域名应拒绝', () => {
        const svc = buildService();
        expect(
          (svc as any).isVendorObjectStoreUrl(
            'https://tos-cn-beijing.volces.com/doubao/abc.jpeg',
          ),
        ).toBe(false);
      });

      it('非 TOS 的外站地址应拒绝', () => {
        const svc = buildService();
        expect((svc as any).isVendorObjectStoreUrl('https://evil.example.com/a.jpeg')).toBe(false);
        expect((svc as any).isVendorObjectStoreUrl('https://cdn.example.com/tos-cn-beijing.volces.com/a.jpeg')).toBe(false);
      });

      it('transferAssets 对 TOS 地址应下载并转存（不再跳过）', async () => {
        const svc = buildService();
        // TOS 属非平台分支 → 走安全封装 safeFetch 下载；单测 mock 掉网络
        const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
          ok: true,
          headers: { get: () => 'image/jpeg' },
          arrayBuffer: async () => Buffer.from('FAKE_IMAGE'),
        } as any);
        const uploadSpy = jest
          .spyOn(svc as any, 'uploadBufferToStorage')
          .mockResolvedValue(`${CUSTOM_DOMAIN}/uploads/ai-assets/1/drama/new/image/a.jpg`);
        const createSpy = jest
          .spyOn((svc as any).imageAssetService, 'createFromUrl')
          .mockResolvedValue({ id: 'asset-tos' } as any);

        const results = await svc.transferAssets(
          [{ url: TOS_URL, assetType: 'character_image' }],
          { userId: 1, projectId: 'new-project' },
        );

        expect(fetchSpy).toHaveBeenCalledWith(
          TOS_URL,
          expect.objectContaining({ headers: expect.objectContaining({ 'User-Agent': expect.any(String) }) }),
        );
        expect(uploadSpy).toHaveBeenCalledTimes(1);
        expect(createSpy).toHaveBeenCalledTimes(1);
        expect(results).toHaveLength(1);
        expect(results[0].error).toBeUndefined();
        expect(results[0].assetId).toBe('asset-tos');
        expect(results[0].url).toBe(`${CUSTOM_DOMAIN}/uploads/ai-assets/1/drama/new/image/a.jpg`);
        fetchSpy.mockRestore();
      });

      it('厂商对象存储下载必须走安全封装：禁重定向 + 带超时信号（2026-11-23 安全修复）', async () => {
        const svc = buildService();
        const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
          ok: true,
          headers: { get: () => 'image/jpeg' },
          arrayBuffer: async () => Buffer.from('FAKE_IMAGE'),
        } as any);
        jest
          .spyOn(svc as any, 'uploadBufferToStorage')
          .mockResolvedValue(`${CUSTOM_DOMAIN}/uploads/ai-assets/1/drama/new/image/a.jpg`);
        jest
          .spyOn((svc as any).imageAssetService, 'createFromUrl')
          .mockResolvedValue({ id: 'asset-tos' } as any);

        await svc.transferAssets(
          [{ url: TOS_URL, assetType: 'character_image' }],
          { userId: 1, projectId: 'new-project' },
        );

        // redirect:'error' ⇒ 厂商 bucket 不能用 302 拐到内网元数据地址
        expect(fetchSpy).toHaveBeenCalledWith(
          TOS_URL,
          expect.objectContaining({ redirect: 'error' }),
        );
        // 超时信号（AbortController）⇒ 挂死连接不会拖住导入链路
        expect(fetchSpy.mock.calls[0][1]).toHaveProperty('signal');
        fetchSpy.mockRestore();
      });

      it('厂商域名解析到内网地址时应被拦截（SSRF 防护，不得抓取内网元数据）', async () => {
        const svc = buildService();
        // 模拟「厂商域名被解析到 169.254.169.254（云元数据地址）」
        (globalThis as any).__shotlibDnsLookup = async () => [
          { address: '169.254.169.254', family: 4 },
        ];
        const fetchSpy = jest.spyOn(global, 'fetch');

        const results = await svc.transferAssets(
          [{ url: TOS_URL, assetType: 'character_image' }],
          { userId: 1, projectId: 'new-project' },
        );

        // 私网地址 ⇒ 直接拒绝，绝不发起请求
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(results[0].error).toContain('禁止访问内网/保留地址');
        fetchSpy.mockRestore();
      });
    });

    describe('重新生成覆盖链（M15 类别校验 / M17 回写失败）', () => {
      // 旧 URL 必须落在**当前存储根**内（moduleName 默认 'ai-assets'）
      const OLD_URL = `${CUSTOM_DOMAIN}/uploads/ai-assets/1/drama/p1/ai-assets/old.png`;

      /** 构造一个带 imageAssetService 桩的服务 */
      const buildOverwriteService = (opts: {
        oldCategory: string;
        updateOriginalUrlResult?: boolean | 'throw';
      }) => {
        const svc = buildService();
        const imageAssetService = (svc as any).imageAssetService;
        imageAssetService.findByAssetKey = jest.fn().mockResolvedValue({
          id: 'asset-old',
          category: opts.oldCategory,
          data: { original_url: OLD_URL },
        });
        imageAssetService.updateOriginalUrl = jest.fn(async () => {
          if (opts.updateOriginalUrlResult === 'throw') {
            throw new Error('db down');
          }
          return opts.updateOriginalUrlResult !== false;
        });
        imageAssetService.createFromUrl = jest
          .fn()
          .mockResolvedValue({ id: 'asset-new' } as any);
        imageAssetService.categoryForAssetType = jest.fn((t: string) =>
          t && t.endsWith('_video') ? 'video_asset' : 'image_asset',
        );
        jest
          .spyOn(svc as any, 'fetchRemoteBuffer')
          .mockResolvedValue(Buffer.from('FAKE'));
        jest
          .spyOn(svc as any, 'uploadBufferToStorage')
          // ⚠️ 必须与旧 URL **不同** ⇒ 才会走到 updateOriginalUrl 分支
          //   （同名覆盖写时 URL 通常相同 ⇒ 本就不需要回写）
          .mockResolvedValue(`${CUSTOM_DOMAIN}/uploads/ai-assets/1/drama/p1/ai-assets/old.png?v=2`);
        return svc;
      };

      it('覆盖目标的类别与请求不符 ⇒ 回退新地址（图片不得覆盖视频资产）', async () => {
        const svc = buildOverwriteService({ oldCategory: 'video_asset' });
        const asAsset = jest
          .spyOn(svc as any, 'proxyUrlAsAsset')
          .mockResolvedValue({ url: 'https://new/url.png', assetId: 'asset-new' });

        const res = await svc.proxyUrlOverwriteAsAsset('https://remote/new.png', {
          userId: 1,
          projectType: 'drama',
          projectId: 'p1',
          assetType: 'character_image',
          overwriteAssetId: 'asset-old',
        });

        expect(asAsset).toHaveBeenCalled(); // 回退新地址
        expect(res.assetId).toBe('asset-new');
        // 绝不能覆盖写旧对象
        expect((svc as any).uploadBufferToStorage).not.toHaveBeenCalled();
      });

      it('回写 original_url 返回 false ⇒ 回退新地址（不谎报覆盖成功）', async () => {
        const svc = buildOverwriteService({
          oldCategory: 'image_asset',
          updateOriginalUrlResult: false,
        });
        const asAsset = jest
          .spyOn(svc as any, 'proxyUrlAsAsset')
          .mockResolvedValue({ url: 'https://new/url.png', assetId: 'asset-new' });

        const res = await svc.proxyUrlOverwriteAsAsset('https://remote/new.png', {
          userId: 1,
          projectType: 'drama',
          projectId: 'p1',
          assetType: 'character_image',
          overwriteAssetId: 'asset-old',
        });

        expect(asAsset).toHaveBeenCalled();
        expect(res.assetId).toBe('asset-new');
      });

      it('回写 original_url 抛异常 ⇒ 向上抛 ⇒ 外层回退新地址', async () => {
        const svc = buildOverwriteService({
          oldCategory: 'image_asset',
          updateOriginalUrlResult: 'throw',
        });
        const asAsset = jest
          .spyOn(svc as any, 'proxyUrlAsAsset')
          .mockResolvedValue({ url: 'https://new/url.png', assetId: 'asset-new' });

        const res = await svc.proxyUrlOverwriteAsAsset('https://remote/new.png', {
          userId: 1,
          projectType: 'drama',
          projectId: 'p1',
          assetType: 'character_image',
          overwriteAssetId: 'asset-old',
        });

        expect(asAsset).toHaveBeenCalled();
        expect(res.assetId).toBe('asset-new');
      });
    });
  });
});
