import { EpisodesService } from './episodes.service';

describe('EpisodesService references 错误传播', () => {
  const body = {
    videoPrompt: '提示词',
    referenceImageUrls: ['https://oss/1.png'],
    model: 'model-1',
  };

  const makeService = (error: any) => {
    const svc = Object.create(EpisodesService.prototype) as any;
    svc.modelMetadataService = { getVariantSupports: jest.fn(() => undefined) };
    svc.videoProcessingService = {
      processWithReferences: jest.fn().mockRejectedValue(error),
    };
    return svc;
  };

  it('Bull resume 存在时原样 rethrow,保留 details', async () => {
    const original: any = new Error('校验失败');
    original.code = 'OPENH3_DIRECT_OUTPUT_VALIDATION_FAILED';
    original.retryable = false;
    original.details = { unrecoverable: true };
    const svc = makeService(original);

    await expect(
      svc.generateVideoWithReferences('ep-1', body, 1, 'project-1', undefined, {
        onTaskId: jest.fn(),
      }),
    ).rejects.toBe(original);
  });

  it('无 resume 的同步调用保持原 success:false 响应契约', async () => {
    const original: any = new Error('校验失败');
    original.retryable = false;
    original.details = { unrecoverable: true };
    const svc = makeService(original);

    await expect(
      svc.generateVideoWithReferences('ep-1', body, 1, 'project-1'),
    ).resolves.toMatchObject({
      success: false,
      message: '校验失败',
      data: { videoUrl: '', taskId: '' },
    });
  });
});
