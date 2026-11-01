import { AiAssetProxyService } from './ai-asset-proxy.service';
import { AppConfigService } from '@/shared/config/config.service';
import { CloudStorageService } from '../../modules/workspace/cloud-storage.service';
import { ImageAssetService } from './image-asset.service';
import { Repository } from 'typeorm';
import { AiAssetNameAllocationEntity } from './ai-asset-name-allocation.entity';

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
});
