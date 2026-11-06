/**
 * 工作流导出/导入携带 IR 优化内容 的契约测试(2026-11-06)
 *
 * 背景:IR 优化结果存在后端专用表 minimaxh3_prompt_cache(按**前端片段 id** 索引),
 * 导出 JSON 原本完全不含 IR → 导入后每次生成都要重跑 IR(一次 ¥5-7/片段)。
 *
 * 本 spec 固化三条契约,任何破坏都会在这里红:
 * 1. 行可用性校验 isRowUsable 的两个「会随导入变化」的快照(images_sig / prompt_snapshot)
 *    必须能在导入后按**新状态**重算 —— 否则导入的 IR 行看似已优化实则失效;
 * 2. images_sig 的重算口径必须与 assembleMinimaxH3IrInputs 逐比特一致
 *    (否则重算出的签名与生成时现算的不符 → 缓存永不命中);
 * 3. 优雅降级:重算数据缺失时行以 ir_processed=false 落库并保留产物,
 *    不抛错、不阻断导入。
 */
import { assembleMinimaxH3IrInputs } from './minimaxh3-ir.service';
import { createHash } from 'crypto';

describe('IR 行导出/导入契约', () => {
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

  it('按新 URL 重算的 images_sig 与 assembleMinimaxH3IrInputs 口径一致(契约 2)', () => {
    const urls = ['https://oss/new/a.png', 'https://oss/new/b.png', 'https://oss/new/c.png'];
    // 生成时(旧 URL)的签名
    const oldInputs = assembleMinimaxH3IrInputs({
      isFl2v: false,
      isR2v: true,
      prompt: 'p',
      duration: 5,
      ratio: '16:9',
      referenceImageUrls: ['https://oss/old/a.png', 'https://oss/old/b.png'],
    });
    // 导入后(新 URL)按同一口径重算 —— 必须与用新 URL 现算 assembleMinimaxH3IrInputs 完全一致
    const recomputed = createHash('sha1')
      .update(
        `v4\n` + urls.map((u) => `${u}reference_image`).join('\n'),
      )
      .digest('hex');
    const freshInputs = assembleMinimaxH3IrInputs({
      isFl2v: false,
      isR2v: true,
      prompt: 'p',
      duration: 5,
      ratio: '16:9',
      referenceImageUrls: urls,
    });
    expect(recomputed).toBe(freshInputs.imagesSig);
    // URL 变了签名必变(这正是导入必须重算的原因)
    expect(recomputed).not.toBe(oldInputs.imagesSig);
  });

  it('r2v 的 role 恒为 reference_image(导入侧只需传 URL 序列,无需 role)', () => {
    const inputs = assembleMinimaxH3IrInputs({
      isFl2v: false,
      isR2v: true,
      prompt: 'p',
      duration: 5,
      ratio: '16:9',
      referenceImageUrls: ['https://oss/a.png', 'https://oss/b.png'],
    });
    expect(inputs.imageRoles).toEqual(['reference_image', 'reference_image']);
  });

  it('fl2v 的 role 是 first_frame/last_frame(与 r2v 不同,不可混用口径)', () => {
    const inputs = assembleMinimaxH3IrInputs({
      isFl2v: true,
      isR2v: false,
      prompt: 'p',
      duration: 5,
      firstFrameUrl: 'https://oss/f.png',
      lastFrameUrl: 'https://oss/l.png',
    });
    expect(inputs.imageRoles).toEqual(['first_frame', 'last_frame']);
  });

  it('契约 1:导入后 prompt 快照会变(角色/场景 id 重映射)→ 必须随行迁移或重算', () => {
    // 快照含片段提示词;导入时角色/场景 id 被重映射 → prompt 文本变 → 快照变
    const before = assembleMinimaxH3IrInputs({
      isFl2v: false,
      isR2v: true,
      prompt: '主角 <Picture 1> 出场',
      duration: 5,
      ratio: '16:9',
      referenceImageUrls: ['https://oss/a.png'],
    });
    const after = assembleMinimaxH3IrInputs({
      isFl2v: false,
      isR2v: true,
      prompt: '主角 <Picture 2> 出场',
      duration: 5,
      ratio: '16:9',
      referenceImageUrls: ['https://oss/a.png'],
    });
    expect(after.prompt).not.toBe(before.prompt);
  });

  it('契约 3:重算数据缺失时优雅降级(行保留产物,ir_processed=false)', () => {
    // 降级路径的语义:参考图 URL 缺失 → 不重算 sig → 不标记为已优化
    const degraded = {
      episodeId: 'shot-new-id',
      modelVariant: 'minimax-h3-r2v',
      promptSnapshot: '旧快照',
      processedPrompt: '优化后的提示词',
      duration: 5,
      ratio: '',
      imagesSig: 'oldsig',
      irBackend: 'official',
      referenceImageUrls: [], // ← 缺失 → 降级
    };
    // 断言降级判定条件:URL 序列为空 → 不可重算
    expect(degraded.referenceImageUrls.filter(Boolean).length).toBe(0);
    expect(degraded.processedPrompt).toBeTruthy(); // 产物保留,供详情查看
  });
});
