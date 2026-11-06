/**
 * ai-job.processor.aspect-ratio.spec.ts — 队列载荷 → processor 重建请求体 的画幅透传回归
 *
 * 背景：2026-11-06 实测「请求带了 21:9，异步链路丢失 → 提示词没有画幅合同」。
 * 队列 hop 与 controller hop 是两个独立的丢失点，各守一条。
 */
import { AiJobProcessor } from './ai-job.processor';

describe('AiJobProcessor 片段生成队列的画幅透传', () => {
  const buildProcessor = (episodesService: any) =>
    new AiJobProcessor(
      null as any, // aiModelService
      null as any, // stylePreset
      null as any, // charactersService
      episodesService,
      null as any, // imageProcessingService
      null as any, // videoProcessingService
      null as any, // textProcessingService
      null as any, // musicProcessingService
      { refund: jest.fn(async () => undefined) } as any, // costPolicy
      null as any, // concurrencyGuard
    );

  it('generate-episode：画幅从 job data 透传到 service 请求体', async () => {
    const episodesService = {
      generateEpisode: jest.fn(async () => ({ success: true, data: { episodes: [] } })),
      persistGeneratedEpisodesFallback: jest.fn(async () => undefined),
    };
    const processor = buildProcessor(episodesService);
    await processor.handleGenerateEpisode({
      id: 'job-1',
      data: {
        script: '剧本',
        characters: [],
        scenes: [],
        props: [],
        model: 'deepseek',
        memberId: 1,
        projectId: 'p1',
        episodeNumber: 1,
        creationMode: 'drama',
        agentType: 'realism',
        artStyle: 'realism_redemption',
        aspectRatio: '21:9',
      },
    } as any);
    const body = (episodesService.generateEpisode as jest.Mock).mock.calls[0][0];
    expect(body.aspectRatio).toBe('21:9');
    expect(body.creationMode).toBe('drama');
    expect(body.artStyle).toBe('realism_redemption');
  });

  it('regenerate-episode-shots：画幅从 job data 透传到 service 请求体', async () => {
    const episodesService = {
      regenerateEpisodeShots: jest.fn(async () => ({ success: true, data: { episode: {} } })),
    };
    const processor = buildProcessor(episodesService);
    await processor.handleRegenerateEpisodeShots({
      id: 'job-2',
      data: {
        title: '片段1',
        description: '简介',
        episodeIndex: 0,
        characters: [],
        scenes: [],
        props: [],
        model: 'deepseek',
        memberId: 1,
        creationMode: 'drama',
        aspectRatio: '9:16',
      },
    } as any);
    const body = (episodesService.regenerateEpisodeShots as jest.Mock).mock.calls[0][0];
    expect(body.aspectRatio).toBe('9:16');
  });
});
