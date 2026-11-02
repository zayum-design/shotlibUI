import { inspectH3OutputQuality } from './h3-output-quality';
import type { OpenH3DialogueLine } from './openh3/openh3-client';

const makeText = (opts: {
  detailed: string;
  soundscape?: string;
  music?: string;
  subjects?: string;
}) => [
  'subject_definitions:',
  opts.subjects || '<Subject 1> is the visible person.',
  'summary:',
  '[reference generation] A test scene.',
  'retention_analysis:',
  '<Subject 1>: fully_preserved.',
  'detailed_description:',
  opts.detailed,
  'overall_soundscape:',
  opts.soundscape || 'Room tone.',
  'non_diegetic_music:',
  opts.music || 'N/A',
].join('\n');

const voiceLine = (text = '人不到，宅子契和账底一块儿送侯府！'): OpenH3DialogueLine => ({
  text,
  language: 'Chinese',
  voiceover: { source: 'outside_door', cue: '门外画外音' },
});

const validVoiceShot = (text = '人不到，宅子契和账底一块儿送侯府！') =>
  `[Shot 1] An unseen muffled male voice (S2) says in an off-screen voiceover from outside the door: <d>[Chinese] ${text}</d>. ` +
  "No visible character's lips move; every on-screen character keeps their lips completely closed. " +
  'The voice comes from outside the closed door, muffled by the wood.';

describe('h3-output-quality 音频协议', () => {
  it('开放结尾原样通过,新增续写 <d> 拒绝', () => {
    const dialogue: OpenH3DialogueLine[] = [{
      text: '曼曼？！你怎么——',
      language: 'Chinese',
      openEnded: true,
    }];
    const ok = makeText({
      detailed: '[Shot 1] Su Jie (S1) says <d>[Chinese] 曼曼？！你怎么——</d>',
    });
    expect(inspectH3OutputQuality({ mode: 'REF2V', text: ok, dialogue, pictureCount: 1 }).invalid).toBeNull();

    const continued = ok.replace('</d>', '</d><d>[Chinese] 后面是我补的。</d>');
    const result = inspectH3OutputQuality({ mode: 'REF2V', text: continued, dialogue, pictureCount: 1 });
    expect(result.invalid).toContain('未锁定/续写台词');
    expect(result.metrics.unlockedCount).toBe(1);
  });

  it('语言切换回归:中英文锁定台词通过,全半角标点等价但文字不得变化', () => {
    const dialogue: OpenH3DialogueLine[] = [
      { text: '你中文说得比我还标准！', language: 'Chinese' },
      { text: "Oh my God, five years! I can't believe it!", language: 'English' },
    ];
    const text = makeText({
      detailed:
        '[Shot 1] Zhang (S1) says <d>[Chinese] 你中文说得比我还标准!</d> ' +
        "[Shot 2] Emily (S2) replies <d>[English] Oh my God, five years! I can't believe it!</d>",
    });
    const ok = inspectH3OutputQuality({ mode: 'REF2V', text, dialogue, pictureCount: 2 });
    expect(ok.invalid).toBeNull();
    expect(ok.metrics).toMatchObject({
      lockedCount: 2,
      verbatimCount: 2,
      missingCount: 0,
      unlockedCount: 0,
    });

    const changedWords = text.replace('你中文说得比我还标准!', '你中文说得非常标准!');
    expect(
      inspectH3OutputQuality({ mode: 'REF2V', text: changedWords, dialogue, pictureCount: 2 }).invalid,
    ).toContain('锁定台词未逐字');
  });

  it('裸语言标签与残缺 <d> 都拒绝', () => {
    const bare = makeText({ detailed: '[Shot 1] He says [Chinese] 你好。' });
    expect(inspectH3OutputQuality({ mode: 'REF2V', text: bare, dialogue: [], pictureCount: 1 }).invalid).toContain('裸语言标签');
    const malformed = makeText({ detailed: '[Shot 1] He says <d>[Chinese] 你好。' });
    expect(inspectH3OutputQuality({ mode: 'REF2V', text: malformed, dialogue: [], pictureCount: 1 }).invalid).toContain('残缺');
  });

  it('林宸门外画外音完整结构通过,缺项分别拒绝', () => {
    const dialogue = [voiceLine()];
    const valid = makeText({
      detailed: validVoiceShot(dialogue[0].text),
      soundscape: "The muffled male voice continues from outside the door over quiet room tone.",
    });
    const ok = inspectH3OutputQuality({ mode: 'REF2V', text: valid, dialogue, pictureCount: 2 });
    expect(ok.invalid).toBeNull();
    expect(ok.metrics.voiceoverCount).toBe(1);
    expect(ok.metrics.voiceoverInvalidCount).toBe(0);

    const noOffscreen = valid.replace('says in an off-screen voiceover', 'says');
    expect(inspectH3OutputQuality({ mode: 'REF2V', text: noOffscreen, dialogue, pictureCount: 2 }).invalid).toContain('off-screen');

    const onePersonQuiet = valid.replace(
      "No visible character's lips move; every on-screen character keeps their lips completely closed.",
      'His lips remain closed.',
    );
    expect(inspectH3OutputQuality({ mode: 'REF2V', text: onePersonQuiet, dialogue, pictureCount: 2 }).invalid).toContain('全员闭嘴');

    const noSoundscape = valid.replace(
      'The muffled male voice continues from outside the door over quiet room tone.',
      'Room tone.',
    );
    expect(inspectH3OutputQuality({ mode: 'REF2V', text: noSoundscape, dialogue, pictureCount: 2 }).invalid).toContain('overall_soundscape');

    const wrongId = valid.replace('(S2)', '(S1)');
    expect(inspectH3OutputQuality({ mode: 'REF2V', text: wrongId, dialogue, pictureCount: 2 }).invalid).toContain('最大编号');
  });

  it('同文案可见台词与画外音逐条消费,不混淆通道', () => {
    const dialogue: OpenH3DialogueLine[] = [
      { text: '我在楼下。', language: 'Chinese' },
      { ...voiceLine('我在楼下。') },
    ];
    const text = makeText({
      detailed:
        '[Shot 1] Lin Chen (S1) says <d>[Chinese] 我在楼下。</d> ' + validVoiceShot('我在楼下。'),
      soundscape: 'The same voice continues from outside the door.',
    });
    expect(inspectH3OutputQuality({ mode: 'REF2V', text, dialogue, pictureCount: 2 }).invalid).toBeNull();
  });

  it('音乐按语义检查:肯定配乐冲突,否定/剧情内音乐通过', () => {
    const base = { detailed: '[Shot 1] Room.' };
    const affirmative = makeText({ ...base, soundscape: 'Soft background music plays.' });
    expect(inspectH3OutputQuality({ mode: 'REF2V', text: affirmative, dialogue: [], pictureCount: 1 }).invalid).toContain('配乐语义冲突');

    const negative = makeText({ ...base, soundscape: 'No background music, only rain.' });
    expect(inspectH3OutputQuality({ mode: 'REF2V', text: negative, dialogue: [], pictureCount: 1 }).invalid).toBeNull();

    const diegetic = makeText({ ...base, soundscape: 'Soft background music from a radio.' });
    expect(inspectH3OutputQuality({ mode: 'REF2V', text: diegetic, dialogue: [], pictureCount: 1 }).invalid).toBeNull();

    const crossClause = makeText({ ...base, soundscape: 'No dialogue; soft background music plays.' });
    expect(inspectH3OutputQuality({ mode: 'REF2V', text: crossClause, dialogue: [], pictureCount: 1 }).invalid).toContain('配乐语义冲突');
  });
});
