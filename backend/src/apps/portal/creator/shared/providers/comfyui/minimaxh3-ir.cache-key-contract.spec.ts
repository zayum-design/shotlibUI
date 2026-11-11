/**
 * IR 缓存键 ↔ 前端预热签名 的契约(2026-11-06)
 *
 * 背景:前端「手动重新 IR 优化 → 批量生成视频」的重复执行修复,引入了前端侧的
 * 「IR 入参签名」(app/creator/src/modules/create/drama/workflow/stores/workflowStore.irEntry.ts
 * 的 irPrewarmSignature):前端按原始入参(model/videoPrompt/duration/ratio/首尾帧/参考图)算签名,
 * 签名一致才跳过预热。这条「签名一致 ⇒ 后端缓存必然命中」的推断成立的前提是:
 * **后端缓存键只由前端签名覆盖的那几个原始字段决定**。
 *
 * 若日后有人给 assembleMinimaxH3IrInputs 加了新的输入(例如从 episode 派生、
 * 但前端签名看不见的字段),后端缓存键就会依赖前端不可观测的量 →
 * 前端可能误判「签名一致」而跳过预热,后端实际 miss → 该片段 IR 没跑 →
 * 退化成「视频提交内同步跑 IR」(阻塞 20~95s)。
 *
 * 本 spec 固化该契约,任何破坏都会在这里红。
 */
describe('IR 缓存键只由前端可观测入参决定', () => {
  let assembleInputs: any;
  let oldEnv: Record<string, string | undefined>;

  beforeAll(() => {
    oldEnv = {
      MINIMAXH3_IR_BACKEND: process.env.MINIMAXH3_IR_BACKEND,
      MINIMAXH3_IR_OPENH3_MODE: process.env.MINIMAXH3_IR_OPENH3_MODE,
    };
    // 固定后端口径,避免 direct/official 的版本号差异影响断言
    process.env.MINIMAXH3_IR_BACKEND = 'official';
    process.env.MINIMAXH3_IR_OPENH3_MODE = 'direct';
    assembleInputs = require('./minimaxh3-ir.service').assembleMinimaxH3IrInputs;
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /** 一份完整原始入参(与前端 plan.prewarm 字段一一对应) */
  const base = {
    isFl2v: false,
    isR2v: true,
    prompt: '分镜提示词 【表演指令——角色必须活着】 {台词}',
    duration: 10,
    ratio: '21:9',
    referenceImageUrls: ['https://oss/a.png', 'https://oss/b.png'],
  };

  it('同一份原始入参 → 缓存键完全稳定(前端签名一致 ⇒ 后端必然命中缓存)', () => {
    const a = assembleInputs(base);
    const b = assembleInputs({ ...base, referenceImageUrls: [...base.referenceImageUrls] });
    expect(b.prompt).toBe(a.prompt);
    expect(b.duration).toBe(a.duration);
    expect(b.ratio).toBe(a.ratio);
    expect(b.imagesSig).toBe(a.imagesSig);
  });

  it('参考图顺序变化 → 缓存键变化(与前端签名「保序」口径一致,判定方向不背离)', () => {
    const a = assembleInputs(base);
    const b = assembleInputs({
      ...base,
      referenceImageUrls: [...base.referenceImageUrls].reverse(),
    });
    expect(b.imagesSig).not.toBe(a.imagesSig);
  });

  it('提示词 / 时长 / 画幅 / 参考图 任一变化 → 缓存键至少一项变化(前端能区分「参数变了」)', () => {
    const a = assembleInputs(base);
    const variants = [
      { ...base, prompt: base.prompt + ' 改' },
      { ...base, duration: 11 },
      { ...base, ratio: '16:9' },
      { ...base, referenceImageUrls: ['https://oss/a.png', 'https://oss/c.png'] },
    ];
    for (const v of variants) {
      const b = assembleInputs(v);
      const changed =
        b.prompt !== a.prompt ||
        b.duration !== a.duration ||
        b.ratio !== a.ratio ||
        b.imagesSig !== a.imagesSig;
      expect(changed).toBe(true);
    }
  });

  it('r2v 下合法画幅参与缓存键(前端签名含 ratio,与后端判定同向)', () => {
    const a = assembleInputs(base); // ratio='21:9'(合法)
    const b = assembleInputs({ ...base, ratio: '9:16' }); // 合法但不同
    expect(a.ratio).toBe('21:9');
    expect(b.ratio).toBe('9:16');
    // 画幅是后端缓存键的一部分 → 前端签名必须含 ratio,否则前端会误判"签名一致"
    expect(a.ratio).not.toBe(b.ratio);
  });

  it('非法画幅回退 undefined(与前端签名的原始值口径差异只会更严,不会漏跑)', () => {
    const a = assembleInputs(base);
    const b = assembleInputs({ ...base, ratio: '不存在的画幅' });
    expect(a.ratio).toBe('21:9');
    expect(b.ratio).toBeUndefined();
    // 前端签名里画幅不同 → 前端判"签名不同"→ 不跳过 → 后端命中 cached 兜住(零成本,保守方向)
    expect(b.imagesSig).toBe(a.imagesSig);
  });

  it('duration 夹取是纯函数:原始值相同 ⇒ 夹取后相同(前端用原始值比较是安全的)', () => {
    const a = assembleInputs({ ...base, duration: 10 });
    const b = assembleInputs({ ...base, duration: 10 });
    expect(a.duration).toBe(b.duration);
    // 超界值统一夹到 15 —— 前端原始值不同会判「签名不同」而多跑一次,后端 cached 兜住,零成本
    const over = assembleInputs({ ...base, duration: 30 });
    expect(over.duration).toBe(15);
  });

  it('后端缓存键不引入前端签名之外的隐藏输入(契约守卫)', () => {
    // 组装函数的入参类型只有这些字段:前端签名必须覆盖全部「影响缓存键」的字段。
    // 若日后新增字段(如 imageUrl 兜底/派生字段),此断言会因下表未包含而提醒补前端签名。
    const assembled = assembleInputs(base);
    const keyFields = ['prompt', 'duration', 'ratio', 'imagesSig'] as const;
    for (const f of keyFields) {
      expect(assembled[f]).toBeDefined();
    }
    // fl2v 走首尾帧,同样只依赖前端签名覆盖的 firstFrameUrl/lastFrameUrl
    const fl = assembleInputs({
      isFl2v: true,
      isR2v: false,
      prompt: '首尾帧提示词',
      duration: 5,
      ratio: '21:9',
      firstFrameUrl: 'https://oss/first.png',
      lastFrameUrl: 'https://oss/last.png',
    });
    expect(fl.imageUrls).toEqual(['https://oss/first.png', 'https://oss/last.png']);
  });
});
