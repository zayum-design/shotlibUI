/**
 * 画幅/分辨率尺寸推导回归测试(2026-11-06)
 *
 * 覆盖三处修复:
 * 1) 21:9 画幅此前不在 ASPECT_SIZE 表里 → resolveSize 兜底走 16:9 基准,
 *    前端选 21:9 的项目实际渲染成 16:9(日志实证 ratio=21:9 → 尺寸=1248x704);
 * 2) 1080p 档位此前不开放(前端下拉只有 480p/720p);
 * 3) 21:9 走 ASPECT_SIZE × scale(level/540) 路径,需保证 32 对齐与比例偏差可控。
 *
 * 另覆盖「高清版」原生画布(2026-11-06 新增,见 resolveHdSize):
 * 4) H3 原生画布 = 短边 768(官方训练分辨率)。标准版阶梯把 21:9@720p 压到短边 544
 *    (=原生的 71%)→ 远景人脸在 VAE latent 里没有足够高频信息,服务器实测必糊。
 *    高清版按原生短边出画布,且逐维不小于标准版(只增不减,零回归)。
 */
import { readVariantCanvasShortEdge, resolveHdSize, resolveSize } from './comfyui-shared';
import type { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';

const req = (params: Record<string, unknown>): UnifiedModelRequest =>
  ({ parameters: params } as unknown as UnifiedModelRequest);

/** 比例偏差(%) */
const ratioDeviation = (w: number, h: number, ratio: string): number => {
  const [rw, rh] = ratio.split(':').map(Number);
  return (Math.abs(w / h - rw / rh) / (rw / rh)) * 100;
};

/** H3 原生短边(官方训练分辨率,16:9 → 1344×768) */
const NATIVE_SHORT_EDGE = 768;
/** H3 训练长边上限 */
const MAX_SIDE = 1920;
const ALL_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];

describe('resolveSize 画幅尺寸推导', () => {
  it('21:9 不再退化成 16:9(修复画幅 bug)', () => {
    const { width, height } = resolveSize(req({ ratio: '21:9', resolution: '720p' }));
    // 修复前:ASPECT_SIZE 无 21:9 → 兜底返回 16:9 基准 1248x704
    expect(`${width}x${height}`).not.toBe('1248x704');
    // 修复后:21:9 应是宽屏(宽明显大于高)
    expect(width).toBeGreaterThan(height * 2);
    expect(width).toBe(1280);
    expect(height).toBe(544);
  });

  it('各画幅在 720p 下均 32 对齐且比例偏差可控(≤4%)', () => {
    for (const ratio of ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']) {
      const { width, height } = resolveSize(req({ ratio, resolution: '720p' }));
      expect(width % 32).toBe(0);
      expect(height % 32).toBe(0);
      expect(ratioDeviation(width, height, ratio)).toBeLessThanOrEqual(4);
    }
  });

  it('1080p 档位:宽不超过 H3 训练分辨率上限 1920', () => {
    for (const ratio of ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']) {
      const { width, height } = resolveSize(req({ ratio, resolution: '1080p' }));
      expect(Math.max(width, height)).toBeLessThanOrEqual(1920);
      expect(width % 32).toBe(0);
      expect(height % 32).toBe(0);
      expect(ratioDeviation(width, height, ratio)).toBeLessThanOrEqual(4);
    }
    // 16:9 1080p = H3 训练分辨率上限基准 1920x1088
    expect(resolveSize(req({ ratio: '16:9', resolution: '1080p' }))).toEqual({
      width: 1920,
      height: 1088,
    });
  });

  it('21:9 在 1080p 下仍是宽屏且像素量不超 16:9 同档', () => {
    const wide = resolveSize(req({ ratio: '21:9', resolution: '1080p' }));
    const std = resolveSize(req({ ratio: '16:9', resolution: '1080p' }));
    expect(wide.width).toBeGreaterThan(wide.height * 2);
    expect(wide.width * wide.height).toBeLessThan(std.width * std.height);
  });

  it('显式宽高优先于画幅/档位(不变既有行为)', () => {
    expect(resolveSize(req({ width: 1024, height: 1024, ratio: '21:9', resolution: '1080p' }))).toEqual({
      width: 1024,
      height: 1024,
    });
  });

  it('未传画幅时兜底 16:9(不变既有行为)', () => {
    expect(resolveSize(req({ resolution: '720p' }))).toEqual({ width: 1248, height: 704 });
  });
});

describe('resolveHdSize 高清版原生画布', () => {
  it('21:9@720p 提到 H3 原生画布 1792x768(短边 544 → 768)', () => {
    // 服务器实测根因:标准版 21:9@720p = 1280x544,短边只有原生的 71%
    // → 远景角色仅 ~55px 高、脸完全是糊团(近景脸 119px 也蜡化)
    const std = resolveSize(req({ ratio: '21:9', resolution: '720p' }));
    expect(std).toEqual({ width: 1280, height: 544 });
    const hd = resolveHdSize(req({ ratio: '21:9', resolution: '720p' }), NATIVE_SHORT_EDGE);
    expect(hd).toEqual({ width: 1792, height: 768 });
    // 短边 = H3 原生短边 768,像素量 1.98×
    expect(Math.min(hd.width, hd.height)).toBe(NATIVE_SHORT_EDGE);
    expect(hd.width * hd.height / (std.width * std.height)).toBeCloseTo(1.98, 1);
  });

  it('16:9 / 9:16 同样提到原生短边 768', () => {
    expect(resolveHdSize(req({ ratio: '16:9', resolution: '720p' }), NATIVE_SHORT_EDGE)).toEqual({
      width: 1344,
      height: 768,
    });
    expect(resolveHdSize(req({ ratio: '9:16', resolution: '720p' }), NATIVE_SHORT_EDGE)).toEqual({
      width: 768,
      height: 1344,
    });
  });

  it('逐维不小于标准版画布(1:1 / 4:3 / 3:4 标准版已超过原生,不得被缩小)', () => {
    for (const ratio of ALL_RATIOS) {
      for (const res of ['720p', '1080p']) {
        const std = resolveSize(req({ ratio, resolution: res }));
        const hd = resolveHdSize(req({ ratio, resolution: res }), res === '1080p' ? 1088 : NATIVE_SHORT_EDGE);
        expect(hd.width).toBeGreaterThanOrEqual(std.width);
        expect(hd.height).toBeGreaterThanOrEqual(std.height);
      }
    }
  });

  it('短边不低于 H3 原生短边(高清单调不低于 768)', () => {
    for (const ratio of ALL_RATIOS) {
      const hd = resolveHdSize(req({ ratio, resolution: '720p' }), NATIVE_SHORT_EDGE);
      expect(Math.min(hd.width, hd.height)).toBeGreaterThanOrEqual(NATIVE_SHORT_EDGE);
    }
  });

  it('全部画幅 32 对齐、长边 ≤1920、比例偏差 ≤4%', () => {
    for (const ratio of ALL_RATIOS) {
      for (const [res, short] of [['720p', 768], ['1080p', 1088]] as [string, number][]) {
        const hd = resolveHdSize(req({ ratio, resolution: res }), short);
        expect(hd.width % 32).toBe(0);
        expect(hd.height % 32).toBe(0);
        expect(Math.max(hd.width, hd.height)).toBeLessThanOrEqual(MAX_SIDE);
        expect(ratioDeviation(hd.width, hd.height, ratio)).toBeLessThanOrEqual(4);
      }
    }
  });

  it('显式宽高优先(与 resolveSize 同口径)', () => {
    expect(
      resolveHdSize(req({ width: 1024, height: 1024, ratio: '21:9', resolution: '720p' })),
    ).toEqual({ width: 1024, height: 1024 });
  });

  it('标准版画布不受高清版逻辑影响(零回归:阶梯一行不改)', () => {
    // 21:9@720p 标准版必须仍是 1280x544(短边 544),不能被高清版的原生画布污染
    expect(resolveSize(req({ ratio: '21:9', resolution: '720p' }))).toEqual({
      width: 1280,
      height: 544,
    });
    expect(resolveSize(req({ ratio: '16:9', resolution: '720p' }))).toEqual({
      width: 1248,
      height: 704,
    });
  });
});

describe('readVariantCanvasShortEdge 变体高清版画布声明', () => {
  const hdVariant = {
    canvas: { short_edge_by_resolution: { '720p': 768, '1080p': 1088 } },
  };

  it('按分辨率档位取目标短边', () => {
    expect(readVariantCanvasShortEdge(hdVariant, '720p')).toBe(768);
    expect(readVariantCanvasShortEdge(hdVariant, '1080p')).toBe(1088);
  });

  it('未传分辨率 → 取声明的第一个档位(高清版永不退回标准阶梯)', () => {
    expect(readVariantCanvasShortEdge(hdVariant, '')).toBe(768);
  });

  it('未声明 canvas 的变体返回 null(非目标路径零改动)', () => {
    expect(readVariantCanvasShortEdge({}, '720p')).toBeNull();
    expect(readVariantCanvasShortEdge(undefined, '720p')).toBeNull();
    expect(readVariantCanvasShortEdge({ canvas: {} }, '720p')).toBeNull();
    expect(
      readVariantCanvasShortEdge({ canvas: { short_edge_by_resolution: {} } }, '720p'),
    ).toBeNull();
  });

  it('声明值非法(≤0 / 非数字)时返回 null,不留脏画布', () => {
    expect(
      readVariantCanvasShortEdge({ canvas: { short_edge_by_resolution: { '720p': 0 } } }, '720p'),
    ).toBeNull();
    expect(
      readVariantCanvasShortEdge(
        { canvas: { short_edge_by_resolution: { '720p': 'abc' } } },
        '720p',
      ),
    ).toBeNull();
  });
});
