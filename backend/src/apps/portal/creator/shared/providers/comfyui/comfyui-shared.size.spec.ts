/**
 * 画幅/分辨率尺寸推导回归测试(2026-11-06)
 *
 * 覆盖三处修复:
 * 1) 21:9 画幅此前不在 ASPECT_SIZE 表里 → resolveSize 兜底走 16:9 基准,
 *    前端选 21:9 的项目实际渲染成 16:9(日志实证 ratio=21:9 → 尺寸=1248x704);
 * 2) 1080p 档位此前不开放(前端下拉只有 480p/720p);
 * 3) 21:9 走 ASPECT_SIZE × scale(level/540) 路径,需保证 32 对齐与比例偏差可控。
 */
import { resolveSize } from './comfyui-shared';
import type { UnifiedModelRequest } from '@/shared/ai/domain/types/unified-request.type';

const req = (params: Record<string, unknown>): UnifiedModelRequest =>
  ({ parameters: params } as unknown as UnifiedModelRequest);

/** 比例偏差(%) */
const ratioDeviation = (w: number, h: number, ratio: string): number => {
  const [rw, rh] = ratio.split(':').map(Number);
  return (Math.abs(w / h - rw / rh) / (rw / rh)) * 100;
};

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
