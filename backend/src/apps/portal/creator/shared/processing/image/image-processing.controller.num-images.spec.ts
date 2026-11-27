/**
 * 图片生成数量的**扣费口径**回归测试（2026-11-22）
 *
 * 背景：service 层把产出数量截断到 MAX_GENERATE_IMAGES（8），
 * 若控制器仍按调用方传入的 numImages 算总价，就会出现
 * 「按 numImages=100 扣 100 张的钱、实际只产出 8 张」的账单口径漂移。
 *
 * 本测试锁住：扣费数量与产出上限必须来自同一个常量。
 */
import { ImageProcessingController } from './image-processing.controller';
import { MAX_GENERATE_IMAGES } from './image-processing.constants';

const makeController = () =>
  Object.create(ImageProcessingController.prototype) as any;

describe('图片生成数量：扣费口径与产出一致', () => {
  it('正常值原样透传（1 / 4 不被改动）', () => {
    const ctrl = makeController();
    expect(ctrl.resolveNumImages({ data: { numImages: 1 } })).toBe(1);
    expect(ctrl.resolveNumImages({ data: { numImages: 4 } })).toBe(4);
  });

  it('缺省为 1', () => {
    const ctrl = makeController();
    expect(ctrl.resolveNumImages({ data: {} })).toBe(1);
  });

  it('非法值（0 / 负数 / NaN / 小数）归一到合法区间', () => {
    const ctrl = makeController();
    expect(ctrl.resolveNumImages({ data: { numImages: 0 } })).toBe(1);
    expect(ctrl.resolveNumImages({ data: { numImages: -3 } })).toBe(1);
    expect(ctrl.resolveNumImages({ data: { numImages: 'abc' } })).toBe(1);
    expect(ctrl.resolveNumImages({ data: { numImages: 2.7 } })).toBe(2);
  });

  it('超上限时与 service 的产出上限一致（不会多扣钱）', () => {
    const ctrl = makeController();
    expect(ctrl.resolveNumImages({ data: { numImages: 100 } })).toBe(
      MAX_GENERATE_IMAGES,
    );
    expect(MAX_GENERATE_IMAGES).toBe(8);
  });

  it('覆盖语义（overwriteAssetId）= 一图替一图 ⇒ 目标张数为 1（与服务层同口径）', () => {
    const ctrl = makeController();
    expect(
      ctrl.resolveNumImages({ data: { numImages: 4 }, overwriteAssetId: 'a1' }),
    ).toBe(1);
  });

  describe('同步路径按实际产出张数扣费', () => {
    it('部分成功（请求 4 张、只出 2 张）⇒ 只扣 2 张', () => {
      const ctrl = makeController();
      const billed = ctrl.resolveBilledCount(
        { metadata: { requestedCount: 4, actualCount: 2 } },
        4,
      );
      expect(billed).toBe(2);
    });

    it('实际张数不会超过目标张数（clamp 到请求张数以内）', () => {
      const ctrl = makeController();
      expect(
        ctrl.resolveBilledCount({ metadata: { actualCount: 9 } }, 4),
      ).toBe(4);
    });

    it('实际张数为 0/缺失时按 1 张计费（不出现 0 张的怪账单）', () => {
      const ctrl = makeController();
      expect(ctrl.resolveBilledCount({ metadata: { actualCount: 0 } }, 4)).toBe(1);
      expect(ctrl.resolveBilledCount({}, 4)).toBe(4);
    });
  });
});
