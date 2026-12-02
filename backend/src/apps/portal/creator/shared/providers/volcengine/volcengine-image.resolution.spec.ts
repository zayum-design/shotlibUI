/**
 * 火山引擎图片分辨率档位契约（2026-11-27 按厂商官方文档更新）
 *
 * 官方口径（模型列表 / Seedream 5.5 教程 / 实测校准）：
 *   - 在售图片变体：5-0-pro-260628、5-5-261028、5-0-flash-260915（预设统一）
 *   - 像素值范围 [1280x720, 2048x2048x1.1025]（pro/flash）⇒ min_pixels=921600、
 *     max_pixels=4624220；5.5 上限放宽到 2880x2880（max_pixels=8294400）
 *   - 1K 档可交付（resolutions 含 1k）；4K 档超厂商上限 ⇒ 不声明
 *   - 已下线快照（260128 两变体）enabled:false，仅供历史任务查询，不参与选档断言
 *
 * 本 spec 锁住选档主契约：
 *   - 请求 4K（长边 4096）→ 就近取该比例预设最高档（不越过厂商上限）
 *   - 请求 1K/2K → 长边就近命中对应预设档
 */
import { VolcEngineImageAdapter } from './volcengine-image.adapter';

const modelJson = require('./model.json');
const VARIANTS: any[] = modelJson?.variants || [];

/** 在售图片变体（预设统一，选档行为一致） */
const ACTIVE_IMAGE_VARIANTS = [
  'doubao-seedream-5-0-pro-260628',
  'doubao-seedream-5-0-flash-260915',
];

/** 预设相同但待开通的变体（doubao-seedream-5-5-261028 需方舟控制台开通后启用） */
const PENDING_IMAGE_VARIANTS = ['doubao-seedream-5-5-261028'];

/** 预设统一断言覆盖的全部在售+待开通变体 */
const UNIFIED_PRESET_VARIANTS = [...ACTIVE_IMAGE_VARIANTS, ...PENDING_IMAGE_VARIANTS];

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

describe('火山引擎图片选档（2026-11-27 官方口径）', () => {
  const adapter = makeAdapter();

  it('在售变体声明齐全：resolutions=[1k,2k]、参考图上限 10、已下线变体 enabled=false', () => {
    for (const id of ACTIVE_IMAGE_VARIANTS) {
      const v = VARIANTS.find((x) => x.id === id);
      expect(v.enabled).toBe(true);
      expect(v.supports.resolutions).toEqual(['1k', '2k']);
      expect(v.supports.reference_image_max_count).toBe(10);
      const s = v.supports.size;
      expect(s.min_pixels).toBe(921600);
      // max_resolution = 各比例真实最高档（21:9 单档 3024x1296 为最高长边）
      expect(v.supports.max_resolution).toBe('3024x1296');
    }
    // 5.5 官方在售但当前账号未开通（ModelNotOpen）⇒ 停用待开通，配置保持正确
    for (const id of PENDING_IMAGE_VARIANTS) {
      const v = VARIANTS.find((x) => x.id === id);
      expect(v.enabled).toBe(false);
      expect(v.supports.resolutions).toEqual(['1k', '2k']);
      expect(v.supports.size.max_pixels).toBe(8294400);
    }
    // 厂商已下线的 260128 快照必须保持停用（接口实测 InvalidEndpoint.ClosedEndpoint）
    for (const id of [
      'doubao-seedream-5-0-260128',
      'doubao-seedream-5-0-lite-260128',
    ]) {
      expect(VARIANTS.find((x) => x.id === id).enabled).toBe(false);
    }
  });

  it('预设全部落在 [min_pixels, max_pixels] 合规区间', () => {
    for (const id of ACTIVE_IMAGE_VARIANTS) {
      const s = VARIANTS.find((x) => x.id === id).supports.size;
      for (const presets of Object.values(s.aspect_presets) as string[][]) {
        for (const p of presets) {
          const [w, h] = p.split('x').map(Number);
          expect(w * h).toBeGreaterThanOrEqual(s.min_pixels);
          expect(w * h).toBeLessThanOrEqual(s.max_pixels);
        }
      }
    }
  });

  it.each(UNIFIED_PRESET_VARIANTS)('%s：1k 档命中厂商 1K 档（≈1MP）', (id) => {
    expect(
      sizeOf(adapter, id, { aspectRatio: '1:1', resolution: '1k' }),
    ).toBe('1024x1024');
    expect(
      sizeOf(adapter, id, { aspectRatio: '16:9', resolution: '1k' }),
    ).toBe('1280x720');
    expect(
      sizeOf(adapter, id, { aspectRatio: '4:3', resolution: '1k' }),
    ).toBe('1152x864');
    expect(
      sizeOf(adapter, id, { aspectRatio: '3:2', resolution: '1k' }),
    ).toBe('1248x832');
  });

  it.each(UNIFIED_PRESET_VARIANTS)('%s：2k 档命中厂商 2K 档（≈4MP）', (id) => {
    expect(
      sizeOf(adapter, id, { aspectRatio: '1:1', resolution: '2k' }),
    ).toBe('2048x2048');
    expect(
      sizeOf(adapter, id, { aspectRatio: '16:9', resolution: '2k' }),
    ).toBe('2560x1440');
    expect(
      sizeOf(adapter, id, { aspectRatio: '3:2', resolution: '2k' }),
    ).toBe('2496x1664');
  });

  it.each(UNIFIED_PRESET_VARIANTS)('%s：21:9 单档（业务 1k/2k 均出该档）', (id) => {
    // 21:9 长边与业务档位长边错位，保持单档口径（与旧系统行为一致）
    expect(
      sizeOf(adapter, id, { aspectRatio: '21:9', resolution: '1k' }),
    ).toBe('3024x1296');
    expect(
      sizeOf(adapter, id, { aspectRatio: '21:9', resolution: '2k' }),
    ).toBe('3024x1296');
  });

  it.each(UNIFIED_PRESET_VARIANTS)(
    '%s：4k 请求就近取预设最高档（不越过厂商上限）',
    (id) => {
      expect(
        sizeOf(adapter, id, { aspectRatio: '16:9', resolution: '4k' }),
      ).toBe('2560x1440');
      expect(
        sizeOf(adapter, id, { aspectRatio: '1:1', resolution: '4k' }),
      ).toBe('2048x2048');
    },
  );

  it.each(UNIFIED_PRESET_VARIANTS)('%s：竖屏比例短边在前', (id) => {
    expect(
      sizeOf(adapter, id, { aspectRatio: '3:4', resolution: '2k' }),
    ).toBe('1728x2304');
    expect(
      sizeOf(adapter, id, { aspectRatio: '9:16', resolution: '1k' }),
    ).toBe('720x1280');
  });

  it.each(UNIFIED_PRESET_VARIANTS)('%s：未传档位取中间档（=高档，旧口径）', (id) => {
    expect(sizeOf(adapter, id, { aspectRatio: '16:9' })).toBe('2560x1440');
  });

  it.each(UNIFIED_PRESET_VARIANTS)(
    '%s：未覆盖比例（4:5）走兜底分支并消费档位',
    (id) => {
      const maxPixels = VARIANTS.find((x) => x.id === id).supports.size
        .max_pixels;
      // 未传档位：按 min_pixels 起步反算（4:5 → 1088x880）
      expect(sizeOf(adapter, id, { aspectRatio: '4:5' })).toBe('1088x880');
      // 4k：按档位长边反算并夹在 max_pixels 内（4:5 → 长边 2400）
      const size = sizeOf(adapter, id, { aspectRatio: '4:5', resolution: '4k' });
      const [w, h] = size.split('x').map(Number);
      expect(Math.max(w, h)).toBeGreaterThanOrEqual(2400);
      expect(w * h).toBeLessThanOrEqual(maxPixels);
    },
  );
});
