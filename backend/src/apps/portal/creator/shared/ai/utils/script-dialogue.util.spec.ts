/**
 * script-dialogue.util.spec.ts — 对白归属（剧本口径）单测
 *
 * 背景（2026-11-12 真实事故）：
 *   「@李艾艾偏过脸看了一眼@李莉莉，眉梢舒展开来，说{我能走，你别把我当病人。}」
 *   —— 说话人是李艾艾，但「李莉莉」离 `{对白}` 更近 ⇒ 下游按"最近的名字"判定 ⇒ **台词被判给李莉莉** ⇒ 出片串台词。
 *   实测 105 句对白里 59 句（56%）存在这种歧义。
 * ⇒ 解法：**剧本是权威**，按剧本口径把说话人补写到说话动词之前。
 */
import {
  fixDialogueSpeakers,
  normalizeDialogueText,
  parseScriptDialogueSpeakers,
} from './script-dialogue.util';

const SCRIPT = `场景：医院走廊

林晚：「医生说了，回家还得躺满一个月。」

罗大鹏：「我再不走，她们就敢堵在这条道上。」

程晨：「让开！」
`;

describe('parseScriptDialogueSpeakers（剧本 → 台词 → 说话人）', () => {
  it('解析各种引号形态的对白行', () => {
    const map = parseScriptDialogueSpeakers(SCRIPT);
    // key 是**归一化后**的台词（尾部标点被去掉）
    expect(map.get('医生说了，回家还得躺满一个月')).toBe('林晚');
    expect(map.get('我再不走，她们就敢堵在这条道上')).toBe('罗大鹏');
    expect(map.get('让开')).toBe('程晨');
  });

  it('非对白行不进映射', () => {
    const map = parseScriptDialogueSpeakers(SCRIPT);
    expect(map.size).toBe(3);
  });

  it('剧本为空 ⇒ 空映射', () => {
    expect(parseScriptDialogueSpeakers('').size).toBe(0);
  });
});

describe('normalizeDialogueText（台词归一化）', () => {
  it('去掉空白与尾部标点差异', () => {
    expect(normalizeDialogueText(' 让开！ ')).toBe('让开');
    expect(normalizeDialogueText('我能走。')).toBe('我能走');
  });
});

describe('fixDialogueSpeakers（按剧本口径修正说话人）', () => {
  const speakers = parseScriptDialogueSpeakers(SCRIPT);

  it('把说话人补到说话动词之前（事故场景）', () => {
    const prompt =
      '@李艾艾偏过脸看了一眼@李莉莉，眉梢舒展开来，说{让开！}';
    const r = fixDialogueSpeakers(prompt, speakers);
    expect(r.fixed).toBe(1);
    expect(r.text).toContain('@角色:程晨@说{让开！}');
    // 修正后「离对白最近的角色名」就是说话人
    const near = r.text.slice(0, r.text.indexOf('{让开！}'));
    expect(near.lastIndexOf('程晨')).toBeGreaterThan(near.lastIndexOf('李莉莉'));
  });

  it('本来就对 ⇒ 不动', () => {
    const prompt = '@角色:程晨@咬牙喊{让开！}';
    const r = fixDialogueSpeakers(prompt, speakers);
    expect(r.fixed).toBe(0);
    expect(r.ok).toBe(1);
    expect(r.text).toBe(prompt);
  });

  it('剧本里没有的台词 ⇒ 不动，计入 missing', () => {
    const prompt = '@角色:某人@说{这是剧本里没有的台词}';
    const r = fixDialogueSpeakers(prompt, speakers);
    expect(r.fixed).toBe(0);
    expect(r.missing).toBe(1);
    expect(r.text).toBe(prompt);
  });

  it('没有说话人映射 ⇒ 原样返回', () => {
    const prompt = '@角色:程晨@咬牙喊{让开！}';
    const r = fixDialogueSpeakers(prompt, undefined);
    expect(r.text).toBe(prompt);
    expect(r.checked).toBe(0);
  });

  it('多句对白互不影响（从后往前处理）', () => {
    const prompt =
      '@角色:林晚@说{医生说了，回家还得躺满一个月。}@角色:程晨@咬牙喊{让开！}';
    const r = fixDialogueSpeakers(prompt, speakers);
    expect(r.checked).toBe(2);
    expect(r.text).toContain('{医生说了，回家还得躺满一个月。}');
    expect(r.text).toContain('{让开！}');
  });

  it('画外声音形态：按剧本口径补正（说话人以剧本为准）', () => {
    const prompt = '手机里传来带着电流杂音的女声{让开！}';
    const r = fixDialogueSpeakers(prompt, speakers);
    // 剧本里「让开！」是程晨说的，但正文写成画外女声 —— 仍以剧本为准补正
    expect(r.fixed).toBe(1);
    expect(r.text).toContain('@角色:程晨@');
    expect(r.text.indexOf('@角色:程晨@')).toBeGreaterThan(r.text.indexOf('女声'));
  });
});
