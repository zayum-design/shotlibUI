import { AiJobProcessor } from './ai-job.processor';

describe('AiJobProcessor references unrecoverable 终态', () => {
  const makeJob = () => ({
    id: 'job-1',
    data: {
      episodeId: 'ep-1',
      memberId: 1,
      projectId: 'project-1',
      videoPrompt: '提示词',
      referenceImageUrls: ['https://oss/1.png'],
      model: 'model-1',
    },
    discard: jest.fn().mockResolvedValue(undefined),
  });

  const makeProcessor = (error: any) => {
    const svc = Object.create(AiJobProcessor.prototype) as any;
    svc.logger = { log: jest.fn(), error: jest.fn(), warn: jest.fn() };
    svc.runRemoteVideoJob = jest.fn().mockRejectedValue(error);
    svc.refundOnJobFailure = jest.fn().mockResolvedValue(undefined);
    svc.concurrencyGuard = { releaseByJobId: jest.fn() };
    return svc;
  };

  it('unrecoverable:退款后 release+discard,并抛原错误', async () => {
    const error: any = new Error('direct 校验失败');
    error.details = { unrecoverable: true };
    const svc = makeProcessor(error);
    const job = makeJob();

    await expect(svc.handleGenerateVideoWithReferences(job)).rejects.toBe(error);
    expect(svc.refundOnJobFailure).toHaveBeenCalledTimes(1);
    expect(svc.concurrencyGuard.releaseByJobId).toHaveBeenCalledWith('job-1');
    expect(job.discard).toHaveBeenCalledTimes(1);
  });

  it('普通 UNKNOWN 不触发新 discard 分支', async () => {
    const error: any = new Error('网络失败');
    error.code = 'UNKNOWN_ERROR';
    error.retryable = false;
    const svc = makeProcessor(error);
    const job = makeJob();

    await expect(svc.handleGenerateVideoWithReferences(job)).rejects.toBe(error);
    expect(svc.refundOnJobFailure).toHaveBeenCalledTimes(1);
    expect(svc.concurrencyGuard.releaseByJobId).not.toHaveBeenCalled();
    expect(job.discard).not.toHaveBeenCalled();
  });

  it('带坐标的队列任务把同一命名模板传给提交与轮询执行器', async () => {
    const svc = makeProcessor(new Error('不应触发'));
    const assetNaming = {
      subdirectory: 'E05',
      baseName: 'ep_2_model-1_720p',
    };
    svc.episodesService = {
      buildVideoAssetNaming: jest.fn().mockReturnValue(assetNaming),
    };
    svc.runRemoteVideoJob = jest.fn().mockResolvedValue({
      success: true,
      data: { videoUrl: 'https://oss/video.mp4' },
      duration: 1,
    });
    const job = makeJob();
    job.data = {
      ...job.data,
      episodeNumber: 5,
      episodeIndex: 1,
      resolution: '720p',
    };

    await svc.handleGenerateVideoWithReferences(job);

    expect(svc.episodesService.buildVideoAssetNaming).toHaveBeenCalledWith(
      {
        model: 'model-1',
        resolution: '720p',
        episodeNumber: 5,
        episodeIndex: 1,
      },
      true,
    );
    expect(svc.runRemoteVideoJob.mock.calls[0][4]).toBe(assetNaming);
  });
});
