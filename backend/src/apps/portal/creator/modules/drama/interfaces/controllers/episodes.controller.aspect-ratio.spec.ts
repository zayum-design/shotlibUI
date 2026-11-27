/**
 * episodes.controller.aspect-ratio.spec.ts — 画幅在「HTTP → DTO → 队列 → processor → 提示词」
 * 全链路不丢的回归测试
 *
 * 背景（2026-11-06 实测）：前端请求带了 aspectRatio=21:9，DTO 也声明了，
 * 但**异步队列入队时手工挑字段漏了它** → processor 重建请求体时没有 →
 * 提示词里没有画幅镜头合同 → LLM 按老提示词写 → 分镜全是近景+固定镜头。
 * 这个坑已经连续踩过三次（creationMode / 风格三字段 / aspectRatio），
 * 因此队列载荷改成**整包透传 DTO**，本测试守住这条链路。
 */
import { EpisodesController } from './episodes.controller';
import { PromptLoaderService } from '@/shared/ai/application/services/prompt-loader.service';
import { AIModelService } from '@/shared/ai/application/ai-model.service';

describe('EpisodesController 片段生成的画幅透传', () => {
  const buildController = (queueAdd: jest.Mock) => {
    const utilsService = {
      resolveModelProvider: () => 'deepseek',
      maskApiKey: (k: string) => k,
      getDefaultImageModelId: () => 'img',
    };
    const stylePreset = {
      resolveStyleGuide: () => '写实风格',
    };
    const episodesService = {
      generateEpisode: jest.fn(async () => ({ success: true, data: { episodes: [] } })),
      regenerateEpisodeShots: jest.fn(async () => ({ success: true, data: { episode: {} } })),
    };
    const costPolicy = { deduct: jest.fn(async () => undefined) };
    const controller = new EpisodesController(
      episodesService as any,
      null as any, // modelRouterService
      null as any, // aiModelService
      null as any, // videoProcessingService
      null as any, // imageProcessingService
      null as any, // textProcessingService
      { getDefaultModelId: () => 'deepseek' } as any, // modelMetadataService
      null as any, // modelConfigService
      costPolicy as any,
      utilsService as any,
      null as any, // llmTaskService
      null as any, // minimaxH3Ir
      null as any, // videoComposeService
      null as any, // promptLoader
      stylePreset as any,
      null as any, // dramaEpisodeRepo（登录隔离归属校验用，本 spec 不触达）
      { add: queueAdd } as any, // aiQueue
    );
    return { controller, episodesService };
  };

  const body = (extra: Record<string, any> = {}) =>
    ({
      script: '剧本',
      characters: [],
      scenes: [],
      props: [],
      model: 'deepseek',
      async: true,
      projectId: 'p1',
      episodeNumber: 1,
      creationMode: 'drama',
      agentType: 'realism',
      subStyle: 'realism_urban',
      artStyle: 'realism_redemption',
      aspectRatio: '21:9',
      ...extra,
    }) as any;

  it('异步入队载荷带 aspectRatio（整包透传 DTO）', async () => {
    const queueAdd = jest.fn(async (_name: string, _payload?: any, _opts?: any) => ({ id: 'job-1' }));
    const { controller } = buildController(queueAdd);
    await controller.generateEpisode(body(), 1);
    expect(queueAdd).toHaveBeenCalledTimes(1);
    const payload = queueAdd.mock.calls[0][1] as any;
    expect(payload.aspectRatio).toBe('21:9');
    // 其它历史上丢过的字段一并守住
    expect(payload.creationMode).toBe('drama');
    expect(payload.agentType).toBe('realism');
    expect(payload.artStyle).toBe('realism_redemption');
  });

  it('异步重生成入队载荷带 aspectRatio', async () => {
    const queueAdd = jest.fn(async (_name: string, _payload?: any, _opts?: any) => ({ id: 'job-2' }));
    const { controller } = buildController(queueAdd);
    await controller.regenerateEpisodeShots(
      body({ title: '片段1', description: '简介', episodeIndex: 0 }),
      1,
    );
    expect(queueAdd).toHaveBeenCalledTimes(1);
    const payload = queueAdd.mock.calls[0][1] as any;
    expect(payload.aspectRatio).toBe('21:9');
    expect(payload.creationMode).toBe('drama');
  });

  it('同步路径：画幅随请求体进 service', async () => {
    const queueAdd = jest.fn(async (_name: string, _payload?: any, _opts?: any) => ({ id: 'job-3' }));
    const { controller, episodesService } = buildController(queueAdd);
    await controller.generateEpisode(body({ async: false }), 1);
    expect(queueAdd).not.toHaveBeenCalled();
    expect((episodesService.generateEpisode as jest.Mock).mock.calls[0][0].aspectRatio).toBe('21:9');
  });

  it('端到端：异步链路最终渲染出的提示词里带 21:9 画幅合同', async () => {
    // 用真实的 AIModelService + PromptLoaderService 渲染，只把 modelSDK 换成假的
    const loader = new PromptLoaderService();
    const aiModelService = new AIModelService(null as any, loader, null as any);

    const queueAdd = jest.fn(async (_name: string, _payload?: any, _opts?: any) => ({ id: 'job-4' }));
    const { controller } = buildController(queueAdd);
    await controller.generateEpisode(body(), 1);

    // 队列载荷 → processor 重建的请求体 → 渲染提示词
    const payload = queueAdd.mock.calls[0][1] as any;
    const rebuilt = { ...payload };
    const prompt = aiModelService.buildEpisodeGenerationPrompt('deepseek', {
      script: rebuilt.script,
      characters: rebuilt.characters,
      scenes: rebuilt.scenes,
      props: rebuilt.props,
      creationMode: rebuilt.creationMode,
      agentType: rebuilt.agentType,
      subStyle: rebuilt.subStyle,
      artStyle: rebuilt.artStyle,
      aspectRatio: rebuilt.aspectRatio,
    } as any);

    expect(prompt).toContain('本片画幅：21:9');
    // 其余画幅的规则不能混进来
    expect(prompt).not.toContain('本片画幅：9:16');
    expect(prompt).not.toContain('本片画幅：16:9');
    expect(prompt).not.toContain('{{');
  });
});
