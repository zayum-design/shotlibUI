/**
 * H3 参考图 9 槽分配回归测试(2026-11-06)
 *
 * 背景:基础参考图占满 9 槽时,衍生尾帧(片段承接的命门)被整张挤掉,
 * 「首帧严格参考 <Picture N>」引导语从未注入 → 衍生片段画面承接完全失效。
 * 日志实证:「衍生尾帧后置拼接: 1 张超 9 槽上限跳过(base=9)」→ frames=0。
 *
 * 该 bug 易复发(9 槽是 ComfyUI 节点硬上限,业务图越攒越多必然触顶),
 * 故把槽位分配抽成纯函数并在此锁定边界。
 */
import { allocateRefSlots } from './comfyui-video.adapter';

describe('H3 参考图 9 槽分配(衍生尾帧优先让位)', () => {
  it('基础图占满 9 槽时,衍生尾帧必须仍拿到槽位(核心修复)', () => {
    const r = allocateRefSlots(9, 1);
    expect(r.effectiveDeriv).toBe(1); // 尾帧不被挤掉
    expect(r.keptBase).toBe(8); // 基础图尾部让位 1 张
    expect(r.keptBase + r.effectiveDeriv).toBe(9); // 总数不超 9 槽
  });

  it('基础图不足时全部保留,尾帧照常追加', () => {
    const r = allocateRefSlots(5, 1);
    expect(r.keptBase).toBe(5);
    expect(r.effectiveDeriv).toBe(1);
    expect(r.keptBase + r.effectiveDeriv).toBe(6);
  });

  it('基础图恰好等于上限时,尾帧挤掉最后一张基础图', () => {
    const r = allocateRefSlots(9, 1);
    expect(r.keptBase).toBeLessThan(9);
  });

  it('多张衍生尾帧:按需让位,但总数恒不超 9 槽', () => {
    const r = allocateRefSlots(9, 3);
    expect(r.effectiveDeriv).toBe(3);
    expect(r.keptBase).toBe(6);
    expect(r.keptBase + r.effectiveDeriv).toBe(9);
  });

  it('衍生帧数超过槽位时,截断到 9(不产生负数基础图)', () => {
    const r = allocateRefSlots(9, 12);
    expect(r.effectiveDeriv).toBe(9);
    expect(r.keptBase).toBe(0);
  });

  it('无衍生帧时基础图原样保留(非目标路径零改动)', () => {
    const r = allocateRefSlots(9, 0);
    expect(r.keptBase).toBe(9);
    expect(r.effectiveDeriv).toBe(0);
  });

  it('任意组合下总数恒 ≤ 9(不变量)', () => {
    for (let b = 0; b <= 15; b++) {
      for (let d = 0; d <= 15; d++) {
        const r = allocateRefSlots(b, d);
        expect(r.keptBase + r.effectiveDeriv).toBeLessThanOrEqual(9);
        expect(r.keptBase).toBeGreaterThanOrEqual(0);
        expect(r.effectiveDeriv).toBeGreaterThanOrEqual(0);
      }
    }
  });
});
