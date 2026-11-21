/**
 * IR 缓存权威判定(2026-11-14 根治)
 *
 * 背景:此前「是否要重做 IR」有两套口径——
 *   ① 前端 irPrewarmSignature(前端提示词 + 时长/画幅/参考图 URL)
 *   ② 后端 isRowUsable(后端**组装后**的提示词快照 + IR 输入族)
 * 两口径不一致时,前端认为「本会话已跑过」而跳过并行预热,后端却判快照失效
 * → IR 退化成视频提交内串行同步执行(每段阻塞 2~3 分钟)。
 * build 环境 2026-11-14 实测:前端重建把主体清单从简版升级成完整版(含 <Picture N> 绑定),
 * 17 个片段快照全量失效,批量生成视频逐段重做 IR。
 *
 * 本组用例固化:后端 checkIrCache 是唯一权威(cached/stale/absent),
 * 且失配时给出可定位的差异摘要(长度 + 首个分歧点)。
 */
import { describeSnapshotDiff } from './minimaxh3-ir.service';

describe('describeSnapshotDiff(提示词差异摘要)', () => {
  it('定位首个分歧点并给出前后各 40 字上下文', () => {
    const oldText = 'A'.repeat(50) + '旧内容' + 'C'.repeat(20);
    const newText = 'A'.repeat(50) + '新内容' + 'C'.repeat(20);
    const diff = describeSnapshotDiff(oldText, newText);
    expect(diff.at).toBe(50);
    expect(diff.summary).toContain('首个分歧在第50字');
    expect(diff.oldHead).toContain('旧内容');
    expect(diff.newHead).toContain('新内容');
  });

  it('一方为另一方前缀时给出前缀提示而非越界下标', () => {
    const diff = describeSnapshotDiff('短提示词', '短提示词+追加内容');
    expect(diff.at).toBe('短提示词'.length);
    expect(diff.summary).toContain('前缀');
  });

  it('完全一致时分歧点等于长度', () => {
    const diff = describeSnapshotDiff('同样的提示词', '同样的提示词');
    expect(diff.at).toBe('同样的提示词'.length);
    expect(diff.oldHead).toBe('同样的提示词');
    expect(diff.newHead).toBe('同样的提示词');
  });

  it('空串不抛异常', () => {
    expect(() => describeSnapshotDiff('', 'abc')).not.toThrow();
    expect(describeSnapshotDiff('', 'abc').summary).toContain('旧0字');
  });
});

describe('MinimaxH3IrService.checkIrCache(权威判定)', () => {
  const raw = {
    episodeId: 'ep-1',
    modelId: 'model-1',
    videoPrompt: '当前提示词{台词}',
    duration: 13,
    ratio: '9:16',
    referenceImageUrls: ['https://oss/current.png'],
  };
  const inputs = {
    prompt: '当前提示词{台词}',
    duration: 13,
    ratio: '9:16',
    imageUrls: ['https://oss/current.png'],
    imageRoles: ['reference_image'],
    imagesSig: 'current-sig',
  };

  const makeService = () => {
    const ServiceClass = require('./minimaxh3-ir.service').MinimaxH3IrService;
    const svc = Object.create(ServiceClass.prototype) as any;
    svc.logger = { log: jest.fn(), warn: jest.fn() };
    svc.emit = jest.fn();
    svc.buildInputs = jest.fn(() => ({ modelId: 'model-1', inputs }));
    svc.isSameIrModelClass = jest.fn(() => true);
    // 非 H3 模型直接跳过(与 preprocessEpisode 同口径);这里当作 H3 模型
    svc.isH3IrModel = jest.fn(() => true);
    return svc;
  };

  it('快照一致 → cached', async () => {
    const svc = makeService();
    svc.repo = {
      findOne: jest.fn().mockResolvedValue({
        processed_prompt: '已优化结果',
        prompt_snapshot: inputs.prompt,
        model_variant: 'model-1',
      }),
    };
    const res = await svc.checkIrCache(raw);
    expect(res.status).toBe('cached');
  });

  it('提示词变更 → stale 且带差异摘要(能看出是头部还是正文变了)', async () => {
    const svc = makeService();
    svc.repo = {
      findOne: jest.fn().mockResolvedValue({
        processed_prompt: '已优化结果',
        prompt_snapshot: '- 角色：旧版清单\n分镜正文',
        model_variant: 'model-1',
      }),
    };
    const res = await svc.checkIrCache(raw);
    expect(res.status).toBe('stale');
    expect(res.reason).toContain('提示词已变更');
    expect(res.diff).toBeDefined();
    expect(res.diff!.at).toBeGreaterThanOrEqual(0);
  });

  it('产物为空 → stale', async () => {
    const svc = makeService();
    svc.repo = {
      findOne: jest.fn().mockResolvedValue({
        processed_prompt: null,
        prompt_snapshot: inputs.prompt,
        model_variant: 'model-1',
      }),
    };
    const res = await svc.checkIrCache(raw);
    expect(res.status).toBe('stale');
    expect(res.reason).toContain('产物为空');
  });

  it('非 H3 模型 → absent(与 preprocessEpisode 同口径,不判失效)', async () => {
    const svc = makeService();
    svc.isH3IrModel = jest.fn(() => false);
    svc.repo = { findOne: jest.fn() };
    const res = await svc.checkIrCache(raw);
    expect(res.status).toBe('absent');
    expect(svc.repo.findOne).not.toHaveBeenCalled();
  });

  it('组装失败(变体未配置工作流)→ stale 而不是 500', async () => {
    const svc = makeService();
    svc.buildInputs = jest.fn(() => {
      throw new Error('ComfyUI 变体 X 未配置工作流模板');
    });
    svc.repo = { findOne: jest.fn() };
    const res = await svc.checkIrCache(raw);
    expect(res.status).toBe('stale');
    expect(res.reason).toContain('组装失败');
  });

  it('无记录 → absent', async () => {
    const svc = makeService();
    svc.repo = { findOne: jest.fn().mockResolvedValue(null) };
    const res = await svc.checkIrCache(raw);
    expect(res.status).toBe('absent');
  });

  it('IR 输入族不同 → stale', async () => {
    const svc = makeService();
    svc.isSameIrModelClass = jest.fn(() => false);
    svc.repo = {
      findOne: jest.fn().mockResolvedValue({
        processed_prompt: '已优化结果',
        prompt_snapshot: inputs.prompt,
        model_variant: 'model-1',
      }),
    };
    const res = await svc.checkIrCache(raw);
    expect(res.status).toBe('stale');
    expect(res.reason).toContain('IR 输入族不同');
  });
});
