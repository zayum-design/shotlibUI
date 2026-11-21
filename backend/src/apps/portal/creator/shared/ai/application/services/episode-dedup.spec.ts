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
