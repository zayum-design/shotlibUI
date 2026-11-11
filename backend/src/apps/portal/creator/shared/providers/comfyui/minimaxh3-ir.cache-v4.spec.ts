/**
 * v4 缓存口径:旧签名懒重算一次,成功后正常命中;不再允许 official 跨后端无条件复用。
 */
describe('MinimaxH3IrService v4 缓存懒失效', () => {
  let ServiceClass: any;
  let assembleInputs: any;
  let oldEnv: Record<string, string | undefined>;
  const inputs = {
    prompt: '当前提示词{台词}',
    duration: 13,
    ratio: '9:16',
    imageUrls: ['https://oss/current.png'],
    imageRoles: ['reference_image'],
    imagesSig: 'current-sig',
  };
  const cachedRow = {
    id: 1,
    episode_id: 'ep-1',
    ir_processed: true,
    ir_backend: 'official',
    processed_prompt: '旧优化结果',
    prompt_snapshot: inputs.prompt,
    model_variant: 'model-1',
    duration: 13,
    ratio: '9:16',
    images_sig: 'old-v3-sig',
  };

  beforeAll(() => {
    oldEnv = {
      MINIMAXH3_IR_BACKEND: process.env.MINIMAXH3_IR_BACKEND,
      MINIMAXH3_IR_OPENH3_MODE: process.env.MINIMAXH3_IR_OPENH3_MODE,
      MINIMAXH3_IR_OPENH3_URL: process.env.MINIMAXH3_IR_OPENH3_URL,
      MINIMAXH3_IR_RETRY_DELAY_MS: process.env.MINIMAXH3_IR_RETRY_DELAY_MS,
    };
    process.env.MINIMAXH3_IR_BACKEND = 'openh3';
    process.env.MINIMAXH3_IR_OPENH3_MODE = 'direct';
    process.env.MINIMAXH3_IR_OPENH3_URL = 'http://sidecar.test';
    process.env.MINIMAXH3_IR_RETRY_DELAY_MS = '0';
    ServiceClass = require('./minimaxh3-ir.service').MinimaxH3IrService;
    assembleInputs = require('./minimaxh3-ir.service').assembleMinimaxH3IrInputs;
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const makeService = () => {
    const svc = Object.create(ServiceClass.prototype) as any;
    svc.logger = { log: jest.fn(), warn: jest.fn() };
    svc.mirrorBuffer = [];
    svc.debug = false;
    svc.abortedEpisodes = new Set<string>();
    svc.inflight = new Map<string, Promise<string>>();
    svc.attemptsByEpisode = new Map<string, number>();
    svc.lastErrorByEpisode = new Map<string, string>();
    // 用实例属性覆盖私有方法,确保 resolveForSubmitCore 的 .then() 能调用到
    (svc as any).upsertRow = jest.fn().mockResolvedValue(undefined);
    svc.spliceSupplementaryBlocks = jest.fn((text: string) => text);
    svc.modelConfig = {
      findProviderByVariantId: jest.fn(() => 'comfyui'),
      findVariant: jest.fn(() => ({ supports: { context_ir: true } })),
    };
    return svc;
  };

  const raw = {
    episodeId: 'ep-1',
    modelId: 'model-1',
    videoPrompt: inputs.prompt,
    duration: 13,
    ratio: '9:16',
    referenceImageUrls: inputs.imageUrls,
  };

  it('v3 official 旧行首次重算,成功后第二次命中缓存', async () => {
    const svc = makeService();
    svc.repo = {
      findOne: jest.fn()
        .mockResolvedValueOnce({ ...cachedRow })
        .mockResolvedValue({ ...cachedRow, images_sig: 'current-sig', ir_backend: 'openh3' }),
    };
    svc.buildInputs = jest.fn(() => ({ modelId: 'model-1', inputs }));
    svc.callContextIrApi = jest.fn().mockResolvedValue('新优化结果');
    svc.isRowUsable = jest.fn((row: any) =>
      !!row && row.ir_processed && row.ir_backend === 'openh3' && row.images_sig === inputs.imagesSig,
    );

    const first = await svc.preprocessEpisode(raw);
    // v3 旧行 isRowUsable=false → 返回 processing,触发懒重算
    expect(first).toBe('processing');

    // resolveForSubmit 第二次 findOne 拿到 v4 行,应直接命中缓存不走 IR
    const result = await svc.resolveForSubmit(raw);
    expect(result).toBe('旧优化结果');
    expect(svc.callContextIrApi).not.toHaveBeenCalled();
    expect(svc.upsertRow).not.toHaveBeenCalled();
  });

  it('同 episode 并发只重算一次', async () => {
    const svc = makeService();
    // 2026-11-10 放宽后,后端/画幅/参考图差异不再触发重算,只有提示词/模型族/产物空才 miss;
    // 此处用提示词不同制造「miss → 触发重算」前提(原依赖 ir_backend 不一致触发,现已不判定)。
    svc.repo = { findOne: jest.fn().mockResolvedValue({ ...cachedRow, prompt_snapshot: '旧提示词' }) };
    svc.buildInputs = jest.fn(() => ({ modelId: 'model-1', inputs }));
    let release!: (v: string) => void;
    svc.callContextIrApiLoop = jest.fn(
      () => new Promise<string>((resolve) => { release = resolve; }),
    );
    const p1 = svc.resolveForSubmit(raw);
    const p2 = svc.resolveForSubmit(raw);
    await Promise.resolve();
    expect(svc.callContextIrApiLoop).toHaveBeenCalledTimes(1);
    release('新优化结果');
    await expect(Promise.all([p1, p2])).resolves.toEqual(['新优化结果', '新优化结果']);
  });

  it('direct 使用独立 v6-direct 签名,旧 direct 缓存懒失效且 official/skill 公式不变', () => {
    const assembled = assembleInputs({
      isFl2v: false,
      isR2v: true,
      prompt: '分镜提示词',
      referenceImageUrls: ['https://oss/ref.png'],
    });
    const officialSig = require('crypto')
      .createHash('sha1')
      .update('v4\nhttps://oss/ref.pngreference_image')
      .digest('hex');
    const directSig = require('crypto')
      .createHash('sha1')
      .update('v6-direct\nhttps://oss/ref.pngreference_image')
      .digest('hex');
    expect(assembled.imagesSig).toBe(directSig);
    expect(assembled.imagesSig).not.toBe(officialSig);
  });
});
