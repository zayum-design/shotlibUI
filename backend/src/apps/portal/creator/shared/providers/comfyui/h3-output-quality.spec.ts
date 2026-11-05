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

/**
 * 2026-11-04 参考图错位根治:direct 产物把角色的面部图整个丢掉(只剩服装图),
 * 出片人物不锁脸。本组用例覆盖「错稿必被拒 / 正确稿不误杀 / 四条免杀口径」。
 */
describe('h3-output-quality 角色→参考图绑定闸门(2026-11-04)', () => {
  const BOUND_SOURCE = [
    '- 荷一官（男）：专属面部五官长相全程锁定完美复树 <Picture 4>；穿衣穿搭造型、装束样式严格遵守 <Picture 1>。',
    '- 林一宸（男）：专属面部五官长相全程锁定完美复树 <Picture 5>；穿衣穿搭造型、装束样式严格遵守 <Picture 2>。',
    '- 苏一福（男）：专属面部五官长相全程锁定完美复树 <Picture 6>；穿衣穿搭造型、装束样式严格遵守 <Picture 3>。',
    '- 场景：参考 <Picture 7>（现代澳门赌场），图片仅做风格参考。',
    '【分镜1】荷一官报牌,红桃K朝上。',
    '【分镜4】牌面将露未露,点数未露,牌面不出现可辨认文字数字。',
  ].join('\n');

  const BOUND_DIALOGUE: OpenH3DialogueLine[] = [
    { text: '最后一张，红桃K。', language: 'Chinese' },
    { text: '开牌。', language: 'Chinese' },
  ];

  // 真实 direct 错稿(2026-11-04 dev 日志):每个角色只剩服装图,面部图全丢
  const BAD_DEFINITIONS = [
    'subject_definitions:',
    '<Subject 1> is He Yiguan, the male character in <Picture 1>, wearing a white dress shirt and black trousers, and a black bow tie, with a sleek hairstyle.',
    '<Subject 2> is Lin Yichen, the male character in <Picture 2>, dressed in a classic black tuxedo.',
    '<Subject 3> is Su Yifu, the male character in <Picture 3>, wearing an ornate, colorful patterned suit.',
    '<Subject 4> is the modern Macau casino setting in <Picture 7>, featuring a luxurious VIP gambling hall.',
    'summary:',
    '[reference generation + video editing] A poker game.',
    'retention_analysis:',
    '<Subject 1>: fully_preserved.',
    'detailed_description:',
    '[Shot 1] A wide shot. He Yiguan (S1) draws the last card, flipping it over to reveal a red king of hearts, and says <d>[Chinese] 最后一张，红桃K。</d>',
    '[Shot 4] The cards are slowly lifted, revealing their contents just as <Subject 2> (S2) says <d>[Chinese] 开牌。</d>',
    'overall_soundscape:',
    'Casino ambience with clinking chips.',
    'non_diegetic_music:',
    'N/A',
  ].join('\n');

  // 正确稿:每个角色同一条定义内同时写出面部图与服装图
  const GOOD_DEFINITIONS = [
    'subject_definitions:',
    '<Subject 1> is He Yiguan, the dealer, whose facial features are locked exactly to <Picture 4>, and whose clothing, outfit style, and hairstyle are locked exactly to <Picture 1>.',
    '<Subject 2> is Lin Yichen, the player, whose facial features are locked exactly to <Picture 5>, and whose clothing, outfit style, and hairstyle are locked exactly to <Picture 2>.',
    '<Subject 3> is Su Yifu, the player, whose facial features are locked exactly to <Picture 6>, and whose clothing, outfit style, and hairstyle are locked exactly to <Picture 3>.',
    '<Subject 4> is the modern Macau casino environment based on <Picture 7>, used as a style reference only.',
    'summary:',
    '[reference generation] A poker game.',
    'retention_analysis:',
    '<Subject 1>: fully_preserved.',
    'detailed_description:',
    '[Shot 1] A wide shot. <Subject 1> (S1) draws the last card, flipping it over with the red king of hearts facing up, and says <d>[Chinese] 最后一张，红桃K。</d>',
    '[Shot 4] The card corners rise and freeze before the faces are revealed, leaving the card values unrevealed, as <Subject 2> (S2) says <d>[Chinese] 开牌。</d>',
    'overall_soundscape:',
    'Casino ambience with clinking chips.',
    'non_diegetic_music:',
    'N/A',
  ].join('\n');

  it('真实错稿:面部图全丢 → 拒收,指标如实计数', () => {
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: BAD_DEFINITIONS,
      dialogue: BOUND_DIALOGUE,
      pictureCount: 7,
      sourcePrompt: BOUND_SOURCE,
    });
    expect(result.invalid).toContain('角色参考图绑定错误');
    expect(result.metrics.pictureBindingInvalidCount).toBe(3);
  });

  it('正确稿:面部与服装同条 → 全绿', () => {
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: GOOD_DEFINITIONS,
      dialogue: BOUND_DIALOGUE,
      pictureCount: 7,
      sourcePrompt: BOUND_SOURCE,
    });
    expect(result.invalid).toBeNull();
    expect(result.metrics.pictureBindingInvalidCount).toBe(0);
  });

  it('一个角色被拆到两条 Subject → 拒收', () => {
    const split = GOOD_DEFINITIONS.replace(
      '<Subject 1> is He Yiguan, the dealer, whose facial features are locked exactly to <Picture 4>, and whose clothing, outfit style, and hairstyle are locked exactly to <Picture 1>.',
      '<Subject 1> is He Yiguan, the dealer, whose facial features are locked exactly to <Picture 4>.\n<Subject 5> is He Yiguan\'s clothing and hairstyle in <Picture 1>.',
    );
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: split,
      dialogue: BOUND_DIALOGUE,
      pictureCount: 7,
      sourcePrompt: BOUND_SOURCE,
    });
    expect(result.invalid).toContain('角色参考图绑定错误');
  });

  it('一条 Subject 混入别人的参考图 → 拒收', () => {
    const mixed = GOOD_DEFINITIONS.replace(
      'whose clothing, outfit style, and hairstyle are locked exactly to <Picture 1>.',
      'whose clothing, outfit style, and hairstyle are locked exactly to <Picture 1> and <Picture 2>.',
    );
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: mixed,
      dialogue: BOUND_DIALOGUE,
      pictureCount: 7,
      sourcePrompt: BOUND_SOURCE,
    });
    expect(result.invalid).toContain('角色参考图绑定错误');
    expect(result.invalid).toContain('混入了其他角色');
  });

  it('免杀:场景图只在环境 Subject、源无角色行、单图角色 → 通过', () => {
    // 场景图归环境 Subject(不属于任何角色)不触发归属要求
    const sceneOnly = GOOD_DEFINITIONS.replace(
      '<Subject 4> is the modern Macau casino environment based on <Picture 7>, used as a style reference only.',
      '<Subject 4> is the modern Macau casino environment based on <Picture 7>, featuring a roulette wheel.',
    );
    const ok = inspectH3OutputQuality({
      mode: 'REF2V',
      text: sceneOnly,
      dialogue: BOUND_DIALOGUE,
      pictureCount: 7,
      sourcePrompt: BOUND_SOURCE,
    });
    expect(ok.invalid).toBeNull();

    // 源提示词无角色行 → 整组跳过并记原因
    const noRoleSource = '【分镜1】一个人站在桌前。';
    const skipped = inspectH3OutputQuality({
      mode: 'REF2V',
      text: BAD_DEFINITIONS,
      dialogue: BOUND_DIALOGUE,
      pictureCount: 7,
      sourcePrompt: noRoleSource,
    });
    expect(skipped.metrics.pictureBindingInvalidCount).toBe(0);
    expect(skipped.skipReasons.join(' ')).toContain('参考图绑定');

    // 源角色只有一张图 → 只要求出现过,不要求同条
    const singleSource = '- 张三（男）：参考 <Picture 1>。';
    const single = inspectH3OutputQuality({
      mode: 'REF2V',
      text: GOOD_DEFINITIONS.replace(
        '<Subject 1> is He Yiguan, the dealer, whose facial features are locked exactly to <Picture 4>, and whose clothing, outfit style, and hairstyle are locked exactly to <Picture 1>.',
        '<Subject 1> is Zhang San in <Picture 1>.',
      ),
      dialogue: BOUND_DIALOGUE,
      pictureCount: 7,
      sourcePrompt: singleSource,
    });
    expect(single.metrics.pictureBindingInvalidCount).toBe(0);
  });
});

describe('h3-output-quality 牌面事实闸门(2026-11-04)', () => {
  const CARD_SOURCE = [
    '- 荷一官（男）：专属面部五官长相全程锁定完美复树 <Picture 4>；穿衣穿搭造型严格遵守 <Picture 1>。',
    '【分镜1】荷一官报牌,红桃K朝上。',
    '【分镜4】牌面将露未露,点数未露,牌面不出现可辨认文字数字。',
  ].join('\n');

  const makeCardOutput = (shot1: string, shot4: string) =>
    [
      'subject_definitions:',
      '<Subject 1> is He Yiguan, the dealer, whose facial features are locked exactly to <Picture 4>, and whose clothing is locked exactly to <Picture 1>.',
      'summary:',
      '[reference generation] A poker game.',
      'retention_analysis:',
      '<Subject 1>: fully_preserved.',
      'detailed_description:',
      `[Shot 1] ${shot1}`,
      `[Shot 4] ${shot4}`,
      'overall_soundscape:',
      'Casino ambience.',
      'non_diegetic_music:',
      'N/A',
    ].join('\n');

  const DIALOGUE: OpenH3DialogueLine[] = [
    { text: '最后一张，红桃K。', language: 'Chinese' },
  ];

  it('源「红桃K」稿写 queen of hearts → 判漂移', () => {
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: makeCardOutput(
        'A wide shot. <Subject 1> (S1) draws the last card, flipping it over to reveal a red queen of hearts, and says <d>[Chinese] 最后一张，红桃K。</d>',
        'The cards stay unrevealed.',
      ),
      dialogue: DIALOGUE,
      pictureCount: 7,
      sourcePrompt: CARD_SOURCE,
    });
    expect(result.invalid).toContain('牌面事实漂移');
    expect(result.metrics.cardFactInvalidCount).toBe(1);
  });

  it('源「红桃K」稿写 king of hearts → 通过', () => {
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: makeCardOutput(
        'A wide shot. <Subject 1> (S1) draws the last card, flipping it over to reveal the red king of hearts, and says <d>[Chinese] 最后一张，红桃K。</d>',
        'The cards stay unrevealed.',
      ),
      dialogue: DIALOGUE,
      pictureCount: 7,
      sourcePrompt: CARD_SOURCE,
    });
    expect(result.metrics.cardFactInvalidCount).toBe(0);
    expect(result.invalid).toBeNull();
  });

  it('源有多张牌 → 跳过并记原因,不误判', () => {
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: makeCardOutput(
        'A wide shot. <Subject 1> (S1) draws the last card, flipping it over to reveal a red queen of hearts, and says <d>[Chinese] 最后一张，红桃K。</d>',
        'The cards stay unrevealed.',
      ),
      dialogue: DIALOGUE,
      pictureCount: 7,
      sourcePrompt: `${CARD_SOURCE}\n另一张是黑桃Q。`,
    });
    expect(result.metrics.cardFactInvalidCount).toBe(0);
    expect(result.skipReasons.join(' ')).toContain('牌面');
  });

  it('牌面提前露出:revealing their contents → 拒收;unrevealed 不误杀', () => {
    const revealed = inspectH3OutputQuality({
      mode: 'REF2V',
      text: makeCardOutput(
        'A wide shot. <Subject 1> (S1) draws the last card, flipping it over to reveal the red king of hearts, and says <d>[Chinese] 最后一张，红桃K。</d>',
        'The cards are slowly lifted, revealing their contents just as the characters exclaim.',
      ),
      dialogue: DIALOGUE,
      pictureCount: 7,
      sourcePrompt: CARD_SOURCE,
    });
    expect(revealed.invalid).toContain('点数/牌面可见');

    const safe = inspectH3OutputQuality({
      mode: 'REF2V',
      text: makeCardOutput(
        'A wide shot. <Subject 1> (S1) draws the last card, flipping it over to reveal the red king of hearts, and says <d>[Chinese] 最后一张，红桃K。</d>',
        'The cards stop at the narrow gap, leaving the card values unrevealed.',
      ),
      dialogue: DIALOGUE,
      pictureCount: 7,
      sourcePrompt: CARD_SOURCE,
    });
    expect(safe.invalid).toBeNull();
  });
});

describe('h3-output-quality 宽口径别名报数(2026-11-04,只报数不拒收)', () => {
  it('英文名主体行:别名数与缺 <Subject N> 数如实反映', () => {
    const source = [
      '- 荷一官（男）：专属面部五官长相全程锁定完美复树 <Picture 4>；穿衣穿搭造型严格遵守 <Picture 1>。',
    ].join('\n');
    const text = [
      'subject_definitions:',
      '<Subject 1> is He Yiguan, the male character in <Picture 1>, wearing a white dress shirt.',
      'summary:',
      '[reference generation] A poker game.',
      'retention_analysis:',
      '<Subject 1>: fully_preserved.',
      'detailed_description:',
      '[Shot 1] He Yiguan (S1) stands at the table and says <d>[Chinese] 最后一张，红桃K。</d>',
      'overall_soundscape:',
      'Casino ambience.',
      'non_diegetic_music:',
      'N/A',
    ].join('\n');
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text,
      dialogue: [{ text: '最后一张，红桃K。', language: 'Chinese' }],
      pictureCount: 7,
      sourcePrompt: source,
    });
    // 报数:能解析出角色,也能看出正文缺 <Subject N> 绑定
    expect(result.metrics.aliasSubjectCount).toBe(1);
    expect(result.metrics.subjectTagMissingCount).toBe(1);
    // 但拒收口径不变:宽口径别名不参与主体/说话人检查,本题仍因绑定错位被拒,
    // 而非因「缺 <Subject N>」被拒
    expect(result.invalid).toContain('角色参考图绑定错误');
    expect(result.invalid).not.toContain('角色 Subject 绑定错误');
  });
});

