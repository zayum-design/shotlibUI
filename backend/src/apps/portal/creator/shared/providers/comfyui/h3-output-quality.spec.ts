import { inspectH3OutputQuality } from './h3-output-quality';
import type { OpenH3DialogueLine } from './openh3/openh3-client';

const CASINO_SOURCE = [
  '- 荷一官（男）：声线。',
  '- 林一宸（男）：声线。',
  '- 苏一福（男）：声线。',
  '【分镜1】荷方报牌,画面明亮高饱和。',
  '【分镜2】一人推筹码。',
  '【分镜3】另一人跟注。',
  '【分镜4】牌面将露未露,点数未露,牌面不出现可辨认文字数字。',
].join('\n');

const CASINO_SUBJECTS = [
  '<Subject 1> is the environment of the modern Macau casino in <Picture 7>.',
  '<Subject 2> is the character He Yiguan (荷一官), whose face follows <Picture 4>.',
  '<Subject 3> is the character Lin Yichen (林一宸), whose face follows <Picture 5>.',
  '<Subject 4> is the character Su Yifu (苏一福), whose face follows <Picture 6>.',
].join('\n');

const CASINO_DIALOGUE: OpenH3DialogueLine[] = [
  { text: '最后一张公共牌。', language: 'Chinese' },
  { text: '梭哈。', language: 'Chinese' },
  { text: '跟。', language: 'Chinese' },
  {
    text: '请开牌。',
    language: 'Chinese',
    voiceover: { source: 'narration', cue: '画外音' },
  },
];

const makeCasinoOutput = (
  detailed: string,
  opts?: { opening?: string },
) => [
  'subject_definitions:',
  CASINO_SUBJECTS,
  'summary:',
  '[reference generation] A poker game in a modern Macau casino.',
  'retention_analysis:',
  '<Subject 1>: fully_preserved. <Subject 2>: fully_preserved. <Subject 3>: fully_preserved. <Subject 4>: fully_preserved.',
  'detailed_description:',
  opts?.opening || 'The target video uses a classic sitcom style with bright high-saturation lighting.',
  detailed,
  'overall_soundscape:',
  'Casino ambience continues throughout the video, with chips rustling and the non-diegetic announcer voice returning near the end.',
  'non_diegetic_music:',
  'N/A',
].join('\n');

const VALID_CASINO_DETAILED = [
  '[Shot 1] <Subject 2> (S1), He Yiguan (荷一官), stands at the table and says <d>[Chinese] 最后一张公共牌。</d> The spectators react in the background.',
  '[Shot 2] <Subject 4> (S2), Su Yifu (苏一福), leans forward and says <d>[Chinese] 梭哈。</d> <Subject 3>, Lin Yichen, narrows his eyes and taps the table.',
  '[Shot 3] <Subject 3> (S3), Lin Yichen (林一宸), says <d>[Chinese] 跟。</d> The chips meet in the center.',
  '[Shot 4] An unseen dealer voice (S5) announces in an off-screen voiceover <d>[Chinese] 请开牌。</d> No visible character\'s lips move; every on-screen character keeps their lips completely closed. The voice is non-diegetic narration. The cards stop at the narrow gap without revealing the numbers.',
].join('\n');

const BAD_CASINO_DETAILED = [
  '[Shot 1] He Yiguan (S1) stands at the table and says <d>[Chinese] 最后一张公共牌。</d> Lin Yichen (S2) and Su Yifu (S3) sit across from him.',
  '[Shot 2] Su Yifu (S3) pushes the chips and says <d>[Chinese] 梭哈。</d>',
  '[Shot 3] Lin Yichen (S2) pushes the chips and says <d>[Chinese] 跟。</d>',
  '[Shot 4] An unseen voice (S5) announces in an off-screen voiceover <d>[Chinese] 请开牌。</d> No visible character\'s lips move; every on-screen character keeps their lips completely closed. The scene ends as the cards are lifted to reveal the numbers.',
].join('\n');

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

describe('h3-output-quality direct 语义质量门(赌场真实坏稿回放)', () => {
  it('合法样例通过,不丢失现有台词与画外音指标', () => {
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: makeCasinoOutput(VALID_CASINO_DETAILED),
      dialogue: CASINO_DIALOGUE,
      pictureCount: 7,
      sourcePrompt: CASINO_SOURCE,
    });
    expect(result.invalid).toBeNull();
    expect(result.metrics).toMatchObject({
      lockedCount: 4,
      verbatimCount: 4,
      voiceoverCount: 1,
      subjectInvalidCount: 0,
      speakerInvalidCount: 0,
      semanticInvalidCount: 0,
    });
  });

  it('真实坏稿同时命中 Subject 缺失/顺序错误/VO 编号/牌面未露,且优先报 Subject', () => {
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: makeCasinoOutput(BAD_CASINO_DETAILED, {
        opening: 'The target video is in a cinematic live-action style with a slightly desaturated color palette.',
      }),
      dialogue: CASINO_DIALOGUE,
      pictureCount: 7,
      sourcePrompt: CASINO_SOURCE,
    });
    expect(result.invalid).toContain('角色 Subject 绑定错误');
    expect(result.metrics.subjectInvalidCount).toBeGreaterThan(0);
    expect(result.metrics.speakerInvalidCount).toBeGreaterThan(0);
    expect(result.metrics.semanticInvalidCount).toBeGreaterThanOrEqual(2);
  });

  it('独立画外音必须满足 S5 防代说结构', () => {
    const bad = VALID_CASINO_DETAILED.replace(
      "An unseen dealer voice (S5) announces in an off-screen voiceover",
      "An unseen dealer voice (S4) announces in an off-screen voiceover",
    );
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: makeCasinoOutput(bad),
      dialogue: CASINO_DIALOGUE,
      pictureCount: 7,
      sourcePrompt: CASINO_SOURCE,
    });
    expect(result.invalid).toContain('画外音');
    expect(result.metrics.voiceoverInvalidCount).toBeGreaterThan(0);
  });

  it('源高饱和但全局风格写成 desaturated 时拒收', () => {
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: makeCasinoOutput(VALID_CASINO_DETAILED, {
        opening: 'The target video has bright lighting and a slightly desaturated palette.',
      }),
      dialogue: CASINO_DIALOGUE,
      pictureCount: 7,
      sourcePrompt: CASINO_SOURCE,
    });
    expect(result.invalid).toContain('源视觉语义冲突');
    expect(result.invalid).toContain('desaturated');
  });

  it('对应分镜点数未露但输出明确 reveal the numbers 时拒收', () => {
    const detailed = VALID_CASINO_DETAILED.replace(
      'The cards stop at the narrow gap without revealing the numbers.',
      'The camera finally reveals the numbers on the cards.',
    );
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: makeCasinoOutput(detailed),
      dialogue: CASINO_DIALOGUE,
      pictureCount: 7,
      sourcePrompt: CASINO_SOURCE,
    });
    expect(result.invalid).toContain('[Shot 4]');
    expect(result.invalid).toContain('点数/牌面可见');
  });

  it('后续纯 <Subject N> 引用和局部高饱和对象不误杀', () => {
    const detailed = [
      '[Shot 1] <Subject 2> (S1), He Yiguan (荷一官), says <d>[Chinese] 最后一张公共牌。</d> <Subject 4> watches from the side.',
      '[Shot 2] <Subject 4> (S2), Su Yifu (苏一福), says <d>[Chinese] 梭哈。</d>',
      '[Shot 3] <Subject 3> (S3), Lin Yichen (林一宸), says <d>[Chinese] 跟。</d> The scene keeps high-saturation neon signs over a neutral background.',
      '[Shot 4] An unseen dealer voice (S5) announces in an off-screen voiceover <d>[Chinese] 请开牌。</d> No visible character\'s lips move; every on-screen character keeps their lips completely closed. The voice is non-diegetic narration. The cards stop at the narrow gap without revealing the numbers.',
    ].join('\n');
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: makeCasinoOutput(detailed),
      dialogue: CASINO_DIALOGUE,
      pictureCount: 7,
      sourcePrompt: CASINO_SOURCE,
    });
    expect(result.invalid).toBeNull();
  });
});

