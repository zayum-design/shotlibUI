/**
 * episode-subject.util.spec.ts — 片段主体清单提取 单测（2026-11-11）
 *
 * 主体清单是「前置提示词」的权威来源：前端不再从分镜文本反向解析主体，
 * 而是消费片段分解（IR）产出时确定的主体清单。
 *
 * 覆盖：
 * - 角色令牌 `@角色:名(年龄,形象照名)@` → 角色 + 年龄 + 形象照名
 * - 老格式 `【角色:名】` / 混合形态 `【角色:@<role …>名</role>】` → 角色
 * - `【场景:名】` / `【道具:名】` → 场景 / 道具
 * - 去重 + 首次出现顺序；同一角色的多次出现只保留首次的形象照名
 * - 清单外临时角色 → id 为空串（不静默丢弃）
 */
import { collectEpisodeSubjects } from './episode-subject.util';

const characterMap = new Map<string, { id: string; name: string }>([
  ['李艾艾', { id: 'c1', name: '李艾艾' }],
  ['张茜茜', { id: 'c2', name: '张茜茜' }],
]);
const sceneMap = new Map<string, { id: string; name: string }>([
  ['滨江酒店宴会厅', { id: 's1', name: '滨江酒店宴会厅' }],
]);
const propMap = new Map<string, { id: string; name: string }>([
  ['黄铜怀表', { id: 'p1', name: '黄铜怀表' }],
]);
/** 清单里**没有**年龄阶段后缀的角色（IR 擅自加后缀时的兜底目标） */
const characterMapExtra = new Map<string, { id: string; name: string }>([
  ...characterMap,
  ['村妇甲', { id: 'c-village-a', name: '村妇甲' }],
]);

function collect(texts: string[], chars = characterMap) {
  return collectEpisodeSubjects({
    texts,
    characterMap: chars,
    sceneMap,
    propMap,
  });
}

describe('collectEpisodeSubjects', () => {
  it('角色令牌 → 角色 + 年龄 + 形象照名', () => {
    const out = collect(['@角色:李艾艾(28岁,夜间睡衣照)@端着杯子走近。']);
    expect(out).toEqual([
      { kind: 'char', id: 'c1', name: '李艾艾', age: '28岁', portraitName: '夜间睡衣照' },
    ]);
  });

  it('角色令牌：没有形象照名时只带年龄', () => {
    const out = collect(['@角色:张茜茜(30岁)@冷笑着开口。']);
    expect(out).toEqual([
      { kind: 'char', id: 'c2', name: '张茜茜', age: '30岁', portraitName: undefined },
    ]);
  });

  it('场景与道具标记 → 场景 / 道具', () => {
    const out = collect(['【场景:滨江酒店宴会厅】里，【道具:黄铜怀表】掉在地上。']);
    expect(out).toEqual([
      { kind: 'scene', id: 's1', name: '滨江酒店宴会厅' },
      { kind: 'prop', id: 'p1', name: '黄铜怀表' },
    ]);
  });

  it('混合形态【角色:@<role …>名</role>】→ 取标签内的纯名字', () => {
    const out = collect(['【角色:@<role character-id="c1">李艾艾</role>】走过来。']);
    expect(out).toEqual([{ kind: 'char', id: 'c1', name: '李艾艾' }]);
  });

  it('同一主体多次出现只保留一条，且以首次出现的形象照名为准', () => {
    const out = collect([
      '@角色:李艾艾(28岁,夜间睡衣照)@走近。',
      '@角色:李艾艾(28岁,白大褂照)@又停下。',
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].portraitName).toBe('夜间睡衣照');
  });

  it('清单外的临时角色 → id 为空串，不静默丢弃', () => {
    const out = collect(['@角色:路人甲(年龄未知)@从画面走过。']);
    expect(out).toEqual([
      { kind: 'char', id: '', name: '路人甲', age: '年龄未知', portraitName: undefined },
    ]);
  });

  it('角色名被擅自加了年龄阶段后缀 → 按基名兜底解析出 id（2026-11-11 回归）', () => {
    // 实测:清单里是「村妇甲」,IR 写成「村妇甲-青年」→ 精确匹配失败 → id 为空
    //       → 前端绑定不到头像/形象照 → 参考图不提交
    const out = collect(
      ['@角色:村妇甲-青年(30岁,村妇甲-赶集便装照)@迎面走来。'],
      characterMapExtra,
    );
    expect(out).toEqual([
      { kind: 'char', id: 'c-village-a', name: '村妇甲-青年', age: '30岁', portraitName: '村妇甲-赶集便装照' },
    ]);
  });

  it('按首次出现顺序跨文本排列主体', () => {
    const out = collect([
      '【场景:滨江酒店宴会厅】',
      '@角色:李艾艾(28岁,夜间睡衣照)@',
      '【道具:黄铜怀表】',
    ]);
    expect(out.map((s) => `${s.kind}:${s.name}`)).toEqual([
      'scene:滨江酒店宴会厅',
      'char:李艾艾',
      'prop:黄铜怀表',
    ]);
  });

  /**
   * 全角冒号回归（2026-11-13）
   *
   * LLM 写标记时用中文标点：`【道具：黄铜怀表】` / `【场景：滨江酒店宴会厅】`。
   * 解析链历史上只认半角 ⇒ 全角标记**整个收不到** ⇒ 道具/场景主体从清单里消失
   * （线上验收项目实测：`【道具：` 全角 2 处 / 半角 0 处，道具全丢）。
   */
  it('全角冒号标记（【道具：】【场景：】）同样能收进主体清单', () => {
    const out = collect(['【场景：滨江酒店宴会厅】里，【道具：黄铜怀表】掉在地上。']);
    expect(out).toEqual([
      { kind: 'scene', id: 's1', name: '滨江酒店宴会厅' },
      { kind: 'prop', id: 'p1', name: '黄铜怀表' },
    ]);
  });

  it('全角冒号与半角冒号混用时，两种写法都能收进来', () => {
    const out = collect(['【场景:滨江酒店宴会厅】里，【道具：黄铜怀表】掉在地上。']);
    expect(out.map((s) => `${s.kind}:${s.name}`)).toEqual([
      'scene:滨江酒店宴会厅',
      'prop:黄铜怀表',
    ]);
  });
});
