/**
 * character-token.util.spec.ts — 角色令牌解析 + 对白区域保护 单测
 *
 * 覆盖 2026-11-06 角色令牌契约升级的关键行为：
 * - 令牌解析：全/半角括号逗号冒号、缺年龄、缺形象照、形象照名混标签
 * - 令牌 → 老格式还原（单一解析链的入口）
 * - 角色不在清单 → 降级纯文本 + 记入 unresolved
 * - 对白区域保护：{…} 整段占位、还原后逐字一致
 *
 * ⚠ 前端同名实现（app/creator/src/shared/utils/characterTokenUtils.ts）语法必须一致，
 *   两边用例同源。
 */
import {
  convertCharacterTokens,
  normalizeSubjectMarkerColons,
  parseCharacterTokenBody,
  protectDialogueSegments,
  restoreDialogueSegments,
  stripMarkersInDialogue,
} from './character-token.util';

const CHARACTERS = [
  { id: 'c1', name: '程晨' },
  { id: 'c2', name: '林晚' },
];

describe('parseCharacterTokenBody', () => {
  it('解析标准形态：名(年龄,形象照名)', () => {
    expect(parseCharacterTokenBody('程晨(29岁,程晨-常规照)')).toEqual({
      name: '程晨',
      age: '29岁',
      portraitName: '程晨-常规照',
    });
  });

  it('全角括号与全角逗号同样可解析', () => {
    expect(parseCharacterTokenBody('程晨（29岁，程晨-常规照）')).toEqual({
      name: '程晨',
      age: '29岁',
      portraitName: '程晨-常规照',
    });
  });

  it('只有年龄时，形象照为空', () => {
    expect(parseCharacterTokenBody('程晨(29岁)')).toEqual({
      name: '程晨',
      age: '29岁',
      portraitName: '',
    });
  });

  it('单段且不以「岁」结尾 → 判为形象照名（年龄留空）', () => {
    expect(parseCharacterTokenBody('程晨(程晨-常规照)')).toEqual({
      name: '程晨',
      age: '',
      portraitName: '程晨-常规照',
    });
  });

  it('单段且为「年龄未知」→ 判为年龄', () => {
    expect(parseCharacterTokenBody('群演(年龄未知)')).toEqual({
      name: '群演',
      age: '年龄未知',
      portraitName: '',
    });
  });

  it('形象照名里混入【形象照:】或 <portrait> 标签时剥壳取纯名', () => {
    expect(parseCharacterTokenBody('程晨(29岁,【形象照:程晨-常规照】)')).toEqual({
      name: '程晨',
      age: '29岁',
      portraitName: '程晨-常规照',
    });
    expect(
      parseCharacterTokenBody(
        '程晨(29岁,@<portrait character-id="c1" portrait-index="0">程晨-常规照</portrait>)',
      ),
    ).toEqual({
      name: '程晨',
      age: '29岁',
      portraitName: '程晨-常规照',
    });
  });

  it('没有括号段时整体是角色名', () => {
    expect(parseCharacterTokenBody('程晨')).toEqual({
      name: '程晨',
      age: '',
      portraitName: '',
    });
  });

  it('空内容返回 null', () => {
    expect(parseCharacterTokenBody('')).toBeNull();
    expect(parseCharacterTokenBody('   ')).toBeNull();
  });
});

describe('convertCharacterTokens', () => {
  it('还原成老格式（带 character-id 的角色标签 + 形象照标记）', () => {
    const { text, unresolved } = convertCharacterTokens(
      '镜头1：@角色:程晨(29岁,程晨-常规照)@背抵门板',
      CHARACTERS,
    );
    expect(text).toBe(
      '镜头1：【角色:@<role character-id="c1">程晨</role>】（29岁，【形象照:程晨-常规照】）背抵门板',
    );
    expect(unresolved).toEqual([]);
  });

  it('无形象照时不写【形象照:】段', () => {
    const { text } = convertCharacterTokens('@角色:程晨(29岁)@', CHARACTERS);
    expect(text).toBe('【角色:@<role character-id="c1">程晨</role>】（29岁）');
  });

  it('角色不在清单 → 降级为纯文本并记入 unresolved', () => {
    const { text, unresolved } = convertCharacterTokens(
      '@角色:群众演员(30岁)@',
      CHARACTERS,
    );
    expect(text).toBe('群众演员（30岁）');
    expect(unresolved).toHaveLength(1);
  });

  it('无令牌时是 no-op', () => {
    const src = '【角色:程晨】（29岁，【形象照:程晨-常规照】）';
    const { text, unresolved } = convertCharacterTokens(src, CHARACTERS);
    expect(text).toBe(src);
    expect(unresolved).toEqual([]);
  });

  it('漏写收尾 @ 的残缺令牌降级为纯文本，不留可见乱码', () => {
    const { text, unresolved } = convertCharacterTokens(
      '镜头1：@角色:程晨(29岁,程晨-常规照) 背抵门板',
      CHARACTERS,
    );
    expect(text).not.toContain('@角色');
    expect(text).toContain('程晨');
    expect(unresolved.length).toBeGreaterThan(0);
  });
});

describe('对白区域保护', () => {
  it('整段占位 + 还原后逐字一致', () => {
    const src = '程晨攥紧拳头说{你到底想怎样}，林晚没接话';
    const { text, segments } = protectDialogueSegments(src);
    expect(text).not.toContain('你到底想怎样');
    expect(segments).toEqual(['{你到底想怎样}']);
    expect(restoreDialogueSegments(text, segments)).toBe(src);
  });

  it('多段对白各自独立占位', () => {
    const src = '{甲}{乙}';
    const { text, segments } = protectDialogueSegments(src);
    expect(segments).toEqual(['{甲}', '{乙}']);
    expect(restoreDialogueSegments(text, segments)).toBe(src);
  });

  it('跨行的花括号不当对白（避免误伤 JSON 片段）', () => {
    const src = '{\n"a": 1\n}';
    const { text, segments } = protectDialogueSegments(src);
    expect(segments).toEqual([]);
    expect(text).toBe(src);
  });
});

describe('stripMarkersInDialogue（存量脏对白自愈）', () => {
  it('把对白里被注入的标签剥回纯文本', () => {
    const dirty =
      '{@<role character-id="c1">程晨</role>你到底想怎样}';
    expect(stripMarkersInDialogue(dirty)).toBe('{程晨你到底想怎样}');
  });

  it('对白外的标记不动', () => {
    const src =
      '@<role character-id="c1">程晨</role>说{你到底想怎样}';
    expect(stripMarkersInDialogue(src)).toBe(
      '@<role character-id="c1">程晨</role>说{你到底想怎样}',
    );
  });

  it('角色名被擅自加了年龄阶段后缀 → 按基名兜底解析出 character-id（2026-11-11 回归）', () => {
    // 实测:清单里是「村妇甲」,IR 写成「村妇甲-青年」→ 精确匹配失败 → 令牌降级为纯文本
    //       → 分镜里没有角色标记 → 前端绑定不到头像/形象照 → 参考图不提交
    const chars = [...CHARACTERS, { id: 'c-village-a', name: '村妇甲' }];
    const r = convertCharacterTokens('@角色:村妇甲-青年(30岁,村妇甲-赶集便装照)@', chars);
    expect(r.unresolved).toEqual([]);
    expect(r.text).toContain('character-id="c-village-a"');
    expect(r.text).toContain('村妇甲');
  });

});

/**
 * 主体标记冒号归一（2026-11-13）
 *
 * LLM 写 `【角色：名】`/`【道具：名】` 时用中文全角冒号，而解析链只认半角
 * ⇒ 主体收不到、标记渲染不出来（道具主体丢失 + 分镜提示词只显示文字）。
 */
describe('normalizeSubjectMarkerColons', () => {
  it('四种主体标记的全角冒号都归一成半角', () => {
    const src = '【角色：程晨】走近，【场景：客厅】里，【道具：黄铜怀表】、【形象照：程晨-常规照】。';
    expect(normalizeSubjectMarkerColons(src)).toBe(
      '【角色:程晨】走近，【场景:客厅】里，【道具:黄铜怀表】、【形象照:程晨-常规照】。',
    );
  });

  it('非主体标记不动（【分镜1 | 9s】/【图片2】）', () => {
    const src = '【分镜1 | 9s】程晨说【图片2】';
    expect(normalizeSubjectMarkerColons(src)).toBe(src);
  });

  it('半角冒号原样返回（幂等）', () => {
    const src = '【道具:黄铜怀表】';
    expect(normalizeSubjectMarkerColons(src)).toBe(src);
  });
});
