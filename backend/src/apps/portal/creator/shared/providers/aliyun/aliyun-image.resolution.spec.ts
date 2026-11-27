/**
 * 阿里云图片分辨率档位契约（2026-11-23）
 *
 * 阿里云的像素是**厂商知识**（前端只传 aspectRatio），长边上限由能力声明
 * supports.max_resolution 决定：
 *   - 支持 size_preset 且声明到 4K（wan2.7-image-pro）⇒ 4K 档按**比例派生 WxH**
 *     （长边 4096 + 短边上限保护；**不用厂商缩写**——缩写丢比例，3:4 可能出成 1:1，
 *     且仓内 API 参考对 size 只记载「格式为宽*高」，没有 1K/2K/4K 缩写的依据）
 *   - 只声明到 2K 的变体 ⇒ 业务层下发的 4K 像素被**封顶**到 2K（降级），
 *     绝不会把 4096*2304 这种超上限的 size 递给厂商（会被直接拒）
 */
import { resolveSize } from './aliyun-image.utils';

const modelJson = require('./model.json');
const VARIANTS: any[] = modelJson?.variants || [];

function supportsOf(id: string): Record<string, any> {
  const v = VARIANTS.find((x) => x.id === id);
  if (!v) throw new Error(`变体不存在: ${id}`);
  return v.supports || {};
}

describe('阿里云尺寸封顶', () => {
  it('能力声明齐全：pro 声明 4K、其余声明 2K', () => {
    expect(supportsOf('wan2.7-image-pro').max_resolution).toBe('4096x4096');
    expect(supportsOf('wan2.7-image-pro').resolutions).toContain('4k');
    expect(supportsOf('wan2.7-image').max_resolution).toBe('2048x2048');
    expect(supportsOf('wan2.7-image').resolutions).not.toContain('4k');
  });

  it('支持 4K ⇒ 按比例派生 WxH（不用厂商缩写，比例与像素都不丢）', () => {
    const s = resolveSize(
      { aspectRatio: '16:9', resolution: '4k', width: 4096, height: 2304 },
      supportsOf('wan2.7-image-pro'),
    );
    expect(s).toBe('4096*2304');
  });

  it('4K 档竖版：3:4 ⇒ 3072*4096（比例不丢）', () => {
    const s = resolveSize(
      { aspectRatio: '3:4', resolution: '4k', width: 3072, height: 4096 },
      supportsOf('wan2.7-image-pro'),
    );
    expect(s).toBe('3072*4096');
  });

  it('4K 档 1:1 ⇒ 像素量上限保护（3072*3072，不是 4096*4096 的 16.8MP）', () => {
    const s = resolveSize(
      { aspectRatio: '1:1', resolution: '4k', width: 4096, height: 4096 },
      supportsOf('wan2.7-image-pro'),
    );
    expect(s).toBe('3072*3072');
  });

  it('不支持 4K ⇒ 业务层的 4K 像素被封顶到 2K 长边（不把超上限尺寸递给厂商）', () => {
    const s = resolveSize(
      { aspectRatio: '16:9', resolution: '4k', width: 4096, height: 2304 },
      supportsOf('wan2.7-image'),
    );
    expect(s).toBe('2048*1152');
  });

  it('不支持 size_preset 的变体（千问）⇒ 按比例 + 声明上限出 WxH', () => {
    const s = resolveSize(
      { aspectRatio: '3:4', resolution: '4k', width: 3072, height: 4096 },
      supportsOf('qwen-image-2.0-pro'),
    );
    expect(s).toBe('1536*2048');
  });

  it('未传档位与宽高时沿用历史口径（按比例派生 2K 长边）', () => {
    const s = resolveSize(
      { aspectRatio: '16:9' },
      supportsOf('wan2.7-image-pro'),
    );
    expect(s).toBe('2048*1152');
  });
});
