/**
 * IR 输入族缓存契约(2026-11-07)
 *
 * 背景:IR 缓存可用性判定此前用「精确变体 id」比 model_variant,于是换视频模型变体
 * (哪怕只是 r2v → r2v-accel 这类**同族**变体)必然判失效 → 每片段真实重跑一次付费 IR
 * (¥5-7/片段、20~95s)。实测 stable 11 月 986 次 IR preprocess 请求里 24 次由此触发
 * (22 次为 r2v→r2v-accel,reprocess=false,即用户并未要求重优化)。
 *
 * 修法:缓存键的模型维度改用「IR 输入族」(r2v / fl2v / t2v)——
 * IR 输入(assembleMinimaxH3IrInputs)只由「族 + 提示词/时长/画幅/参考媒体」决定,
 * 族内各变体的 workflow 模板 r2v 节点结构逐字相同 → IR 输入逐字节相同 → 产物可复用。
 *
 * 本 spec 固化三组不变量:
 * ① 口径一致:前端按 supports 推导的族 == 后端按 workflow 模板推导的族(逐变体断言)。
 *    不一致 → 前端可能误判「同族可跳过预热」而后端判失效 → IR 退化成「视频提交内同步跑」。
 * ② 同族换变体:行可用(缓存命中)、resolveForSubmit 不调 MiniMax、preprocessEpisode 返 cached。
 * ③ 跨族 / 变体下架:必须判失效(宁可多跑一次,不误复用)。
 */

// model.json 与 workflow 模板都是本仓库内的权威配置,直接读源文件校验口径
const modelJson = require('./model.json');
import { Logger } from '@nestjs/common';
import { loadWorkflowTemplate } from './comfyui-shared';

type VariantCfg = {
  id: string;
  workflow?: string;
  enabled?: boolean;
  supports?: Record<string, any>;
};

const VARIANTS: VariantCfg[] = (modelJson?.variants || []) as VariantCfg[];
const contextIrVariants = VARIANTS.filter((v) => v?.supports?.context_ir === true);

describe('IR 输入族:缓存复用契约(2026-11-07)', () => {
  let ServiceClass: any;
  let irModelClassFromSupports: any;
  let irModelClassFromTemplate: any;
  let oldEnv: Record<string, string | undefined>;

  beforeAll(() => {
    oldEnv = {
      MINIMAXH3_IR_BACKEND: process.env.MINIMAXH3_IR_BACKEND,
      MINIMAXH3_IR_OPENH3_MODE: process.env.MINIMAXH3_IR_OPENH3_MODE,
    };
    // 固定后端口径(默认 official),避免本机 .env 里的 skill/openh3 影响断言
    process.env.MINIMAXH3_IR_BACKEND = 'official';
    process.env.MINIMAXH3_IR_OPENH3_MODE = 'direct';
    const mod = require('./minimaxh3-ir.service');
    ServiceClass = mod.MinimaxH3IrService;
    irModelClassFromSupports = mod.irModelClassFromSupports;
    irModelClassFromTemplate = mod.irModelClassFromTemplate;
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
    svc.inflight = new Map<string, Promise<string>>();
    svc.attemptsByEpisode = new Map<string, number>();
    svc.lastErrorByEpisode = new Map<string, string>();
    svc.abortedEpisodes = new Set<string>();
    svc.modelConfig = {
      findProviderByVariantId: jest.fn(() => 'comfyui'),
      findVariant: jest.fn((id: string) => VARIANTS.find((v) => v.id === id)),
      getEnabledVariants: jest.fn(() => VARIANTS),
      getProviderConfig: jest.fn(() => ({ id: 'comfyui', variants: VARIANTS })),
    };
    svc.videoProcessing = {
      appendVideoPromptDirectives: jest.fn((p: string) => p),
    };
    svc.repo = {
      findOne: jest.fn(),
      save: jest.fn().mockResolvedValue(undefined),
      update: jest.fn().mockResolvedValue(undefined),
    };
    svc.isH3IrModel = jest.fn(() => true);
    svc.spliceSupplementaryBlocks = jest.fn((text: string) => text);
    svc.upsertRow = jest.fn().mockResolvedValue(undefined);
    svc.callContextIrApi = jest.fn().mockResolvedValue('新优化结果');
    svc.tryResumePending = jest.fn();
    svc.warmUp = jest.fn();
    return svc;
  };

  /** 用真实 buildInputs 组装 IR 输入(读真实 workflow 模板,不做任何 mock) */
  const buildInputsOf = (svc: any, raw: any) => svc.buildInputs(raw);

  const rawOf = (modelId: string) => ({
    episodeId: 'ep-1',
    modelId,
    videoPrompt: '分镜提示词 【表演指令——角色必须活着】 {台词}',
    duration: 10,
    ratio: '21:9',
    referenceImageUrls: ['https://oss/a.png', 'https://oss/b.png'],
  });

  const rowOf = (over: Record<string, any> = {}) => ({
    id: 1,
    episode_id: 'ep-1',
    ir_processed: true,
    ir_backend: 'official',
    processed_prompt: '旧优化结果',
    prompt_snapshot: '分镜提示词 【表演指令——角色必须活着】 {台词}',
    model_variant: 'minimax-h3-r2v',
    duration: 10,
    ratio: '21:9',
    images_sig: '',
    ...over,
  });

  // ===== ① 前后端口径一致(前端 supports 推导 vs 后端模板推导)=====

  it('每个 context_ir 变体:supports 推导的族 == workflow 模板推导的族', () => {
    expect(contextIrVariants.length).toBeGreaterThan(0);
    const mismatches: string[] = [];
    for (const v of contextIrVariants) {
      const supportsClass = irModelClassFromSupports(v.supports);
      const templateClass = irModelClassFromTemplate(loadWorkflowTemplate(v.workflow!));
      if (supportsClass !== templateClass) {
        mismatches.push(`${v.id}(supports=${supportsClass}/模板=${templateClass})`);
      }
    }
    // 不一致时前端会误判「同族可跳过预热」→ IR 退化成视频提交内同步执行(阻塞 20~95s)
    expect(mismatches).toEqual([]);
  });

  it('族归属符合预期:六个 r2v 变体同族,fl2v / t2v 各自成族', () => {
    const byId = new Map(contextIrVariants.map((v) => [v.id, v]));
    const r2vIds = [
      'minimax-h3-r2v',
      'minimax-h3-r2v-accel',
      'minimax-h3-r2v-hd',
      'minimax-h3-r2v-turbo',
      'minimax-h3-r2v-optimized',
      'minimax-h3-r2v-turbo-fast',
    ];
    for (const id of r2vIds) {
      expect(byId.has(id)).toBe(true);
      expect(irModelClassFromSupports(byId.get(id)!.supports)).toBe('r2v');
      expect(irModelClassFromTemplate(loadWorkflowTemplate(byId.get(id)!.workflow!))).toBe('r2v');
    }
    expect(irModelClassFromSupports(byId.get('minimax-h3-fl2v')!.supports)).toBe('fl2v');
    expect(irModelClassFromSupports(byId.get('minimax-h3-t2v')!.supports)).toBe('t2v');
  });

  it('混合模板(同时含 r2v 与 load_first)→ unknown(保守,不跨族复用)', () => {
    // buildInputs 里 isFl2v / isR2v 各自独立计算:混合模板的真实组装是
    // 「fl2v 的媒体组装 + r2v 的标签转换」的混合体,任何单一族都描述不了它
    expect(irModelClassFromTemplate({ r2v: { class_type: 'x' } })).toBe('r2v');
    expect(irModelClassFromTemplate({ load_first: { class_type: 'x' } })).toBe('fl2v');
    expect(irModelClassFromTemplate({})).toBe('t2v');
    expect(irModelClassFromTemplate(null)).toBe('unknown');
    expect(
      irModelClassFromTemplate({ r2v: { class_type: 'x' }, load_first: { class_type: 'y' } }),
    ).toBe('unknown');
    // 仓库现存模板无一混合(双保险:真实模板集也断言一遍)
    for (const v of contextIrVariants) {
      const t = loadWorkflowTemplate(v.workflow!);
      expect(!!t['r2v'] && !!t['load_first']).toBe(false);
    }
  });

  it('复用矩阵:同族两两可复用,跨族一律不复用', () => {
    const svc = makeService();
    const ids = contextIrVariants.map((v) => v.id);
    const classOf = (id: string) => irModelClassFromTemplate(loadWorkflowTemplate(
      VARIANTS.find((v) => v.id === id)!.workflow!,
    ));
    for (const a of ids) {
      for (const b of ids) {
        const same = classOf(a) === classOf(b);
        expect({ a, b, reusable: svc.isSameIrModelClass(a, b) }).toEqual({
          a,
          b,
          reusable: same,
        });
      }
    }
  });

  // ===== ② 同族变体的 IR 输入逐字节相同(可复用的前提)=====

  it('同族变体(r2v → r2v-accel)的 IR 输入完全相同', () => {
    const svc = makeService();
    const a = buildInputsOf(svc, rawOf('minimax-h3-r2v'));
    const b = buildInputsOf(svc, rawOf('minimax-h3-r2v-accel'));
    expect(b.inputs.prompt).toBe(a.inputs.prompt);
    expect(b.inputs.duration).toBe(a.inputs.duration);
    expect(b.inputs.ratio).toBe(a.inputs.ratio);
    expect(b.inputs.imagesSig).toBe(a.inputs.imagesSig);
    expect(b.inputs.imageUrls).toEqual(a.inputs.imageUrls);
  });

  // ===== ③ 缓存判定:同族命中 / 跨族失效 / 变体下架保守失效 =====

  it('同族换变体 → 行可用(缓存命中,不重跑 IR)', () => {
    const svc = makeService();
    const { inputs } = buildInputsOf(svc, rawOf('minimax-h3-r2v-accel'));
    const row = rowOf({ model_variant: 'minimax-h3-r2v', images_sig: inputs.imagesSig });
    expect(svc.isRowUsable(row, 'minimax-h3-r2v-accel', inputs)).toBe(true);
  });

  it('精确同变体 → 行可用(既有行为零回归)', () => {
    const svc = makeService();
    const { inputs } = buildInputsOf(svc, rawOf('minimax-h3-r2v'));
    const row = rowOf({ model_variant: 'minimax-h3-r2v', images_sig: inputs.imagesSig });
    expect(svc.isRowUsable(row, 'minimax-h3-r2v', inputs)).toBe(true);
  });

  it('跨族(r2v → fl2v)→ 行不可用(必须重跑 IR)', () => {
    const svc = makeService();
    const { inputs } = buildInputsOf(svc, {
      ...rawOf('minimax-h3-fl2v'),
      firstFrameUrl: 'https://oss/first.png',
      lastFrameUrl: 'https://oss/last.png',
      referenceImageUrls: [],
    });
    const row = rowOf({
      model_variant: 'minimax-h3-r2v',
      images_sig: inputs.imagesSig,
      ratio: '',
    });
    expect(svc.isRowUsable(row, 'minimax-h3-fl2v', inputs)).toBe(false);
  });

  it('变体已从 model.json 下架(族不可知)→ 保守判失效,不复用旧产物', () => {
    const svc = makeService();
    const { inputs } = buildInputsOf(svc, rawOf('minimax-h3-r2v-accel'));
    const row = rowOf({
      model_variant: 'minimax-h3-r2v-removed',
      images_sig: inputs.imagesSig,
    });
    expect(svc.isRowUsable(row, 'minimax-h3-r2v-accel', inputs)).toBe(false);
  });

  // ===== ④ 端到端:同族换变体不得触发 MiniMax 调用 =====

  it('resolveForSubmit:同族换变体直接复用旧产物,不调用 IR 模型', async () => {
    const svc = makeService();
    const { inputs } = buildInputsOf(svc, rawOf('minimax-h3-r2v-accel'));
    svc.repo.findOne.mockResolvedValue(
      rowOf({ model_variant: 'minimax-h3-r2v', images_sig: inputs.imagesSig }),
    );
    await expect(svc.resolveForSubmit(rawOf('minimax-h3-r2v-accel'))).resolves.toBe('旧优化结果');
    expect(svc.callContextIrApi).not.toHaveBeenCalled();
    expect(svc.upsertRow).not.toHaveBeenCalled();
    // 行内变体被刷成当前变体(行始终反映"最近用哪个变体")
    // ⚠️ 必须用 update(只写一列)而非 save:save 会重读整行并把并发写的列回滚成旧值
    expect(svc.repo.update).toHaveBeenCalledWith(1, { model_variant: 'minimax-h3-r2v-accel' });
    expect(svc.repo.save).not.toHaveBeenCalled();
  });

  it('行内变体刷新失败不得影响复用(命中缓存仍返回旧产物,不抛错)', async () => {
    const svc = makeService();
    const { inputs } = buildInputsOf(svc, rawOf('minimax-h3-r2v-accel'));
    svc.repo.findOne.mockResolvedValue(
      rowOf({ model_variant: 'minimax-h3-r2v', images_sig: inputs.imagesSig }),
    );
    svc.repo.update.mockRejectedValue(new Error('DB 抖动'));
    await expect(svc.resolveForSubmit(rawOf('minimax-h3-r2v-accel'))).resolves.toBe('旧优化结果');
    expect(svc.callContextIrApi).not.toHaveBeenCalled();
  });

  it('preprocessEpisode:同族换变体返 cached(不后台重跑)', async () => {
    const svc = makeService();
    const { inputs } = buildInputsOf(svc, rawOf('minimax-h3-r2v-accel'));
    svc.repo.findOne.mockResolvedValue(
      rowOf({ model_variant: 'minimax-h3-r2v', images_sig: inputs.imagesSig }),
    );
    await expect(svc.preprocessEpisode(rawOf('minimax-h3-r2v-accel'))).resolves.toBe('cached');
    expect(svc.warmUp).not.toHaveBeenCalled();
  });

  it('resolveForSubmit:跨族必须重跑 IR(不得复用旧产物)', async () => {
    const svc = makeService();
    const fl2vRaw = {
      ...rawOf('minimax-h3-fl2v'),
      firstFrameUrl: 'https://oss/first.png',
      lastFrameUrl: 'https://oss/last.png',
      referenceImageUrls: [],
    };
    const { inputs } = buildInputsOf(svc, fl2vRaw);
    svc.repo.findOne.mockResolvedValue(
      rowOf({ model_variant: 'minimax-h3-r2v', images_sig: inputs.imagesSig, ratio: '' }),
    );
    await expect(svc.resolveForSubmit(fl2vRaw)).resolves.toBe('新优化结果');
    expect(svc.callContextIrApi).toHaveBeenCalledTimes(1);
  });

  it('手动强制重优化(reprocess)不受族判定影响:同族也强制重跑', async () => {
    const svc = makeService();
    const { inputs } = buildInputsOf(svc, rawOf('minimax-h3-r2v-accel'));
    svc.repo.findOne.mockResolvedValue(
      rowOf({ model_variant: 'minimax-h3-r2v', images_sig: inputs.imagesSig }),
    );
    await expect(
      svc.resolveForSubmit({ ...rawOf('minimax-h3-r2v-accel'), forceReprocess: true }),
    ).resolves.toBe('新优化结果');
    expect(svc.callContextIrApi).toHaveBeenCalledTimes(1);
  });

  it('构造期族口径自检:逐变体核对通过并打出自检日志(不抛错)', () => {
    const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const modelConfig = {
        findProviderByVariantId: jest.fn(() => 'comfyui'),
        findVariant: jest.fn((id: string) => VARIANTS.find((v) => v.id === id)),
        getEnabledVariants: jest.fn(() => VARIANTS),
        getProviderConfig: jest.fn(() => ({ id: 'comfyui', variants: VARIANTS })),
      };
      // 真实构造(走构造函数里的族口径自检分支)
      const svc = new ServiceClass(
        { findOne: jest.fn(), save: jest.fn() } as any,
        modelConfig as any,
        { appendVideoPromptDirectives: jest.fn((p: string) => p) } as any,
        {} as any,
      );
      expect(svc).toBeTruthy();
      const logged = logSpy.mock.calls.map((c: any[]) => String(c[0])).join('\n');
      const warned = warnSpy.mock.calls.map((c: any[]) => String(c[0])).join('\n');
      expect(logged).toContain('族口径自检通过');
      expect(warned).not.toContain('IR 输入族口径不一致');
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
