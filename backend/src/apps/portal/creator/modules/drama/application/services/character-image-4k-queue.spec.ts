/**
 * 图片 4K 档位的**队列接口链路**契约（2026-11-23）
 *
 * 背景（实测抓到的真 bug）：
 *   头像/形象照的异步链路是「前端 async 提交 → Bull 队列载荷 → worker 出队重建
 *   body → charactersService 生成」。队列载荷是**逐字段列举**的（不是整体透传），
 *   新增的 `resolution` 字段若没在载荷里显式带上 ⇒ 出队重建 body 时丢失 ⇒
 *   worker 收到 undefined ⇒ 回落默认 2048 ⇒ **前端明明传了 4k，出图却是 2K**。
 *   （同款坑此前已在 styleHint 上踩过一次，代码里留着注释提醒。）
 *
 * 本 spec 锁住三段链路各一个断言点：
 *   ① controller 入队载荷含 resolution（头像 / 形象照 / 场景图）
 *   ② worker 出队重建 body 含 resolution（头像 / 形象照）
 *   ③ 场景图的载荷是整体透传 request ⇒ data.resolution 不丢
 *
 * 回归方式：新增任何「前端传的生成参数」时，本 spec 会立刻暴露漏透传。
 */
import { CharactersController } from '../../interfaces/controllers/characters.controller';
import { ImageProcessingController } from '@/shared/processing/image/image-processing.controller';
import { AiJobProcessor } from '@/shared/ai/processors/ai-job.processor';

function makeQueue() {
  const add = jest.fn().mockResolvedValue({ id: 'job-1' });
  return { add } as any;
}

function makeCharactersController(queue: any) {
  const charactersService = {
    generateAvatar: jest.fn().mockResolvedValue({ success: true, data: {} }),
    generatePortrait: jest.fn().mockResolvedValue({ success: true, data: {} }),
  };
  const controller = new CharactersController(
    charactersService as any,
    { buildPreview: jest.fn().mockReturnValue({}) } as any,
    {
      getDefaultModelId: () => 'img-model',
      getApiDocUrl: () => '',
      getMaskedApiKey: () => '',
    } as any,
    { findProviderByVariantId: () => 'volcengine' } as any,
    { deduct: jest.fn(), getCreditPrice: () => 0 } as any,
    {
      getDefaultModelId: () => 'img-model',
      resolveModelProvider: () => 'volcengine',
    } as any,
    queue,
  );
  return { controller, charactersService };
}

describe('头像 / 形象照：队列载荷必须带上分辨率档位', () => {
  it('generateAvatar 入队载荷含 resolution', async () => {
    const queue = makeQueue();
    const { controller } = makeCharactersController(queue);
    await controller.generateAvatar(
      'char-1',
      {
        avatarPrompt: '头像提示词',
        model: 'img-model',
        async: true,
        resolution: '4k',
      } as any,
      undefined,
    );
    expect(queue.add).toHaveBeenCalled();
    const [, payload] = queue.add.mock.calls[0];
    expect(payload.resolution).toBe('4k');
  });

  it('generatePortrait 入队载荷含 resolution', async () => {
    const queue = makeQueue();
    const { controller } = makeCharactersController(queue);
    await controller.generatePortrait(
      'char-1',
      {
        avatarUrl: 'https://x/a.png',
        portraitPrompt: '形象照提示词',
        model: 'img-model',
        aspectRatio: '16:9',
        async: true,
        resolution: '4k',
      } as any,
      undefined,
    );
    expect(queue.add).toHaveBeenCalled();
    const [, payload] = queue.add.mock.calls[0];
    expect(payload.resolution).toBe('4k');
  });
});

describe('头像 / 形象照：worker 出队重建 body 必须带上分辨率档位', () => {
  function makeProcessor(charactersService: any) {
    const filler = {} as any;
    return new AiJobProcessor(
      filler,
      filler,
      charactersService,
      filler,
      filler,
      filler,
      filler,
      filler,
      filler,
      filler,
      filler,
      filler,
    );
  }

  it('handleGenerateAvatar 把 resolution 传给 service', async () => {
    const charactersService = {
      generateAvatar: jest.fn().mockResolvedValue({ success: true, data: {} }),
    };
    const processor = makeProcessor(charactersService);
    await processor.handleGenerateAvatar({
      id: 'job-1',
      data: {
        characterId: 'char-1',
        avatarPrompt: '头像提示词',
        model: 'img-model',
        resolution: '4k',
      },
    } as any);
    expect(charactersService.generateAvatar).toHaveBeenCalled();
    const [, body] = charactersService.generateAvatar.mock.calls[0];
    expect(body.resolution).toBe('4k');
  });

  it('handleGeneratePortrait 把 resolution 传给 service', async () => {
    const charactersService = {
      generatePortrait: jest.fn().mockResolvedValue({ success: true, data: {} }),
    };
    const processor = makeProcessor(charactersService);
    await processor.handleGeneratePortrait({
      id: 'job-1',
      data: {
        characterId: 'char-1',
        avatarUrl: 'https://x/a.png',
        portraitPrompt: '形象照提示词',
        model: 'img-model',
        resolution: '4k',
      },
    } as any);
    expect(charactersService.generatePortrait).toHaveBeenCalled();
    const [, body] = charactersService.generatePortrait.mock.calls[0];
    expect(body.resolution).toBe('4k');
  });
});

describe('场景图：队列载荷整体透传 request，档位不丢', () => {
  it('generateImage 入队载荷的 request.data.resolution 保留', async () => {
    const queue = makeQueue();
    const controller = new ImageProcessingController(
      { process: jest.fn() } as any,
      {
        getDefaultModelId: () => 'img-model',
        getApiDocUrl: () => '',
        getMaskedApiKey: () => '',
      } as any,
      { findProviderByVariantId: () => 'volcengine' } as any,
      { deduct: jest.fn(), getCreditPrice: () => 0 } as any,
      queue,
    );
    await controller.generateImage(
      {
        modelId: 'img-model',
        type: 'generation',
        data: {
          modelId: 'img-model',
          prompt: '场景提示词',
          promptType: 'scene',
          resolution: '4k',
        },
        async: true,
      } as any,
      undefined,
    );
    expect(queue.add).toHaveBeenCalled();
    const [, payload] = queue.add.mock.calls[0];
    expect(payload.request.data.resolution).toBe('4k');
  });
});

describe('多视图 / 重生成全身照：队列载荷与出队重建 body 必须带上分辨率档位', () => {
  function makeProcessor(charactersService: any) {
    const filler = {} as any;
    return new AiJobProcessor(
      filler, filler, charactersService, filler, filler, filler, filler,
      filler, filler, filler, filler, filler,
    );
  }

  it('generateViews 入队载荷含 resolution', async () => {
    const queue = makeQueue();
    const { controller } = makeCharactersController(queue);
    await controller.generateViews(
      'char-1',
      {
        model: 'img-model',
        referenceAvatarUrl: 'https://x/a.png',
        imagePrompt: '全身照',
        aspectRatio: '16:9',
        async: true,
        resolution: '4k',
        // 角色设定图版式（2026-11-27）：载荷漏带 ⇒ 异步出图回落经典版式
        sheetLayout: 'avatar_expressions',
      } as any,
      undefined,
    );
    expect(queue.add).toHaveBeenCalled();
    const [, payload] = queue.add.mock.calls.find((c: any[]) => c[0] === 'generate-views') || [];
    expect(payload?.resolution).toBe('4k');
    expect(payload?.sheetLayout).toBe('avatar_expressions');
  });

  it('handleGenerateViews 出队重建 body 把 resolution 传给 service', async () => {
    const charactersService = {
      generateViews: jest.fn().mockResolvedValue({ success: true, data: {} }),
    };
    const processor = makeProcessor(charactersService);
    await processor.handleGenerateViews({
      id: 'job-1',
      data: {
        characterId: 'char-1',
        model: 'img-model',
        resolution: '4k',
        sheetLayout: 'avatar_expressions',
      },
    } as any);
    expect(charactersService.generateViews).toHaveBeenCalled();
    const [, body] = charactersService.generateViews.mock.calls[0];
    expect(body.resolution).toBe('4k');
    expect(body.sheetLayout).toBe('avatar_expressions');
  });

  it('regenerateView 入队载荷含 resolution', async () => {
    const queue = makeQueue();
    const { controller } = makeCharactersController(queue);
    await controller.regenerateView(
      'char-1',
      '0',
      {
        model: 'img-model',
        aspectRatio: '16:9',
        async: true,
        resolution: '4k',
        // 设定图版式 + 参考头像（2026-11-27）：载荷漏带 ⇒ 异步重生成丢左栏头像/回落经典版式
        referenceAvatarUrl: 'https://x/a.png',
        sheetLayout: 'avatar_expressions',
      } as any,
      undefined,
    );
    expect(queue.add).toHaveBeenCalled();
    const [, payload] = queue.add.mock.calls.find((c: any[]) => c[0] === 'regenerate-view') || [];
    expect(payload?.resolution).toBe('4k');
    expect(payload?.referenceAvatarUrl).toBe('https://x/a.png');
    expect(payload?.sheetLayout).toBe('avatar_expressions');
  });

  it('handleRegenerateView 出队重建 body 把 resolution 传给 service', async () => {
    const charactersService = {
      regenerateView: jest.fn().mockResolvedValue({ success: true, data: {} }),
    };
    const processor = makeProcessor(charactersService);
    await processor.handleRegenerateView({
      id: 'job-1',
      data: {
        characterId: 'char-1',
        index: '0',
        model: 'img-model',
        resolution: '4k',
        referenceAvatarUrl: 'https://x/a.png',
        sheetLayout: 'avatar_expressions',
      },
    } as any);
    expect(charactersService.regenerateView).toHaveBeenCalled();
    const [, , body] = charactersService.regenerateView.mock.calls[0];
    expect(body.resolution).toBe('4k');
    expect(body.referenceAvatarUrl).toBe('https://x/a.png');
    expect(body.sheetLayout).toBe('avatar_expressions');
  });

  it('generatePortrait 入队载荷含 resolution 与 sheetLayout', async () => {
    const queue = makeQueue();
    const { controller } = makeCharactersController(queue);
    await controller.generatePortrait(
      'char-1',
      {
        avatarUrl: 'https://x/a.png',
        portraitPrompt: '形象照提示词',
        model: 'img-model',
        aspectRatio: '16:9',
        async: true,
        resolution: '4k',
        sheetLayout: 'avatar_expressions',
      } as any,
      undefined,
    );
    expect(queue.add).toHaveBeenCalled();
    const [, payload] = queue.add.mock.calls.find((c: any[]) => c[0] === 'generate-portrait') || [];
    expect(payload?.resolution).toBe('4k');
    expect(payload?.sheetLayout).toBe('avatar_expressions');
  });

  it('handleGeneratePortrait 出队重建 body 把 resolution/sheetLayout 传给 service', async () => {
    const charactersService = {
      generatePortrait: jest.fn().mockResolvedValue({ success: true, data: {} }),
    };
    const processor = makeProcessor(charactersService);
    await processor.handleGeneratePortrait({
      id: 'job-1',
      data: {
        characterId: 'char-1',
        avatarUrl: 'https://x/a.png',
        portraitPrompt: '形象照提示词',
        model: 'img-model',
        resolution: '4k',
        sheetLayout: 'avatar_expressions',
      },
    } as any);
    expect(charactersService.generatePortrait).toHaveBeenCalled();
    const [, body] = charactersService.generatePortrait.mock.calls[0];
    expect(body.resolution).toBe('4k');
    expect(body.sheetLayout).toBe('avatar_expressions');
  });
});
