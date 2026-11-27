/**
 * ComfyUI SageAttention 加速变体契约(2026-11-23)
 *
 * 背景:SageAttention 在 ComfyUI 里是**进程级启动参数** `--use-sage-attention`
 * (`comfy/ldm/modules/attention.py:925` 在**模块导入期**赋值 `optimized_attention`),
 * 而 MiniMax-H3 的注意力在**整块 DiT 内部**(`comfy/ldm/minimax/model.py:207`)——
 * 所以它**不是工作流节点**,平台侧**无法按请求切换**,只能读出当前后端。
 *
 * 因此本平台的「sage 加速版」是**标注型变体**:工作流与标准版**逐字节相同**,
 * 加速完全来自服务器进程是否带 `--use-sage-attention`。
 *
 * 本 spec 锁四类易复发的不变量:
 * ① 工作流同源:sage 变体必须指向**标准版的同一份工作流文件**
 *    (不能偷偷换工作流——那就不是"标注"而是"另一个模型"了);
 * ② 声明一致:画布/时长/帧数公式/档位集合必须与标准版逐项相同
 *    (sage 只换后端,不换画布,否则出片尺寸会与标准版对不上);
 * ③ 后端读取容错:`/object_info` 的结构随 ComfyUI 版本有差异,
 *    解析必须能从 COMBO default / STRING default 任一通道取到后端,
 *    解析不出时降级为 unknown(**绝不抛错、绝不猜**);
 * ④ 降级不改变行为:探针未部署/网络异常时只影响日志标注,
 *    不影响提交、画布、档位与工作流选择。
 */
import {
  describeSageBackend,
  getCachedSageBackend,
  isSageAccelVariant,
  parseSageBackend,
  probeSageBackend,
  SageBackend,
} from './comfyui-sage';
import { pickVariantWorkflowKey } from './comfyui-shared';

const modelJson = require('./model.json');
const VARIANTS: any[] = modelJson?.variants || [];

const SAGE_R2V = 'pika-h3-flex-r2v-sage';
const SAGE_FL2V = 'pika-h3-flex-fl2v-sage';
const SAGE_4K = 'pika-h3-flex-r2v-4k-sage';

const stdR2v = VARIANTS.find((v) => v.id === 'pika-h3-flex-r2v');
const stdFl2v = VARIANTS.find((v) => v.id === 'pika-h3-flex-fl2v');
const std4k = VARIANTS.find((v) => v.id === 'pika-h3-flex-r2v-4k');
const sageR2v = VARIANTS.find((v) => v.id === SAGE_R2V);
const sageFl2v = VARIANTS.find((v) => v.id === SAGE_FL2V);
const sage4k = VARIANTS.find((v) => v.id === SAGE_4K);

describe('sage 加速变体声明(model.json)', () => {
  it('三个 sage 变体存在、启用、且带 sage_accel 标记', () => {
    for (const v of [sageR2v, sageFl2v, sage4k]) {
      expect(v).toBeDefined();
      expect(v.enabled).toBe(true);
      expect(v.type).toBe('video');
      expect(v.sage_accel).toBe(true);
    }
  });

  it('只有这三个变体带 sage_accel 标记(标准版不受影响)', () => {
    const marked = VARIANTS.filter((v) => v.sage_accel === true).map((v) => v.id);
    expect(marked.sort()).toEqual([SAGE_4K, SAGE_FL2V, SAGE_R2V].sort());
  });

  it('isSageAccelVariant 只认显式 true', () => {
    expect(isSageAccelVariant({ sage_accel: true })).toBe(true);
    expect(isSageAccelVariant({ sage_accel: false })).toBe(false);
    expect(isSageAccelVariant({})).toBe(false);
    expect(isSageAccelVariant(undefined)).toBe(false);
    expect(isSageAccelVariant('sage_accel')).toBe(false);
  });
});

describe('sage 变体工作流与标准版同源(标注型的核心保证)', () => {
  it('R2V:工作流 key 与标准版完全相同', () => {
    expect(sageR2v.workflow).toBe(stdR2v.workflow);
    expect(pickVariantWorkflowKey(sageR2v, '720p')).toBe(
      pickVariantWorkflowKey(stdR2v, '720p'),
    );
  });

  it('FL2V:工作流 key 与标准版完全相同', () => {
    expect(sageFl2v.workflow).toBe(stdFl2v.workflow);
  });

  it('4K:工作流与 4K 标准版完全相同(含 4k 档的 workflow_by_resolution)', () => {
    expect(sage4k.workflow).toBe(std4k.workflow);
    expect(sage4k.workflow_by_resolution).toEqual(std4k.workflow_by_resolution);
    expect(pickVariantWorkflowKey(sage4k, '4k')).toBe(
      pickVariantWorkflowKey(std4k, '4k'),
    );
  });

  it('画布/时长/帧数公式/档位集合与标准版逐项相同(sage 只换后端)', () => {
    expect(sageR2v.canvas).toEqual(stdR2v.canvas);
    expect(sageR2v.duration).toEqual(stdR2v.duration);
    expect(sageR2v.length_mode).toBe(stdR2v.length_mode);
    expect(sageR2v.supports.resolutions).toEqual(stdR2v.supports.resolutions);
    expect(sageR2v.supports.max_resolution).toBe(stdR2v.supports.max_resolution);

    expect(sageFl2v.canvas).toEqual(stdFl2v.canvas);
    expect(sageFl2v.supports.resolutions).toEqual(stdFl2v.supports.resolutions);

    expect(sage4k.canvas).toEqual(std4k.canvas);
    expect(sage4k.supports.resolutions).toEqual(std4k.supports.resolutions);
    expect(sage4k.supports.max_resolution).toBe(std4k.supports.max_resolution);
  });

  it('参考媒体能力与标准版同口径(不能因标注而丢能力位)', () => {
    expect(sageR2v.supports.reference_image).toBe(stdR2v.supports.reference_image);
    expect(sageR2v.supports.reference_video).toBe(stdR2v.supports.reference_video);
    expect(sageFl2v.supports.first_last_frame).toBe(stdFl2v.supports.first_last_frame);
  });
});

describe('attention 后端解析(/object_info 结构容错)', () => {
  const wrap = (required: Record<string, unknown>) => ({
    ShotLibSageProbe: { input: { required } },
  });

  it('COMBO options 通道:单选项 options[0] 即后端(COMBO 实测不下发 default)', () => {
    // 实测:ComfyUI 对 COMBO 只下发 options,meta 里没有 default
    const payload = wrap({ backend: [['sage']] });
    expect(parseSageBackend(payload)).toBe('sage');
    // 兼容 ["COMBO", {options:[...]}] 这种写法
    const payload2 = wrap({ backend: ['COMBO', { options: ['pytorch'] }] });
    expect(parseSageBackend(payload2)).toBe('pytorch');
  });

  it('COMBO default 若下发也能读(向后兼容未来版本)', () => {
    const payload = wrap({
      backend: [['sage', 'pytorch'], { default: 'sage' }],
    });
    expect(parseSageBackend(payload)).toBe('sage');
  });

  it('STRING default 通道:status 文本里正则取 backend=', () => {
    const payload = wrap({
      status: ['STRING', { default: 'backend=pytorch; sageattention=1.0.6' }],
    });
    expect(parseSageBackend(payload)).toBe('pytorch');
  });

  it('两通道都在时优先 status 文本(信息更全)', () => {
    const payload = wrap({
      backend: [['pytorch']],
      status: ['STRING', { default: 'backend=sage; sageattention=1.0.6' }],
    });
    expect(parseSageBackend(payload)).toBe('sage');
  });

  it('结构缺失/值非法 → unknown(不猜、不抛错)', () => {
    expect(parseSageBackend({})).toBe('unknown');
    expect(parseSageBackend(undefined)).toBe('unknown');
    expect(parseSageBackend({ ShotLibSageProbe: {} })).toBe('unknown');
    expect(parseSageBackend(wrap({ backend: ['COMBO', {}] }))).toBe('unknown');
    expect(parseSageBackend(wrap({ status: ['STRING', { default: '???' }] }))).toBe(
      'unknown',
    );
  });
});

describe('探测降级(探针未部署/网络异常不改变行为)', () => {
  const fakeFetcher = (impl: (url: string) => Promise<Response>) =>
    ((url: string) => impl(url)) as any;

  it('HTTP 404(探针未部署)→ unknown,不抛错', async () => {
    const result = await probeSageBackend(
      fakeFetcher(async () => ({ ok: false, status: 404 } as Response)),
      'http://x',
      { force: true },
    );
    expect(result.deployed).toBe(false);
    expect(result.backend).toBe('unknown');
    expect(result.detail).toContain('404');
  });

  it('HTTP 200 但无该类(目录在未注册)→ unknown', async () => {
    const result = await probeSageBackend(
      fakeFetcher(async () => ({
        ok: true,
        status: 200,
        text: async () => '{}',
      } as unknown as Response)),
      'http://x',
      { force: true },
    );
    expect(result.deployed).toBe(false);
    expect(result.backend).toBe('unknown');
    expect(result.detail).toContain('未注册');
  });

  it('网络异常 → unknown,不抛错', async () => {
    const result = await probeSageBackend(
      fakeFetcher(async () => {
        throw new Error('ECONNREFUSED');
      }),
      'http://x',
      { force: true },
    );
    expect(result.deployed).toBe(false);
    expect(result.backend).toBe('unknown');
  });

  it('正常返回 → 解析出后端', async () => {
    const body = JSON.stringify({
      ShotLibSageProbe: {
        input: {
          required: {
            backend: [['sage', 'pytorch'], { default: 'sage' }],
            status: ['STRING', { default: 'backend=sage; sageattention=1.0.6' }],
          },
        },
      },
    });
    const result = await probeSageBackend(
      fakeFetcher(async () => ({
        ok: true,
        status: 200,
        text: async () => body,
      } as unknown as Response)),
      'http://x',
      { force: true },
    );
    expect(result.deployed).toBe(true);
    expect(result.backend).toBe('sage');
  });

  it('缓存:60 秒内的第二次探测不再发 HTTP', async () => {
    let calls = 0;
    const body = JSON.stringify({
      ShotLibSageProbe: {
        input: {
          required: { status: ['STRING', { default: 'backend=sage' }] },
        },
      },
    });
    const result = await probeSageBackend(
      fakeFetcher(async () => {
        calls += 1;
        return {
          ok: true,
          status: 200,
          text: async () => body,
        } as unknown as Response;
      }),
      'http://x',
      { force: true },
    );
    expect(result.backend).toBe('sage');
    expect(getCachedSageBackend()).toBe('sage');
    // 再探一次(非 force)→ 命中缓存
    await probeSageBackend(
      fakeFetcher(async () => {
        calls += 1;
        throw new Error('不该被调用');
      }),
      'http://x',
    );
    expect(calls).toBe(1);
  });

  it('展示文案:未开 sage 时明确说「无加速效果」', () => {
    const text = describeSageBackend({
      deployed: true,
      backend: 'pytorch',
      detail: '当前 attention 后端 = pytorch',
      checkedAt: Date.now(),
    });
    expect(text).toContain('无加速效果');
    const unknownText = describeSageBackend({
      deployed: false,
      backend: 'unknown',
      detail: 'HTTP 404',
      checkedAt: Date.now(),
    });
    expect(unknownText).toContain('未知');
  });
});

describe('非 sage 变体零影响', () => {
  it('标准版变体不带 sage_accel 标记', () => {
    expect(stdR2v.sage_accel).toBeUndefined();
    expect(stdFl2v.sage_accel).toBeUndefined();
    expect(std4k.sage_accel).toBeUndefined();
  });

  it('SageBackend 类型只允许三种取值', () => {
    const values: SageBackend[] = ['sage', 'pytorch', 'unknown'];
    expect(values).toHaveLength(3);
  });
});
