/**
 * 手动强制重优化:只跳缓存与旧任务续查,不破坏同片段 inflight 单飞。
 * 用对象原型构造隔离 Nest/模型配置,聚焦 resolveForSubmit 的缓存决策。
 */
import { MinimaxH3IrService } from './minimaxh3-ir.service';

describe('MinimaxH3IrService 强制重优化', () => {
  const inputs = {
    prompt: '当前完整提示词',
    ratio: '9:16',
    duration: 13,
    imageUrls: ['https://oss/current.png'],
    imageRoles: ['reference_image'],
    imagesSig: 'current-sig',
  };
  const cachedRow = {
    id: 'row-1',
    episode_id: 'ep-1',
    ir_processed: true,
    ir_backend: 'official',
    processed_prompt: '旧优化结果',
    prompt_snapshot: inputs.prompt,
    model_variant: 'model-1',
    duration: 13,
    ratio: '9:16',
    images_sig: inputs.imagesSig,
    pending_task_id: 'old-task',
  };

  const makeService = () => {
    const svc = Object.create(MinimaxH3IrService.prototype) as any;
    svc.repo = {
      findOne: jest.fn().mockImplementation(async () => ({ ...cachedRow })),
      save: jest.fn().mockImplementation(async (row: unknown) => row),
    };
    svc.logger = { log: jest.fn(), warn: jest.fn() };
    svc.mirrorBuffer = [];
    svc.debug = false;
    svc.inflight = new Map<string, Promise<string>>();
    svc.lastErrorByEpisode = new Map<string, string>();
    svc.attemptsByEpisode = new Map<string, number>();
    svc.abortedEpisodes = new Set<string>();
    svc.buildInputs = jest.fn(() => ({ modelId: 'model-1', inputs }));
    svc.upsertRow = jest.fn().mockResolvedValue(undefined);
    svc.tryResumePending = jest.fn();
    svc.callContextIrApi = jest.fn().mockResolvedValue('新优化结果');
    svc.spliceSupplementaryBlocks = jest.fn((text: string) => text);
    svc.isH3IrModel = jest.fn(() => true);
    svc.warmUp = jest.fn();
    return svc as MinimaxH3IrService & {
      callContextIrApi: jest.Mock;
      tryResumePending: jest.Mock;
      upsertRow: jest.Mock;
      warmUp: jest.Mock;
    };
  };

  const raw = {
    episodeId: 'ep-1',
    modelId: 'model-1',
    videoPrompt: inputs.prompt,
    duration: 13,
    ratio: '9:16',
    referenceImageUrls: inputs.imageUrls,
  };

  it('preprocess 默认命中缓存,forceReprocess=true 明确受理后台重跑', async () => {
    const svc = makeService();
    await expect(svc.preprocessEpisode(raw)).resolves.toBe('cached');
    expect(svc.warmUp).not.toHaveBeenCalled();

    await expect(
      svc.preprocessEpisode({ ...raw, forceReprocess: true }),
    ).resolves.toBe('processing');
    expect(svc.warmUp).toHaveBeenCalledWith({ ...raw, forceReprocess: true });
    expect((svc as any).repo.save).toHaveBeenCalledWith(
      expect.objectContaining({ ir_processed: false }),
    );
  });

  it('默认路径保持 official 缓存复用,不重新提交', async () => {
    const svc = makeService();
    await expect(svc.resolveForSubmit(raw)).resolves.toBe('旧优化结果');
    expect(svc.callContextIrApi).not.toHaveBeenCalled();
  });

  it('forceReprocess=true 跳过旧缓存和 pending_task 续查,按当前输入重跑', async () => {
    const svc = makeService();
    await expect(
      svc.resolveForSubmit({ ...raw, forceReprocess: true }),
    ).resolves.toBe('新优化结果');
    expect(svc.callContextIrApi).toHaveBeenCalledTimes(1);
    expect(svc.tryResumePending).not.toHaveBeenCalled();
    expect(svc.upsertRow).toHaveBeenCalledWith(
      'ep-1',
      'model-1',
      inputs,
      '新优化结果',
    );
  });

  it('强制重跑仍共享同片段 inflight,并发点击不重复提交', async () => {
    const svc = makeService();
    let release!: (value: string) => void;
    svc.callContextIrApi.mockImplementation(
      () => new Promise<string>((resolve) => { release = resolve; }),
    );
    const first = svc.resolveForSubmit({ ...raw, forceReprocess: true });
    const second = svc.resolveForSubmit({ ...raw, forceReprocess: true });
    await Promise.resolve();
    expect(svc.callContextIrApi).toHaveBeenCalledTimes(1);
    release('新优化结果');
    await expect(Promise.all([first, second])).resolves.toEqual([
      '新优化结果',
      '新优化结果',
    ]);
  });
});
