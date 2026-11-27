/**
 * 图片分辨率档位（业务语义）契约（2026-11-23）
 *
 * 背景：业务层（头像 / 形象照 / 场景图）只表达「我要 4K」，
 * 各厂商最终出多少像素是**厂商知识**，由厂商 model.json 的能力声明决定
 * （supports.max_resolution / supports.resolutions）。
 * 声明不支持 4K 的厂商在**自己的适配器里**降级，公共层不感知厂商差异。
 *
 * 本 spec 锁三类易复发的不变量：
 * ① 档位归一化容错（'4K' / '2160p' / '3840p' 都认；非法值返回 undefined
 *    而不是瞎猜一个档——瞎猜会把「没传档位」误当成 4K，把非目标路径一起升档）；
 * ② 比例派生尺寸：长边固定、短边按比例；比例非法按正方形兜底；
 * ③ 厂商能力声明解析：'WxH' / 'W*H' / 'W×H' 都能解，解不出返回 undefined
 *    （调用方据此按「未声明上限」处理，而不是把 undefined 当 0 传进厂商）。
 */
import {
  deriveImageDimensions,
  imageResolutionLongSide,
  normalizeImageResolutionTier,
  parseMaxResolution,
  IMAGE_RESOLUTION_LONG_SIDE,
} from './image-resolution';

describe('图片分辨率档位归一化', () => {
  it('4k 档的各种写法都归一到 4k', () => {
    expect(normalizeImageResolutionTier('4k')).toBe('4k');
    expect(normalizeImageResolutionTier('4K')).toBe('4k');
    expect(normalizeImageResolutionTier(' 4K ')).toBe('4k');
    expect(normalizeImageResolutionTier('2160p')).toBe('4k');
    expect(normalizeImageResolutionTier('3840p')).toBe('4k');
  });

  it('2k / 1k 档归一', () => {
    expect(normalizeImageResolutionTier('2k')).toBe('2k');
    expect(normalizeImageResolutionTier('2K')).toBe('2k');
    expect(normalizeImageResolutionTier('1k')).toBe('1k');
  });

  it('未传 / 非法值返回 undefined（不得瞎猜档位）', () => {
    expect(normalizeImageResolutionTier(undefined)).toBeUndefined();
    expect(normalizeImageResolutionTier(null)).toBeUndefined();
    expect(normalizeImageResolutionTier('')).toBeUndefined();
    expect(normalizeImageResolutionTier('1080p')).toBeUndefined();
    expect(normalizeImageResolutionTier('4kk')).toBeUndefined();
    expect(normalizeImageResolutionTier(4 as any)).toBeUndefined();
  });

  it('档位 → 长边像素：4k = 4096', () => {
    expect(IMAGE_RESOLUTION_LONG_SIDE['4k']).toBe(4096);
    expect(imageResolutionLongSide('4k')).toBe(4096);
    expect(imageResolutionLongSide('2k')).toBe(2048);
    expect(imageResolutionLongSide('1k')).toBe(1024);
    expect(imageResolutionLongSide(undefined)).toBeUndefined();
    expect(imageResolutionLongSide('1080p')).toBeUndefined();
  });
});

describe('比例派生尺寸', () => {
  it('横屏：长边固定、短边按比例', () => {
    expect(deriveImageDimensions('16:9', 4096)).toEqual({
      width: 4096,
      height: 2304,
    });
  });

  it('竖屏：长边固定、短边按比例', () => {
    expect(deriveImageDimensions('3:4', 4096)).toEqual({
      width: 3072,
      height: 4096,
    });
  });

  it('正方形：长边=短边', () => {
    expect(deriveImageDimensions('1:1', 4096)).toEqual({
      width: 4096,
      height: 4096,
    });
  });

  it('比例非法 → 按正方形兜底（不返回 NaN）', () => {
    expect(deriveImageDimensions(undefined, 4096)).toEqual({
      width: 4096,
      height: 4096,
    });
    expect(deriveImageDimensions('abc', 4096)).toEqual({
      width: 4096,
      height: 4096,
    });
    expect(deriveImageDimensions('0:0', 4096)).toEqual({
      width: 4096,
      height: 4096,
    });
  });
});

describe('厂商能力声明解析（supports.max_resolution）', () => {
  it('解析 WxH / W*H / W×H', () => {
    expect(parseMaxResolution('4096x4096')).toEqual({
      width: 4096,
      height: 4096,
    });
    expect(parseMaxResolution('4096*2304')).toEqual({
      width: 4096,
      height: 2304,
    });
    expect(parseMaxResolution('4096×2304')).toEqual({
      width: 4096,
      height: 2304,
    });
  });

  it('未声明 / 非法 → undefined（调用方按未声明处理）', () => {
    expect(parseMaxResolution(undefined)).toBeUndefined();
    expect(parseMaxResolution('')).toBeUndefined();
    expect(parseMaxResolution('abc')).toBeUndefined();
    expect(parseMaxResolution('0x0')).toBeUndefined();
    expect(parseMaxResolution(4096 as any)).toBeUndefined();
  });
});
