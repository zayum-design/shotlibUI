/**
 * 火山引擎图片分辨率档位契约（2026-11-23）
 *
 * 业务层只表达「我要 4K」，厂商按 model.json 的 supports.size.aspect_presets 选档：
 *   - 支持 4K 的变体 → 取该比例预设的**最高档**；
 *   - 最高档超过 max_pixels（厂商上限）的变体 → 被过滤掉 ⇒ 自动降级到次高档。
 *
 * 本 spec 锁住「不支持的降分辨率、支持的生成 4k」这条主契约：
 *   seedream-5-0      → 16:9 出 4096x2304、1:1 出 3072x3072（厂商最高档）
 *   seedream-5-0-pro  → max_pixels 把 4K 档挡掉 ⇒ 16:9 降级 2848x1600、1:1 降级 2048x2048
 */
import { VolcEngineImageAdapter } from './volcengine-image.adapter';

const modelJson = require('./model.json');
const VARIANTS: any[] = modelJson?.variants || [];

function makeAdapter(): any {
  const adapter = new VolcEngineImageAdapter();
  // doInitialize 会读 model.json 填 variants 与 supports 映射（无 API Key 也只是 warn）
  (adapter as any).doInitialize();
  return adapter;
}

function sizeOf(
  adapter: any,
  modelId: string,
  parameters: Record<string, any>,
): string {
  const body = adapter.transformRequest({
    modelId,
    taskType: 'image',
    operation: 'generate',
    input: { text: '测试提示词' },
    parameters,
  });
  return body.size;
}

describe('火山引擎 4K 档选档', () => {
  const adapter = makeAdapter();

  it('变体能力声明齐全（支持 4K 的变体声明 resolutions 含 4k）', () => {
    const v5 = VARIANTS.find((v) => v.id === 'doubao-seedream-5-0-260128');
    const vPro = VARIANTS.find(
      (v) => v.id === 'doubao-seedream-5-0-pro-260628',
    );
    expect(v5.supports.resolutions).toContain('4k');
    // max_resolution = 各比例真实最高档（21:9 的 4K 档 4704x2016）
    expect(v5.supports.max_resolution).toBe('4704x2016');
    // pro 的 4K 档被厂商 max_pixels 挡掉 ⇒ 只声明到 2K
    expect(vPro.supports.resolutions).not.toContain('4k');
    // pro 各比例真实最高档 = 21:9 → 3136x1344（16:9 只到 2848x1600）
    expect(vPro.supports.max_resolution).toBe('3136x1344');
  });

  it('厂商 min_pixels 下限（≈3.7MP）⇒ 1K 档不可交付，不声明 1k', () => {
    for (const id of [
      'doubao-seedream-5-0-260128',
      'doubao-seedream-5-0-lite-260128',
      'doubao-seedream-5-0-pro-260628',
    ]) {
      const v = VARIANTS.find((x) => x.id === id);
      expect(v.supports.resolutions).not.toContain('1k');
    }
  });

  it('支持 4K 的变体：16:9 出 4096x2304', () => {
    expect(
      sizeOf(adapter, 'doubao-seedream-5-0-260128', {
        aspectRatio: '16:9',
        resolution: '4k',
      }),
    ).toBe('4096x2304');
  });

  it('支持 4K 的变体：1:1 出厂商最高档 3072x3072', () => {
    expect(
      sizeOf(adapter, 'doubao-seedream-5-0-260128', {
        aspectRatio: '1:1',
        resolution: '4k',
      }),
    ).toBe('3072x3072');
  });

  it('支持 4K 的变体：3:4 竖屏出 2304x3072（短边在前）', () => {
    expect(
      sizeOf(adapter, 'doubao-seedream-5-0-260128', {
        aspectRatio: '3:4',
        resolution: '4k',
      }),
    ).toBe('2304x3072');
  });

  it('不支持 4K 的变体（pro）：16:9 降级到 2848x1600', () => {
    expect(
      sizeOf(adapter, 'doubao-seedream-5-0-pro-260628', {
        aspectRatio: '16:9',
        resolution: '4k',
      }),
    ).toBe('2848x1600');
  });

  it('不支持 4K 的变体（pro）：1:1 降级到 2048x2048', () => {
    expect(
      sizeOf(adapter, 'doubao-seedream-5-0-pro-260628', {
        aspectRatio: '1:1',
        resolution: '4k',
      }),
    ).toBe('2048x2048');
  });

  it('2k 档取**最低档**（厂商预设的档位名是 2K/4K，取中间档会误出 4K 尺寸）', () => {
    // seedream 的两档预设 = 2K 档(2848x1600) 与 4K 档(4096x2304)
    expect(
      sizeOf(adapter, 'doubao-seedream-5-0-260128', {
        aspectRatio: '16:9',
        resolution: '2k',
      }),
    ).toBe('2848x1600');
  });

  it('1k 档同样取最低档（厂商无更低档时按最低档出；该档未对外声明）', () => {
    expect(
      sizeOf(adapter, 'doubao-seedream-5-0-260128', {
        aspectRatio: '16:9',
        resolution: '1k',
      }),
    ).toBe('2848x1600');
  });

  it('未覆盖比例走兜底分支时也消费档位（4:5 + 4k 不再出 2K 级别小图）', () => {
    // aspect_presets 只覆盖 1:1/16:9/21:9/4:3/3:2 ⇒ 4:5 走兜底分支
    const size = sizeOf(adapter, 'doubao-seedream-5-0-260128', {
      aspectRatio: '4:5',
      resolution: '4k',
    });
    const [w, h] = size.split('x').map(Number);
    // 兜底分支按档位长边(4096)反算并夹在 max_pixels 内 ⇒ 长边显著大于 2160
    expect(Math.max(w, h)).toBeGreaterThanOrEqual(3600);
    expect(w * h).toBeLessThanOrEqual(10404496);
  });

  it('未覆盖比例 + 未传档位时沿用历史口径（按 min_pixels 起步）', () => {
    const size = sizeOf(adapter, 'doubao-seedream-5-0-260128', {
      aspectRatio: '4:5',
    });
    expect(size).toBe('2160x1728');
  });

  it('未传档位时行为不变（沿用默认选档口径）', () => {
    const withTier = sizeOf(adapter, 'doubao-seedream-5-0-260128', {
      aspectRatio: '16:9',
    });
    const withoutTier = sizeOf(adapter, 'doubao-seedream-5-0-260128', {
      aspectRatio: '16:9',
    });
    expect(withTier).toBe(withoutTier);
    expect(withoutTier).toBe('4096x2304');
  });
});
