/**
 * characters.service.spec.ts — 角色画风链（2026-11-21 复审 M2/M3）
 *
 * 覆盖两条「判据写反/漏接」型缺陷：
 * - M3：`STYLE_TAIL_RE` 的贪婪尾部把「质感」之后的**外观事实**（痣/皱纹/疤痕）一起删掉
 *   ⇒ 角色外观被静默改写。修法：剥之前先判尾巴是否**纯风格描述**。
 * - M2：`styleHint`（step1 画风锚）没进**渲染方式判定** ⇒ 动漫项目「重新生成」回落写实模板
 *   （与首次生成两种画风）。
 */
import { CharactersService } from './characters.service';

/** 造一个只暴露纯函数方法的服务实例（不触发 Nest 注入） */
function makeService(): any {
  const svc = Object.create(CharactersService.prototype) as any;
  return svc;
}

describe('CharactersService · 风格尾缀剥离（M3）', () => {
  const svc = makeService();

  it('纯风格描述的尾巴照旧剥掉', () => {
    const prompt =
      '年轻女性，长发，红色连衣裙；整体呈韩漫条漫动漫画质感，线条精致，全彩高饱和，柔和暖调。';
    const out = svc.stripStyleTail(prompt);
    expect(out).not.toContain('质感');
    expect(out).not.toContain('线条精致');
    // 事实部分保留
    expect(out).toContain('年轻女性');
    expect(out).toContain('连衣裙');
  });

  it('「质感」之后是外观事实时**不剥**（宁可留旧风格尾缀，也不丢事实）', () => {
    const prompt =
      '年轻女性，长发；面部无明显疤痕、痣或胎记，整体呈写实质感，皮肤纹理清晰，右眼下方有一颗小痣。';
    const out = svc.stripStyleTail(prompt);
    // 关键：事实（疤痕/痣/胎记）必须原样保留
    expect(out).toContain('疤痕');
    expect(out).toContain('痣');
    expect(out).toContain('胎记');
    expect(out).toContain('右眼下方有一颗小痣');
  });

  it('尾巴里只要有一小句是事实就整段不剥', () => {
    const prompt = '男性，深灰西装；整体呈赛璐璐质感，线条硬朗，他左手插在口袋里。';
    const out = svc.stripStyleTail(prompt);
    expect(out).toContain('左手插在口袋里');
  });

  it('没有风格尾缀时原样返回', () => {
    const p = '年轻女性，长发，红色连衣裙，站在窗边。';
    expect(svc.stripStyleTail(p)).toBe(p);
  });
});
