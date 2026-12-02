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

  it('单段且为「不适用」「未知」（非人类角色的年龄占位）→ 判为年龄，不当成形象照名（2026-12-01）', () => {
    for (const ph of ['不适用', '未知', '年龄未知']) {
      expect(parseCharacterTokenBody(`狐妖(${ph})`)).toEqual({ name: '狐妖', age: ph, portraitName: '' });
    }
    // 两段形态照常：首段年龄、末段形象照名
    expect(parseCharacterTokenBody('狐妖(不适用,雪夜斗篷照)')).toEqual({
      name: '狐妖',
      age: '不适用',
      portraitName: '雪夜斗篷照',
    });
    // 不以「岁」结尾、也不是占位词的单段，仍是形象照名（既有行为不变）
    expect(parseCharacterTokenBody('程晨(常规照)')).toEqual({ name: '程晨', age: '', portraitName: '常规照' });
  });

  it('没有年龄的令牌（名后不带括号 / 只带形象照名）→ 年龄为空，还原后不出现括号段或占位词', () => {
    // 新模板口径：清单没有年龄时省略年龄这一项
    const refs = [
      { id: 'c1', name: '周师傅' },
      { id: 'c2', name: '赵一鸣' },
    ];
    const onlyName = convertCharacterTokens('@角色:周师傅@站在三轮车旁', refs);
    expect(onlyName.text).toBe('【角色:@<role character-id="c1">周师傅</role>】站在三轮车旁');
    expect(onlyName.unresolved).toEqual([]);
    const onlyPortrait = convertCharacterTokens('@角色:赵一鸣(多视图)@站在门口', refs);
    expect(onlyPortrait.text).toBe(
      '【角色:@<role character-id="c2">赵一鸣</role>】（【形象照:多视图】）站在门口',
    );
    // 模型仍然抄了占位词时：清单外角色降级为纯文本（既有行为逐字不变；占位词在「视频提交正文」这一层由前端 stripSubjectDetails 剥掉）
    const outside = convertCharacterTokens('@角色:打手(年龄未知)@靠在门边', refs);
    expect(outside.text).toBe('打手（年龄未知）靠在门边');
    expect(outside.unresolved).toEqual(['@角色:打手(年龄未知)@']);
  });

  it('只闻其声的说话者写不带形象照的令牌 ⇒ 管线干净；只写名字 ⇒ 系统补令牌、名字重复（2026-12-01 模板口径的管线前提）', () => {
    // 串联真实链路：机位段合成 → 对白归属修正 → 令牌还原
    const { composePromptFromBeats } = require('./beat-prompt.util') as typeof import('./beat-prompt.util');
    const { fixDialogueSpeakers, parseScriptDialogueSpeakers } = require('./script-dialogue.util') as typeof import('./script-dialogue.util');
    const refs = [{ id: 'c-mu', name: '穆生' }, { id: 'c-qian', name: '钱九' }];
    const speakers = parseScriptDialogueSpeakers('钱九：「穆秀才，开门！」\n路人：「谁在家？」');
    const run = (text: string) => {
      const composed = composePromptFromBeats([{ camera: '近景固定', text }], 0, '', { foreground: '', background: '斑驳的土墙' });
      const fixed = fixDialogueSpeakers(composed, speakers);
      const conv = convertCharacterTokens(fixed.text, refs);
      // 清单内角色的裸名会被自动关联成角色标签（replaceCharacterAndSceneMarkers 的既有行为：
      // 先保护【…】方括号标记、再替换裸名——这里只模拟这一步，口径相同）
      const bare = (seg: string) =>
        refs.reduce(
          (acc, c) =>
            acc.replace(
              new RegExp(`(?<!>)${c.name}(?![^<]*<\\/role>)`, 'g'),
              `@<role character-id="${c.id}">${c.name}</role>`,
            ),
          seg,
        );
      const out = conv.text
        .split(/(【[^】]*】)/)
        .map((seg) => (seg.startsWith('【') ? seg : bare(seg)))
        .join('');
      return { out, fixed: fixed.fixed, unresolved: conv.unresolved };
    };
    const listener = '【场景:破屋】内，@角色:穆生(22岁,穆生-寒夜破衫照)@蹲在桌边；';
    // 画内说话者：带形象照的完整令牌（既有口径不变）
    const onScreen = run(`${listener}@角色:钱九(52岁,钱九-催债冬装照)@站在门口说{穆秀才，开门！}（音量大）`);
    expect(onScreen.fixed).toBe(0);
    expect(onScreen.out).toContain('【角色:@<role character-id="c-qian">钱九</role>】（52岁，【形象照:钱九-催债冬装照】）站在门口说{穆秀才，开门！}');
    // 只闻其声：不带形象照的令牌 ⇒ 不补、不重复、正文里没有形象照
    const offScreenToken = run(`${listener}门外隔着门板传来@角色:钱九@的喊声{穆秀才，开门！}（音量大）`);
    expect(offScreenToken.fixed).toBe(0);
    expect(offScreenToken.out).toContain('门外隔着门板传来【角色:@<role character-id="c-qian">钱九</role>】的喊声{穆秀才，开门！}');
    // 只闻其声的钱九那一处没有形象照（画内的穆生照常带形象照）
    expect(offScreenToken.out).not.toContain('钱九-催债冬装照');
    expect(offScreenToken.out).toContain('【形象照:穆生-寒夜破衫照】');
    // 只闻其声但只写名字 ⇒ 系统替它补令牌，正文里「钱九」出现两次（所以模板要求写不带形象照的令牌）
    const offScreenBare = run(`${listener}门外隔着门板传来钱九的喊声{穆秀才，开门！}（音量大）`);
    expect(offScreenBare.fixed).toBe(1);
    expect(offScreenBare.out.match(/钱九/g)?.length).toBe(2);
    // 清单外的说话者：不带年龄与形象照的令牌 ⇒ 还原成纯文本，干净
    const outsideToken = run(`${listener}巷子里传来@角色:路人@的喊声{谁在家？}（声音远）`);
    expect(outsideToken.fixed).toBe(0);
    expect(outsideToken.out).toContain('巷子里传来路人的喊声{谁在家？}');
    expect(outsideToken.unresolved).toEqual(['@角色:路人@']);
    // 清单外的说话者只写名字 ⇒ 补的令牌被还原成纯文本，名字重复成「路人的路人」
    const outsideBare = run(`${listener}巷子里传来路人的喊声{谁在家？}（声音远）`);
    expect(outsideBare.fixed).toBe(1);
    expect(outsideBare.out).toContain('路人的路人');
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
