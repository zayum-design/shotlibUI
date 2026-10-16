import { AiAssetProxyService } from './ai-asset-proxy.service';
import { AppConfigService } from '@shared/config/app-config.service';
import { CloudStorageService } from '@shared/upload/cloud-storage.service';
import { ImageAssetService } from './image-asset.service';

describe('AiAssetProxyService base64 转存', () => {
  let service: AiAssetProxyService;

  beforeEach(() => {
    const configService = {
      get: jest.fn().mockReturnValue('http://localhost:3000'),
    } as unknown as AppConfigService;
    const cloudStorageService = {} as CloudStorageService;
    const imageAssetService = {} as ImageAssetService;
    service = new AiAssetProxyService(
      configService,
      cloudStorageService,
      imageAssetService,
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
});
