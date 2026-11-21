import { DramaAssetProcessorService } from './drama-asset-processor.service';

/**
 * 合并成片（分集级 composedVideoUrl）导出命名与去重行为
 *
 * 背景：合并成片是分集级字段，与片段视频（片段级 generatedVideoUrl）不同类，
 * 导出到独立目录 merged/，文件名 ep_{集号}。同一集的成片 URL 可能同时出现在
 * episodesData[集] 与 currentEpisodeData 两处，需按集去重后只下载一次。
 */
describe('DramaAssetProcessorService 合并成片导出', () => {
  let service: DramaAssetProcessorService;
  let ioMock: {
    ensureDirectoryExists: jest.Mock;
    downloadFile: jest.Mock;
    saveBase64File: jest.Mock;
  };

  beforeEach(() => {
    ioMock = {
      ensureDirectoryExists: jest.fn().mockResolvedValue(undefined),
      downloadFile: jest.fn().mockResolvedValue(true),
      saveBase64File: jest.fn().mockResolvedValue(true),
    };
    service = new DramaAssetProcessorService(
      ioMock as any,
      { getOSSConfig: () => ({ customDomain: '' }) } as any,
      {} as any,
    );
  });

  it('合并成片文件名为 ep_{集号}，扩展名取自 URL', () => {
    const name = (service as any).buildMergedVideoFileName(
      3,
      'https://oss/uploads/ai-assets/1/drama/p1/video/compose_123.mp4',
      new Set<string>(),
    );
    expect(name).toBe('ep_3.mp4');
  });

  it('URL 无有效扩展名时兜底为 .mp4', () => {
    const name = (service as any).buildMergedVideoFileName(
      1,
      'https://oss/uploads/ai-assets/1/drama/p1/video/compose_123',
      new Set<string>(),
    );
    expect(name).toBe('ep_1.mp4');
  });

  it('同一集多来源只下载一次，两处 URL 统一改写为同一相对路径', async () => {
    const epData = { composedVideoUrl: 'https://oss/a/compose_1.mp4' };
    const currentData = { composedVideoUrl: 'https://oss/a/compose_1.mp4' };
    const saved: string[] = [];

    await service.processDramaMergedVideos(
      'p1',
      '/tmp/out',
      [
        { episodeNumber: 2, url: currentData.composedVideoUrl, data: currentData },
        { episodeNumber: 2, url: epData.composedVideoUrl, data: epData },
      ],
      saved,
      true,
    );

    // 同一集只下载一次
    expect(ioMock.downloadFile).toHaveBeenCalledTimes(1);
    expect(ioMock.downloadFile.mock.calls[0][0]).toBe('https://oss/a/compose_1.mp4');
    // 落盘路径在 merged/ 下
    expect(ioMock.downloadFile.mock.calls[0][1]).toContain('/tmp/out/merged/ep_2.mp4');
    // 两处 URL 统一改写
    expect(currentData.composedVideoUrl).toBe('./merged/ep_2.mp4');
    expect(epData.composedVideoUrl).toBe('./merged/ep_2.mp4');
    expect(saved).toEqual(['merged/ep_2.mp4']);
  });

  it('不同集分别下载，文件名带各自集号', async () => {
    const saved: string[] = [];
    const ep1 = { composedVideoUrl: 'https://oss/a/compose_1.mp4' };
    const ep3 = { composedVideoUrl: 'https://oss/a/compose_3.mp4' };

    await service.processDramaMergedVideos(
      'p1',
      '/tmp/out',
      [
        { episodeNumber: 1, url: ep1.composedVideoUrl, data: ep1 },
        { episodeNumber: 3, url: ep3.composedVideoUrl, data: ep3 },
      ],
      saved,
      true,
    );

    expect(ioMock.downloadFile).toHaveBeenCalledTimes(2);
    expect(ep1.composedVideoUrl).toBe('./merged/ep_1.mp4');
    expect(ep3.composedVideoUrl).toBe('./merged/ep_3.mp4');
    expect(saved).toEqual(['merged/ep_1.mp4', 'merged/ep_3.mp4']);
  });

  it('下载失败时保留原 URL，不指向不存在的文件', async () => {
    ioMock.downloadFile.mockResolvedValue(false);
    const epData = { composedVideoUrl: 'https://oss/a/compose_1.mp4' };
    const saved: string[] = [];

    await service.processDramaMergedVideos(
      'p1',
      '/tmp/out',
      [{ episodeNumber: 2, url: epData.composedVideoUrl, data: epData }],
      saved,
      true,
    );

    expect(epData.composedVideoUrl).toBe('https://oss/a/compose_1.mp4');
    expect(saved).toEqual([]);
  });

  it('合并成片下载使用放宽的超时（大文件不被 30s 掐断）', async () => {
    const epData = { composedVideoUrl: 'https://oss/a/compose_1.mp4' };
    await service.processDramaMergedVideos(
      'p1',
      '/tmp/out',
      [{ episodeNumber: 1, url: epData.composedVideoUrl, data: epData }],
      [],
      true,
    );
    const timeoutArg = ioMock.downloadFile.mock.calls[0][2];
    expect(timeoutArg).toBeGreaterThanOrEqual(5 * 60 * 1000);
  });

  it('非法的集号（0/负数/非数字）被忽略', async () => {
    const saved: string[] = [];
    const bad = { composedVideoUrl: 'https://oss/a/compose_1.mp4' };
    await service.processDramaMergedVideos(
      'p1',
      '/tmp/out',
      [
        { episodeNumber: 0, url: bad.composedVideoUrl, data: bad },
        { episodeNumber: -1, url: bad.composedVideoUrl, data: bad },
        { episodeNumber: Number.NaN, url: bad.composedVideoUrl, data: bad },
      ],
      saved,
      true,
    );
    expect(ioMock.downloadFile).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  });

  it('剩余预算不足时跳过剩余成片（M23：成片缺失好过整个导出失败）', async () => {
    const saved: string[] = [];
    const a = { composedVideoUrl: 'https://oss/a/compose_1.mp4' };
    const b = { composedVideoUrl: 'https://oss/a/compose_2.mp4' };
    // 预算已耗尽（deadline 在过去）
    await service.processDramaMergedVideos(
      'p1',
      '/tmp/out',
      [
        { episodeNumber: 1, url: a.composedVideoUrl, data: a },
        { episodeNumber: 2, url: b.composedVideoUrl, data: b },
      ],
      saved,
      true,
      Date.now() - 1000,
    );
    expect(ioMock.downloadFile).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  });

  it('单集下载超时不超过剩余预算（M23）', async () => {
    const epData = { composedVideoUrl: 'https://oss/a/compose_1.mp4' };
    const remaining = 60 * 1000; // 只剩 1 分钟
    await service.processDramaMergedVideos(
      'p1',
      '/tmp/out',
      [{ episodeNumber: 1, url: epData.composedVideoUrl, data: epData }],
      [],
      true,
      Date.now() + remaining,
    );
    const timeoutArg = ioMock.downloadFile.mock.calls[0][2];
    expect(timeoutArg).toBeGreaterThan(0);
    expect(timeoutArg).toBeLessThanOrEqual(remaining);
  });
});
