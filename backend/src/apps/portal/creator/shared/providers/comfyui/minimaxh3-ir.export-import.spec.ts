/**
 * 工作流导出/导入携带 IR 优化内容 的契约测试(2026-11-06,审阅后重写)
 *
 * 背景:IR 优化结果存在后端专用表 minimaxh3_prompt_cache(按**前端片段 id** 索引),
 * 导出 JSON 原本完全不含 IR → 导入后每次生成都要重跑 IR(一次 ¥5-7/片段)。
 *
 * ⚠️ 本 spec 初版是「手写复刻哈希公式」的假测试(测不到生产路径,却与生产实现
 * 自相矛盾:测试断言 fl2v role 是 first_frame/last_frame,而生产 importRows
 * 恰恰硬编码 reference_image)。审阅后重写为**直接调用生产 importRows**,
 * 用 mock repo 捕获真实落库值,再与生产 assembleMinimaxH3IrInputs 现算值比对。
 *
 * 固化的契约(任何破坏都会在这里红):
 * 1. importRows 落库的 images_sig 必须与「用新 URL 现算 assembleMinimaxH3IrInputs」
 *    **逐比特一致** —— 否则导入的行永不命中缓存(IR 白跑一次);
 * 2. importRows 落库的 prompt_snapshot 必须与生成路径一致(含反AI后缀 +
 *    [图N]→<Picture N> 标签转换);
 * 3. fl2v 与 r2v 的签名口径不同(role 分别为 first_frame/last_frame 与
 *    reference_image)—— importRows 必须按模板判定,不可混用;
 * 4. r2v 超过 9 张参考图必须按 MAX_IR_REFERENCE_IMAGES 截断后算签名;
 * 5. 优雅降级:重算数据缺失时行以 ir_processed=false 落库并保留产物。
 */
import { assembleMinimaxH3IrInputs } from './minimaxh3-ir.service';

type Row = Record<string, any>;

/** mock repo:捕获 findOne/create/save 的落库行 */
function makeRepo(existing: Row | null = null) {
  const saved: Row[] = [];
  return {
    saved,
    findOne: async () => existing,
    find: async () => (existing ? [existing] : []),
    create: (init: Row) => ({ ...init }),
    save: async (row: Row) => {
      saved.push({ ...row });
      return row;
    },
  };
}

/** 构造一个只依赖被测方法的 service 实例(绕过 Nest 注入) */
function makeService(repo: any, videoModels: any[] = []) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { MinimaxH3IrService } = require('./minimaxh3-ir.service');
  const svc = Object.create(MinimaxH3IrService.prototype) as any;
  svc.repo = repo;
  svc.modelConfig = {
    findVariant: (id: string) => {
      const v = videoModels.find((m) => m.id === id);
      return v ? { workflow: v.workflow, supports: {} } : undefined;
    },
  };
  // 反AI后缀:生产用 VideoProcessingService.appendVideoPromptDirectives,
  // 这里用与生产同款的确定性实现(加固定后缀),验证快照链路而非模板内容
  svc.videoProcessing = {
    appendVideoPromptDirectives: (p: string) => (p ? `${p}\n[ANTI-AI]` : p),
  };
  svc.emit = () => {};
  svc.dbg = () => {};
  return svc;
}

const R2V_VARIANT = { id: 'minimax-h3-r2v', workflow: 'h3-r2v' };
const FL2V_VARIANT = { id: 'minimax-h3-fl2v', workflow: 'h3-fl2v' };

describe('IR 行导入:重算口径必须与生成路径逐比特一致', () => {
  let oldEnv: Record<string, string | undefined>;

  beforeAll(() => {
    oldEnv = {
      MINIMAXH3_IR_BACKEND: process.env.MINIMAXH3_IR_BACKEND,
      MINIMAXH3_IR_OPENH3_MODE: process.env.MINIMAXH3_IR_OPENH3_MODE,
    };
    process.env.MINIMAXH3_IR_BACKEND = 'official';
    process.env.MINIMAXH3_IR_OPENH3_MODE = 'direct';
  });

  afterAll(() => {
    process.env.MINIMAXH3_IR_BACKEND = oldEnv.MINIMAXH3_IR_BACKEND;
    process.env.MINIMAXH3_IR_OPENH3_MODE = oldEnv.MINIMAXH3_IR_OPENH3_MODE;
  });

  it('契约 1+2:r2v 导入后落库的 sig 与快照 == 生成路径现算值', async () => {
    const urls = ['https://oss/new/a.png', 'https://oss/new/b.png', 'https://oss/new/c.png'];
    const repo = makeRepo();
    const svc = makeService(repo, [R2V_VARIANT]);
    await svc.importRows([
      {
        episodeId: 'shot-1',
        modelVariant: 'minimax-h3-r2v',
        promptSnapshot: '旧快照',
        processedPrompt: '优化后提示词',
        duration: 5,
        ratio: '16:9',
        imagesSig: 'oldsig',
        irBackend: 'official',
        referenceImageUrls: urls,
        videoPrompt: '角色[图1]出场 场景[图片2]',
      },
    ]);
    expect(repo.saved).toHaveLength(1);
    const row = repo.saved[0];
    // 生成路径现算(权威口径)
    const gen = assembleMinimaxH3IrInputs({
      isFl2v: false,
      isR2v: true,
      prompt: '角色[图1]出场 场景[图片2]\n[ANTI-AI]',
      duration: 5,
      ratio: '16:9',
      referenceImageUrls: urls,
    });
    expect(row.images_sig).toBe(gen.imagesSig);
    expect(row.prompt_snapshot).toBe(gen.prompt);
    // 标签转换必须生效(快照里是 <Picture N> 而非 [图1])
    expect(row.prompt_snapshot).toContain('<Picture 1>');
    expect(row.prompt_snapshot).not.toContain('[图1]');
    // duration/ratio 也必须落权威重算值(生成路径 upsertRow 落的就是 inputs.duration/ratio)
    expect(row.duration).toBe(gen.duration);
    expect(row.ratio).toBe(gen.ratio || '');
    // 可用 → ir_processed=true
    expect(row.ir_processed).toBe(true);
  });

  it('契约 3:fl2v 用 first_frame/last_frame role(不可与 r2v 混用)', async () => {
    const repo = makeRepo();
    const svc = makeService(repo, [FL2V_VARIANT]);
    await svc.importRows([
      {
        episodeId: 'shot-fl',
        modelVariant: 'minimax-h3-fl2v',
        promptSnapshot: '旧',
        processedPrompt: '产物',
        duration: 5,
        ratio: '',
        imagesSig: 'oldsig',
        irBackend: 'official',
        referenceImageUrls: [], // fl2v 不传角色参考图
        videoPrompt: '首尾帧提示词',
        firstFrameUrl: 'https://oss/new/first.png',
        lastFrameUrl: 'https://oss/new/last.png',
      },
    ]);
    const row = repo.saved[0];
    const gen = assembleMinimaxH3IrInputs({
      isFl2v: true,
      isR2v: false,
      prompt: '首尾帧提示词\n[ANTI-AI]',
      duration: 5,
      firstFrameUrl: 'https://oss/new/first.png',
      lastFrameUrl: 'https://oss/new/last.png',
    });
    expect(row.images_sig).toBe(gen.imagesSig);
    expect(gen.imageRoles).toEqual(['first_frame', 'last_frame']);
    expect(row.ir_processed).toBe(true);
  });

  it('契约 4:r2v 超 9 张参考图按上限截断后算签名', async () => {
    const urls = Array.from({ length: 11 }, (_, i) => `https://oss/new/${i}.png`);
    const repo = makeRepo();
    const svc = makeService(repo, [R2V_VARIANT]);
    await svc.importRows([
      {
        episodeId: 'shot-many',
        modelVariant: 'minimax-h3-r2v',
        promptSnapshot: '旧',
        processedPrompt: '产物',
        duration: 5,
        ratio: '16:9',
        imagesSig: 'oldsig',
        irBackend: 'official',
        referenceImageUrls: urls,
        videoPrompt: 'p',
      },
    ]);
    const row = repo.saved[0];
    const gen = assembleMinimaxH3IrInputs({
      isFl2v: false,
      isR2v: true,
      prompt: 'p\n[ANTI-AI]',
      duration: 5,
      ratio: '16:9',
      referenceImageUrls: urls,
    });
    expect(gen.imageUrls).toHaveLength(9); // 上限 9
    expect(row.images_sig).toBe(gen.imagesSig);
  });

  it('契约 5:缺重算数据时优雅降级(失效态 + 保留产物,不抛错)', async () => {
    const repo = makeRepo();
    const svc = makeService(repo, [R2V_VARIANT]);
    const res = await svc.importRows([
      {
        episodeId: 'shot-degraded',
        modelVariant: 'minimax-h3-r2v',
        promptSnapshot: '旧快照',
        processedPrompt: '保留的产物',
        duration: 5,
        ratio: '16:9',
        imagesSig: 'oldsig',
        irBackend: 'official',
        referenceImageUrls: [],
        videoPrompt: '', // 缺提示词 → 无法重算
      },
    ]);
    expect(res).toEqual({ imported: 0, degraded: 1 });
    const row = repo.saved[0];
    expect(row.ir_processed).toBe(false); // 失效态:下次生成自动重跑
    expect(row.processed_prompt).toBe('保留的产物'); // 产物保留供查看
  });

  it('跨后端导入(ir_backend 不同)必须降级,不得标记为可用', async () => {
    const repo = makeRepo();
    const svc = makeService(repo, [R2V_VARIANT]);
    const res = await svc.importRows([
      {
        episodeId: 'shot-cross',
        modelVariant: 'minimax-h3-r2v',
        promptSnapshot: '旧',
        processedPrompt: '产物',
        duration: 5,
        ratio: '16:9',
        imagesSig: 'oldsig',
        irBackend: 'skill', // 与当前后端(official)不同
        referenceImageUrls: ['https://oss/a.png'],
        videoPrompt: 'p',
      },
    ]);
    expect(res.degraded).toBe(1);
    expect(repo.saved[0].ir_processed).toBe(false);
  });

  it('并发撞唯一索引(23505)时重查更新,不抛错中断整批导入', async () => {
    // 模拟:第一次 findOne 返回 null(对方还没建行)→ create → save 撞唯一索引
    const saved: Row[] = [];
    let findOneCalls = 0;
    const repo = {
      saved,
      findOne: async () => {
        findOneCalls += 1;
        // 第一次查不到(并发另一方刚建行),第二次能查到
        return findOneCalls === 1 ? null : { episode_id: 'shot-race', id: 7 };
      },
      find: async () => [],
      create: (init: Row) => ({ ...init }),
      save: async (row: Row) => {
        if (findOneCalls === 1) {
          const err: any = new Error('duplicate key value violates unique constraint');
          err.code = '23505';
          throw err;
        }
        saved.push({ ...row });
        return row;
      },
    };
    const svc = makeService(repo, [R2V_VARIANT]);
    const res = await svc.importRows([
      {
        episodeId: 'shot-race',
        modelVariant: 'minimax-h3-r2v',
        promptSnapshot: '旧',
        processedPrompt: '产物',
        duration: 5,
        ratio: '16:9',
        imagesSig: 'oldsig',
        irBackend: 'official',
        referenceImageUrls: ['https://oss/a.png'],
        videoPrompt: 'p',
      },
    ]);
    // 不抛错,且行最终写入成功
    expect(res.imported).toBe(1);
    expect(saved).toHaveLength(1);
    expect(saved[0].episode_id).toBe('shot-race');
  });

  it('画幅口径:r2v 传入合法画幅时保留并落库一致(不误判失效)', () => {
    // 口径澄清(2026-11-07 二次核查实测 dev 库 290 行存量数据后修正):
    // assembleMinimaxH3IrInputs 的 ratio 决策是
    //   isFl2v ? undefined : (ratioParam 命中 H3_RATIOS ? ratioParam : isR2v ? undefined : '16:9')
    // H3_RATIOS 含项目全部画幅(21:9/16:9/4:3/1:1/3:4/9:16)→ **r2v 传入合法画幅时
    // inputs.ratio 就是该画幅**(源码注释"r2v 恒 adaptive"与代码实际不符,勿据注释推断)。
    // 故存量行的 ratio(9:16/16:9/21:9)与生成侧现算值同口径 → 严格比较即可,无需放宽。
    const svc: any = Object.create(
      require('./minimaxh3-ir.service').MinimaxH3IrService.prototype,
    );
    const isRowUsable = svc.isRowUsable.bind(svc);
    const inputs = assembleMinimaxH3IrInputs({
      isFl2v: false,
      isR2v: true,
      prompt: 'p\n[ANTI-AI]',
      duration: 5,
      ratio: '9:16',
      referenceImageUrls: ['https://oss/a.png'],
    });
    expect(inputs.ratio).toBe('9:16');
    const baseRow = {
      episode_id: 'x',
      ir_processed: true,
      ir_backend: 'official',
      prompt_snapshot: inputs.prompt,
      model_variant: 'minimax-h3-r2v',
      duration: inputs.duration,
      images_sig: inputs.imagesSig,
    };
    // 画幅一致 → 可用
    expect(isRowUsable({ ...baseRow, ratio: '9:16' }, 'minimax-h3-r2v', inputs)).toBe(true);
    // 画幅不同(用户改了项目画幅)→ 必须判失效(重跑 IR 是正确行为)
    expect(isRowUsable({ ...baseRow, ratio: '16:9' }, 'minimax-h3-r2v', inputs)).toBe(false);
    // 其他字段不匹配同样判失效
    expect(
      isRowUsable({ ...baseRow, ratio: '9:16', images_sig: 'othersig' }, 'minimax-h3-r2v', inputs),
    ).toBe(false);
  });
});
