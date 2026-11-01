import { VideoProcessingService } from './video-processing.service';

describe('VideoProcessingService 结构化错误透传', () => {
  it('失败响应保留 taskId/code/details/retryable', async () => {
    const svc = Object.create(VideoProcessingService.prototype) as any;
    svc.logger = { error: jest.fn() };
    svc.withAntiAiDirective = (prompt: string) => prompt;
    svc.submitOrResume = jest.fn().mockResolvedValue({
      success: false,
      data: { taskId: 'task-1' },
      error: {
        code: 'OPENH3_DIRECT_OUTPUT_VALIDATION_FAILED',
        message: '校验失败',
        retryable: false,
        details: { unrecoverable: true, attempts: 3 },
      },
    });

    let thrown: any;
    try {
      await svc.generate({
        modelId: 'model-1',
        mode: 'references_to_video',
        prompt: '提示词',
        referenceImageUrls: ['https://oss/1.png'],
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      taskId: 'task-1',
      code: 'OPENH3_DIRECT_OUTPUT_VALIDATION_FAILED',
      retryable: false,
      details: { unrecoverable: true, attempts: 3 },
    });
  });

  it('生成完成转存把 taskId 补入确定性命名幂等键', async () => {
    const svc = Object.create(VideoProcessingService.prototype) as any;
    svc.logger = { error: jest.fn() };
    svc.withAntiAiDirective = (prompt: string) => prompt;
    svc.submitOrResume = jest.fn().mockResolvedValue({
      success: true,
      data: { taskId: 'task-1', urls: ['https://vendor/1.mp4'] },
      metadata: { modelId: 'model-1', processingTime: 10 },
    });
    svc.aiAssetProxyService = {
      proxyUrls: jest.fn().mockResolvedValue(['https://oss/video.mp4']),
    };
    const assetNaming = {
      subdirectory: 'E05',
      baseName: 'ep_2_model-1_720p',
    };

    await svc.generate({
      modelId: 'model-1',
      mode: 'references_to_video',
      prompt: '提示词',
      referenceImageUrls: ['https://oss/1.png'],
      memberId: 1,
      projectType: 'drama',
      projectId: 'p1',
      assetNaming,
    });

    expect(svc.aiAssetProxyService.proxyUrls).toHaveBeenCalledWith(
      ['https://vendor/1.mp4'],
      'video',
      1,
      'drama',
      'p1',
      { ...assetNaming, idempotencyKey: 'task-1' },
    );
  });

  it('轮询完成转存复用同一 taskId 命名幂等键', async () => {
    const svc = Object.create(VideoProcessingService.prototype) as any;
    svc.completedProxyCache = new Map();
    svc.queryLogger = { log: jest.fn(), warn: jest.fn() };
    svc.modelMetadataService = { getDefaultModelId: jest.fn() };
    svc.modelSDK = {
      query: jest.fn().mockResolvedValue({
        data: {
          status: 'completed',
          urls: ['https://vendor/1.mp4'],
          extra: {},
        },
        metadata: {},
      }),
    };
    svc.aiAssetProxyService = {
      proxyUrls: jest.fn().mockResolvedValue(['https://oss/video.mp4']),
      proxyUrl: jest.fn(),
    };
    const assetNaming = {
      subdirectory: 'E05',
      baseName: 'ep_2_model-1_720p',
    };

    await svc.queryTaskStatus(
      'task-1',
      'model-1',
      1,
      'drama',
      'p1',
      assetNaming,
    );

    expect(svc.aiAssetProxyService.proxyUrls).toHaveBeenCalledWith(
      ['https://vendor/1.mp4'],
      'video',
      1,
      'drama',
      'p1',
      { ...assetNaming, idempotencyKey: 'task-1' },
    );
  });
});
