/**
 * 片段复读检测与去重 单测（2026-11-16）
 *
 * 背景：模型在长输出里复读剧本后半段 ⇒ 一集 74 个 episode（正常 12-24 个）⇒
 * 整集 JSON 近 100 万字符 ⇒ 撞输出预算被截断 ⇒ 成片一半是重复画面。
 * dedupRepeatedEpisodes 用剧本节拍做锚点，把复读的那些挑出来丢掉。
 */
import {
  dedupRepeatedEpisodes,
  episodeDialogueTexts,
  parseScriptBeatTexts,
} from '../../utils/episode-dedup.util';

const SCRIPT = `# 剧本正文
【片段节拍1】赵木木把缴费单拍在桌上。
赵木木：「八万。妈手术的钱，今天必须给个说法。」
相思豆：「野姐，韩大炮今天真会来？」

【片段节拍2】野花香从巷口冲出来。
花蝴蝶：「韩大炮！你把老娘当猴耍是不是！」
韩大炮：「你、你怎么来啦！」`;

const ep = (title: string, dialogue: string) => ({
  title,
  description: '',
  shots: [{ dialogue, duration: 8 }],
});

describe('episode 复读去重', () => {
  it('剧本解析：每个节拍的台词被切出来', () => {
    const beats = parseScriptBeatTexts(SCRIPT);
    expect(beats.length).toBe(2);
    expect(beats[0].some((t) => t.includes('八万'))).toBe(true);
  });

  it('台词提取：支持「一行多句」与「引号包裹」两种形态', () => {
    expect(episodeDialogueTexts(ep('a', '赵木木：八万。妈手术的钱，今天必须给个说法。')).length).toBeGreaterThan(0);
    expect(episodeDialogueTexts(ep('b', '赵木木：「八万。妈手术的钱」')).length).toBeGreaterThan(0);
  });

  it('正常剧本：一句一拍，不误删', () => {
    const episodes = [
      ep('片段1', '赵木木：八万。妈手术的钱，今天必须给个说法。'),
      ep('片段2', '相思豆：野姐，韩大炮今天真会来？'),
      ep('片段3', '花蝴蝶：韩大炮！你把老娘当猴耍是不是！'),
    ];
    const r = dedupRepeatedEpisodes(episodes, SCRIPT);
    expect(r.removed).toBe(0);
    expect(r.episodes.length).toBe(3);
  });

  it('复读：同一拍演两遍 ⇒ 丢掉后一遍', () => {
    const episodes = [
      ep('片段1', '赵木木：八万。妈手术的钱，今天必须给个说法。'),
      ep('片段2', '相思豆：野姐，韩大炮今天真会来？'),
      ep('片段3', '花蝴蝶：韩大炮！你把老娘当猴耍是不是！'),
      // ↓ 复读：同拍同台词（措辞略变）
      ep('片段4', '赵木木：八万。妈手术的钱，今天必须给个说法。'),
      ep('片段5', '花蝴蝶：韩大炮！你把老娘当猴耍是不是！'),
    ];
    const r = dedupRepeatedEpisodes(episodes, SCRIPT);
    expect(r.removed).toBe(2);
    expect(r.episodes.length).toBe(3);
    expect(r.details.map((d) => d.title)).toEqual(['片段4', '片段5']);
    // 保留的应是最早出现的那批
    expect((r.episodes[0] as any).title).toBe('片段1');
  });

  it('复读：同一拍拆成多个 episode（不是整段照搬）也算重复', () => {
    const episodes = [
      ep('片段1', '花蝴蝶：韩大炮！你把老娘当猴耍是不是！'),
      ep('片段2', '韩大炮：你、你怎么来啦！'),
      ep('片段3', '韩大炮：你、你怎么来啦！'), // ← 复读
    ];
    const r = dedupRepeatedEpisodes(episodes, SCRIPT);
    expect(r.removed).toBe(1);
    expect(r.episodes.length).toBe(2);
  });

  it('无剧本 / 空数组 ⇒ 原样返回（不误伤）', () => {
    expect(dedupRepeatedEpisodes([], SCRIPT).removed).toBe(0);
    expect(dedupRepeatedEpisodes([ep('a', '赵木木：八万')], '').removed).toBe(0);
  });
});

/**
 * 2026-11-21 复审补的回归（都是「判据写反」型缺陷，症状是**误删正常 episode**）
 */
describe('episode 复读去重 · 复审回归', () => {
  /** 带机位段（beats）的 episode：对话只写在 beats 的 {对白} 里，dialogue 字段缺省 */
  const epWithBeats = (title: string, beats: Array<{ text: string }>) => ({
    title,
    description: '旁白叙述：她站在门口，手扶着门框没有说话。',
    shots: [{ dialogue: '', beats }],
  });

  it('纯外文台词不触发批量误删（归一化空串不得污染覆盖判定）', () => {
    // 拍 1 里有一句纯外文 {OK!} ⇒ 归一化后是空串
    const script = `# 剧本正文
【片段节拍1】赵木木把缴费单拍在桌上。
赵木木：「八万。妈手术的钱，今天必须给个说法。」
赵木木：「{OK!}」

【片段节拍2】野花香从巷口冲出来。
花蝴蝶：「韩大炮！你把老娘当猴耍是不是！」`;
    const episodes = [
      // 混了中文与纯外文 ⇒ 归一化后有 1 条空串
      {
        title: '片段1',
        description: '',
        shots: [{ dialogue: '八万。妈手术的钱，今天必须给个说法。' }],
      },
      {
        title: '片段2',
        description: '',
        shots: [{ dialogue: 'OK!' }],
      },
      // ↓ 这一条与前两条都不同，**绝不能**被误删（旧实现会因空串进 seen 而全判复读）
      ep('片段3', '花蝴蝶：韩大炮！你把老娘当猴耍是不是！'),
    ];
    const r = dedupRepeatedEpisodes(episodes, script);
    expect(r.removed).toBe(0);
    expect(r.episodes.length).toBe(3);
  });

  it('真复读仍被丢弃（空串修复不放过真复读）', () => {
    const script = `# 剧本正文
【片段节拍1】赵木木把缴费单拍在桌上。
赵木木：「八万。妈手术的钱，今天必须给个说法。」`;
    const episodes = [
      ep('片段1', '八万。妈手术的钱，今天必须给个说法。'),
      ep('片段2', '八万。妈手术的钱，今天必须给个说法。'),
    ];
    const r = dedupRepeatedEpisodes(episodes, script);
    expect(r.removed).toBe(1);
    expect(r.episodes.length).toBe(1);
  });

  it('dialogue 缺失时从 beats 的 {对白} 提取（不再回落 description 旁白）', () => {
    const script = `# 剧本正文
【片段节拍1】御花园水榭旁，苏青棠手执竹简，低头记录。
薛贵妃：「贱婢，你也配记本宫的言行？」`;
    // dialogue 缺省 ⇒ 走 beats 的 {对白} 兜底
    const withBeats = epWithBeats('片段1', [
      { text: '苏青棠低头记录，@角色:薛贵妃@冷声说{贱婢，你也配记本宫的言行？}（音量压得很低）' },
    ]);
    const texts = episodeDialogueTexts(withBeats);
    expect(texts.length).toBeGreaterThan(0);
    expect(texts[0]).toContain('贱婢');
    // 旁白叙述不得混进台词集合
    expect(texts.join('|')).not.toContain('手扶着门框');
  });

  it('裸叙述行不进拍文本集合（strict：剧本侧只认角色前缀/引号包裹的台词）', () => {
    const script = `# 剧本正文
【片段节拍1】御花园水榭旁，苏青棠手执竹简，低头记录。
薛贵妃：「贱婢，你也配记本宫的言行？」`;
    const beats = parseScriptBeatTexts(script);
    expect(beats.length).toBe(1);
    // 只有引号包裹的那句台词
    expect(beats[0]).toEqual(['贱婢，你也配记本宫的言行？']);
    expect(beats[0].join('|')).not.toContain('手执竹简');
  });

  it('反向包含需长度接近（短句不被长句误判覆盖）', () => {
    const script = `# 剧本正文
【片段节拍1】赵木木把缴费单拍在桌上。
赵木木：「八万。妈手术的钱，今天必须给个说法。」`;
    // 「八万。妈手术的钱」是上面那句的前缀（7/15 字）⇒ 长度差太多 ⇒ 不算同一句
    const episodes = [
      ep('片段1', '八万。妈手术的钱，今天必须给个说法。'),
      ep('片段2', '八万。妈手术的钱'),
    ];
    const r = dedupRepeatedEpisodes(episodes, script);
    expect(r.removed).toBe(0);
    expect(r.episodes.length).toBe(2);
  });

  it('脚本未按契约用「」包裹对白时，该拍不做复读检测（且打 warn 让失效可见）', () => {
    // 角色前缀但无引号 ⇒ strict 取不到台词 ⇒ 该拍归不回来 ⇒ 不做复读检测
    // （不回退宽松提取：宽松会把裸叙述行放回拍集合，正是本条要消除的误删来源）
    const script = `# 剧本正文
【片段节拍1】赵木木把缴费单拍在桌上。
赵木木：八万。妈手术的钱，今天必须给个说法。`;
    const beats = parseScriptBeatTexts(script);
    expect(beats.length).toBe(1);
    expect(beats[0]).toEqual([]);
    // 该拍的 episode 全部保留（不误删）
    const episodes = [
      ep('片段1', '八万。妈手术的钱，今天必须给个说法。'),
      ep('片段2', '八万。妈手术的钱，今天必须给个说法。'),
    ];
    const r = dedupRepeatedEpisodes(episodes, script);
    expect(r.removed).toBe(0);
    expect(r.episodes.length).toBe(2);
  });
});
