import {
  inspectH3OutputQuality,
  normalizeAndCheckH3Audio,
} from './h3-output-quality';
import { extractGroundedSpeech, extractOpenH3Dialogue, type OpenH3DialogueLine } from './openh3/openh3-client';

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
  // 用 ?? 而非 ||:空串是合法测试输入(环境音段为空要能被表达),|| 会回退到默认值
  opts.soundscape ?? 'Room tone continues throughout, with the distant hum of traffic and footsteps echoing on the pavement.',
  'non_diegetic_music:',
  opts.music ?? 'N/A',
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

  it('锁定台词末尾标点有无等价(模型补句号不算逐字不符),但改词仍拒绝', () => {
    // stable 2026-11-15 实测:源文锁定「录音我放你门口了。明天,你自己听」(无句末句号),
    // 模型写 <d>录音我放你门口了。明天,你自己听。</d>(补了句号)→ 被判逐字缺失 → 整片段重试全失败。
    const dialogue: OpenH3DialogueLine[] = [
      { text: '录音我放你门口了。明天，你自己听', language: 'Chinese' },
    ];
    const withPeriod = makeText({
      detailed: '[Shot 1] <Subject 1> says <d>[Chinese] 录音我放你门口了。明天，你自己听。</d>',
    });
    const ok = inspectH3OutputQuality({ mode: 'REF2V', text: withPeriod, dialogue, pictureCount: 1 });
    expect(ok.invalid).toBeNull();
    expect(ok.metrics.missingCount).toBe(0);

    // 内部标点与文字仍必须逐字
    const changed = makeText({
      detailed: '[Shot 1] <Subject 1> says <d>[Chinese] 录音我放你门口了。今天，你自己听。</d>',
    });
    expect(
      inspectH3OutputQuality({ mode: 'REF2V', text: changed, dialogue, pictureCount: 1 }).invalid,
    ).toContain('锁定台词未逐字');
  });

  it('画外音的 soundscape 路由接受 off-screen 直白写法(模型常这么写)', () => {
    const dialogue: OpenH3DialogueLine[] = [
      { text: '先瞒住，别让他丢脸', language: 'Chinese', voiceover: { source: 'narration', cue: '画外音' } },
    ];
    const text = makeText({
      detailed:
        '[Shot 1] A distant off-screen female voice (S4) says in an off-screen voiceover from far away: ' +
        '<d>[Chinese] 先瞒住，别让他丢脸</d> ' +
        "No visible character's lips move; every on-screen character keeps their lips completely closed.",
      soundscape:
        'Warm indoor room tone. In the second half, a distant breathy off-screen murmur drifts faintly through the room.',
    });
    const result = inspectH3OutputQuality({ mode: 'REF2V', text, dialogue, pictureCount: 1 });
    expect(result.invalid).toBeNull();
  });

  it('内心独白/非剧情旁白用 non-diegetic narration / inner voice 声源标记时通过(无需 Sx/全员闭嘴/环境声源路由)', () => {
    // 2026-11-23 stable 片段实测:模型对「心音旁白/内心独白」写
    // 「Mu Sheng's inner thoughts are voiced as a non-diegetic narration」/「inner voice」,
    // 无 (Sx)、无全员闭嘴声明、soundscape 也不含该声音(非剧情声不属环境音)。
    // 旧门只认 off-screen/unseen 声源,把正确稿子连续拒收(已自动重试2次仍失败)。
    const dialogue: OpenH3DialogueLine[] = [
      { text: '三月为期，只剩这一夜了。', language: 'Chinese', voiceover: { source: 'narration', cue: '心音旁白' } },
    ];
    for (const marker of [
      "Mu Sheng's inner thoughts are voiced as a non-diegetic narration",
      'Mu Sheng says to himself in an inner voice',
    ]) {
      const text = makeText({
        detailed:
          `[Shot 1] ${marker}: ` +
          '<d>[Chinese] 三月为期，只剩这一夜了。</d> ' +
          'His voice is soft, like a whisper, with a descending tail end and a breathy quality.',
        soundscape:
          'The soft crackling of the oil lamp and the rustling of the old book pages, with his light breathing.',
      });
      const result = inspectH3OutputQuality({ mode: 'REF2V', text, dialogue, pictureCount: 1 });
      expect(result.invalid).toBeNull();
      expect(result.metrics.voiceoverCount).toBe(1);
      expect(result.metrics.voiceoverInvalidCount).toBe(0);
    }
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

    // 画外音声源标记缺失要拒收:官方句式「in an off-screen voiceover」与等价的
    // 「an unseen … voice (S2) shouts from outside the door」二者取一即可
    // (2026-11-14 stable 片段14:模型在同一段里写过 3 种等价句式,旧门只认其中一种,
    //  把完全正确的稿子连续拒收十几次)。两者都去掉才是真缺标记。
    const noOffscreen = valid.replace(
      'An unseen muffled male voice (S2) says in an off-screen voiceover',
      'A muffled male voice',
    );
    expect(inspectH3OutputQuality({ mode: 'REF2V', text: noOffscreen, dialogue, pictureCount: 2 }).invalid).toContain('off-screen');

    // 只去掉官方句式、保留 unseen 声源 → 语义等价,应通过
    const unseenOnly = valid.replace(' says in an off-screen voiceover', ' says');
    expect(inspectH3OutputQuality({ mode: 'REF2V', text: unseenOnly, dialogue, pictureCount: 2 }).invalid).toBeNull();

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

    // 真代说:画外音的 (Sx) 与**可见说话者**用了同一个编号 → 必须拒收
    // (旧判据是 H3 的编号约定「Sx 必须大于最大 Subject 编号」,那是约定不是语义:
    //  模型常让只闻其声的画外音角色沿用自己的 Subject 编号,或顺次编号到 (S3),
    //  按约定判会把完全正确的稿子连续拒收 —— stable 线上 165 次)
    const collidedDialogue: OpenH3DialogueLine[] = [
      { text: '我在楼下。', language: 'Chinese' },
      ...dialogue,
    ];
    const collided = makeText({
      detailed:
        '[Shot 1] <Subject 1> (S1) says <d>[Chinese] 我在楼下。</d>. ' +
        // 画外音也用 (S1) ⇒ 与可见说话者撞号 ⇒ 真代说
        validVoiceShot(dialogue[0].text).replace('(S2)', '(S1)'),
      soundscape: 'The muffled male voice continues from outside the door over quiet room tone.',
    });
    expect(
      inspectH3OutputQuality({
        mode: 'REF2V',
        text: collided,
        dialogue: collidedDialogue,
        pictureCount: 2,
      }).invalid,
    ).toContain('与可见说话者的声源编号冲突');

    // 画外音用自己的高位编号(不与可见说话者冲突)→ 应通过
    const ownId = valid.replace('(S2)', '(S7)');
    expect(inspectH3OutputQuality({ mode: 'REF2V', text: ownId, dialogue, pictureCount: 2 }).invalid).toBeNull();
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

/**
 * 音频业务口径回归(2026-11-21)
 *
 * 现场:IR 优化后「背景音乐与环境音都被去掉了」——
 * 根因三条(全部已修):
 * ① REF2V 必填字段漏检音频两段(overall_soundscape / non_diegetic_music),
 *    音频段缺失不被拦 → 缺段的稿子直接落库出片(无声);
 * ② 环境音段写成「Room tone.」这类无信息量占位 → 等于没有环境音,同样出片无声;
 * ③ `section(text,'non_diegetic_music')` 不传 nextName → 取到文末,把模型追加的
 *    尾声并进该段 → `music.trim()==='N/A'` 判定失效,配乐语义冲突门走错分支。
 *
 * 业务口径:禁 BGM(平台后期统一配轨),但**环境音必须有**。
 */
describe('h3-output-quality 音频业务口径(2026-11-21)', () => {
  const base = { detailed: '[Shot 1] A figure stands in the doorway.' };

  it('环境音段缺失 → 拒收(REF2V 六段缺一即废)', () => {
    const noSs = [
      'subject_definitions:',
      '<Subject 1> is the figure.',
      'summary:',
      '[reference generation] A scene.',
      'retention_analysis:',
      '<Subject 1>: fully_preserved.',
      'detailed_description:',
      '[Shot 1] A figure stands in the doorway.',
      'non_diegetic_music:',
      'N/A',
    ].join('\n');
    const result = inspectH3OutputQuality({ mode: 'REF2V', text: noSs, dialogue: [], pictureCount: 1 });
    expect(result.invalid).toContain('overall_soundscape');
  });

  it('环境音段为空或 N/A → 拒收(等于没有环境音)', () => {
    for (const ss of ['', 'N/A']) {
      const text = makeText({ ...base, soundscape: ss });
      const result = inspectH3OutputQuality({ mode: 'REF2V', text, dialogue: [], pictureCount: 1 });
      expect(result.invalid).toContain('缺少实质环境音');
    }
  });

  it('环境音段仅是无信息量占位底噪 → 拒收', () => {
    for (const ss of ['Room tone.', 'Quiet ambience.', 'Ambient sound.']) {
      const text = makeText({ ...base, soundscape: ss });
      const result = inspectH3OutputQuality({ mode: 'REF2V', text, dialogue: [], pictureCount: 1 });
      expect(result.invalid).toContain('缺少实质环境音');
    }
  });

  it('环境音段含具体声源 → 放行(含 room tone 也放行,不误杀)', () => {
    const concrete = [
      'The creaking of the old wooden door and the rustle of a cloak fill the room, with faint wind outside.',
      'Room tone continues throughout, with the distant hum of traffic and footsteps on the pavement.',
      'The fire crackles in the brazier while cloth rustles and breathing fills the silence.',
    ];
    for (const ss of concrete) {
      const text = makeText({ ...base, soundscape: ss });
      expect(inspectH3OutputQuality({ mode: 'REF2V', text, dialogue: [], pictureCount: 1 }).invalid).toBeNull();
    }
  });

  it('画外音路由进环境音段也算实质声源(不误杀画外音稿)', () => {
    const ss = "张爱国's furious male roar booms from outside the front door while the room stays hushed.";
    const text = makeText({ ...base, soundscape: ss });
    expect(inspectH3OutputQuality({ mode: 'REF2V', text, dialogue: [], pictureCount: 1 }).invalid).toBeNull();
  });

  it('配乐段之后的尾声不再污染 N/A 判定(段边界修复)', () => {
    // 模型在 non_diegetic_music 之后追加尾声废话:旧口径把尾声并进该段 →
    // `music.trim()==='N/A'` 失效 → 配乐语义冲突门走错分支
    const withEpilogue = makeText({
      ...base,
      soundscape: 'No background music is present, only the creak of the old door and the wind outside.',
    }).replace(
      'non_diegetic_music:\nN/A',
      'non_diegetic_music:\nN/A\n\nThe target video maintains a consistent visual style throughout.',
    );
    const result = inspectH3OutputQuality({ mode: 'REF2V', text: withEpilogue, dialogue: [], pictureCount: 1 });
    // 正确放行:音乐段是 N/A + 环境音明确写了「无背景音乐」→ 不冲突
    expect(result.invalid).toBeNull();
    expect(result.metrics.musicContradictionCount).toBe(0);
  });

  it('环境音缺失不遮蔽更致命的错误(台词错位优先报出)', () => {
    const text = makeText({
      ...base,
      soundscape: 'Room tone.',
      detailed: '[Shot 1] A figure speaks <d>[Chinese] 完全不同的台词。</d>',
    });
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text,
      dialogue: [{ text: '锁定台词。', language: 'Chinese' }],
      pictureCount: 1,
    });
    // 台词未逐字出现比环境音缺失更致命 → 优先报台词错
    expect(result.invalid).toContain('锁定台词未逐字');
  });
});

/**
 * 2026-11-22 复审补齐的回归用例(LOW-2)
 *
 * 覆盖复审抓出的四类缺陷:
 * ① 配乐段写实配乐 → 归一为 N/A(禁 BGM 业务铁律)
 * ② 尾声与 N/A **无空行**紧邻 → 段边界仍要判对(不能误拒正确稿、不能漏放违规稿)
 * ③ 否定式环境音("no footsteps, no wind, only silence") → 必须拒(否则出片仍无声)
 * ④ 词表漏词形态(hiss/grunt/rattling/screech/traffic/voiceover) → 必须放行
 */
describe('h3-output-quality 音频口径回归(2026-11-22 复审补齐)', () => {
  const mk = (soundscape: string, music: string) =>
    [
      'subject_definitions:',
      '<Subject 1> is the visible person.',
      'summary:',
      '[reference generation] A test scene.',
      'retention_analysis:',
      '<Subject 1>: fully_preserved.',
      'detailed_description:',
      '[Shot 1] A figure stands in the doorway.',
      'overall_soundscape:',
      soundscape,
      'non_diegetic_music:',
      music,
    ].join('\n');

  it('① 配乐段写实配乐 → 归一为 N/A(禁 BGM 业务铁律,不是靠提示词自觉)', () => {
    const src = mk(
      'The creaking of the old wooden door and faint wind outside fill the room.',
      'A dark, minimalist thriller score plays underneath, using sustained low strings.',
    );
    const out = normalizeAndCheckH3Audio(src);
    expect(out.invalid).toBeNull();
    expect(out.musicNormalized).toBe(true);
    expect(out.text).toContain('non_diegetic_music:\nN/A');
    // 归一后不得残留任何配乐词
    expect(/score|soundtrack|strings|piano|cello/i.test(
      out.text.slice(out.text.indexOf('non_diegetic_music:')),
    )).toBe(false);
  });

  it('①b 配乐段为空 → 归一为 N/A(用户报的那一形态)', () => {
    const out = normalizeAndCheckH3Audio(
      mk('The creaking of the old wooden door and faint wind outside fill the room.', '  \n'),
    );
    expect(out.musicNormalized).toBe(true);
    expect(out.text).toContain('non_diegetic_music:\nN/A');
  });

  it('② 尾声与 N/A 无空行紧邻 → 归一后仍判对(正确稿放行 / 违规稿被归一)', () => {
    const epilogue = 'The video maintains a consistent visual style throughout.';
    const out = normalizeAndCheckH3Audio(
      mk(
        'No background music is present, only the creak of the old door and wind outside.',
        `N/A\n${epilogue}`,
      ),
    );
    // 归一后 music 段恰为 N/A → 与 soundscape 的「无背景音乐」不冲突 → 放行
    expect(out.invalid).toBeNull();
    expect(out.text).toContain('non_diegetic_music:\nN/A');
    // 正确稿在归一后不应被判「配乐语义冲突」
    const inspected = inspectH3OutputQuality({
      mode: 'REF2V',
      text: out.text,
      dialogue: [],
      pictureCount: 1,
    });
    expect(inspected.invalid).toBeNull();
    expect(inspected.metrics.musicContradictionCount).toBe(0);
  });

  it('③ 否定式环境音(明确写了没有环境音)→ 必须拒', () => {
    for (const ss of [
      'The room is quiet; no footsteps, no wind, no voices, only silence.',
      'An empty hall; no crowd, no murmur, no echo.',
    ]) {
      const out = normalizeAndCheckH3Audio(mk(ss, 'N/A'));
      expect(out.invalid).toContain('缺少实质环境音');
    }
  });

  it('③b 否定式只剔除被否定的那个声源,同句其它声源仍算数(防误拒真实产物)', () => {
    // 真实 official 产物形态:整句含 "devoid of any background music",
    // 但前半句有大量具体声源 —— 不能因否定词把整句丢掉
    const ss =
      'The soundscape features the ambient whistling of the night wind, rustling leaves, ' +
      'rapid footsteps on stone, the crisp snap and flutter of paper, and the rustling of ' +
      'heavy cloth, devoid of any background music.';
    const out = normalizeAndCheckH3Audio(mk(ss, 'N/A'));
    expect(out.invalid).toBeNull();
  });

  it('④ 词表漏词形态(hiss/grunt/rattling/screech/traffic/voiceover)→ 必须放行', () => {
    const real = [
      'Warm indoor room tone continues under faint outdoor noon ambience. Soft paper shifts ' +
        "as her finger leaves the confession document, and Han Dapao's short nasal grunt cuts " +
        'through the quiet. Clothing and slight body movement create subtle fabric sounds.',
      'A quiet, warm indoor room tone continues beneath the scene, with the soft short "哧" ' +
        'hiss of the oil bottle nozzle in Shot 1 and the faint sound of the bottle being shaken.',
      'The sharp rattling of wooden dice and a crisp whistling fill the air.',
      'A sharp screech of a wooden chair dragging across the floor.',
      'The scene features naturalistic interior ambience, including the muffled sound of ' +
        'street traffic through the window and the distinct, slightly persistent vibration ' +
        'of the phone on the glass coffee table.',
      'A tense and quiet atmosphere with subtle room tone and the prominent, slow, imposing ' +
        'voiceover of the older man.',
    ];
    for (const ss of real) {
      const out = normalizeAndCheckH3Audio(mk(ss, 'N/A'));
      expect(out.invalid).toBeNull();
    }
  });

  it('④c 否定词必须带词边界:含 no/not 的普通词不能触发否定剔除', () => {
    // 回归:否定式正则若缺 \b,"Casi**no** ambience with **clinking** chips" 里的 "no"
    // 会被当成否定词,把后面的 clinking 一起剔掉 → 误拒一条合格产物。
    const real = [
      'Casino ambience with clinking chips.',
      'Another rustle of dry leaves crosses the courtyard.',
      'The motion of the curtain cannot be seen, but the rustle is audible.',
      'The notion of silence is broken by the clink of coins.',
    ];
    for (const ss of real) {
      const out = normalizeAndCheckH3Audio(mk(ss, 'N/A'));
      expect(out.invalid).toBeNull();
    }
  });

  it('④b 纯场景描述(无任何声源)→ 必须拒', () => {
    for (const ss of [
      'A cinematic scene featuring a human figure.',
      'A crystal vase on a table.',
      'The camera pans across a tapestry.',
    ]) {
      const out = normalizeAndCheckH3Audio(mk(ss, 'N/A'));
      expect(out.invalid).toContain('缺少实质环境音');
    }
  });

  it('装饰型段头也能取到段(与自愈器口径一致,防误拒 + 防报错误导)', () => {
    const decorated = [
      'subject_definitions:',
      '<Subject 1> is the visible person.',
      'summary:',
      '[reference generation] A test scene.',
      'retention_analysis:',
      '<Subject 1>: fully_preserved.',
      'detailed_description:',
      '[Shot 1] A figure stands in the doorway.',
      '### **overall_soundscape:**',
      'The creaking of the old wooden door and faint wind outside fill the room.',
      '### **non_diegetic_music:**',
      'N/A',
    ].join('\n');
    const out = normalizeAndCheckH3Audio(decorated);
    expect(out.invalid).toBeNull();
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

  it('画外音与可见说话者共用同一 (Sx) 时必须拒收(真代说)', () => {
    // (S1) 是 <Subject 2> 的可见发声编号;画外音若也用 (S1) ⇒ 画面里会张错嘴
    const bad = VALID_CASINO_DETAILED.replace(
      "An unseen dealer voice (S5) announces in an off-screen voiceover",
      "An unseen dealer voice (S1) announces in an off-screen voiceover",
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
      'Casino ambience continues throughout the video, with chips clinking and the murmur of the crowd.',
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
      'Casino ambience continues throughout the video, with the clink of chips and the murmur of the crowd.',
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


/**
 * 源文可溯口播回归(2026-11-13 stable 片段13「我不是时候」)
 *
 * 现场:片段13 的剧本分解把分镜1 的两句台词写成散文(「说晚上饭局改八点」+
 * 「「嗯」了一声」)且 shot.dialogue 留空,只有分镜2/3 用了 {} 花括号。
 * H3 skill 规范要求「所有口播写进 <d>」,模型照做后输出 5 条 <d>,
 * 而锁定清单只有 3 条 → 质量门判「输出含未锁定/续写台词 <d>(禁止新增语音)」,
 * 连续重试 3 次全失败(11:19 ~ 11:32)。
 *
 * 本组用例回放该次真实模型输出:开启源文可溯后必须放行,真幻觉仍必须拒收。
 */
describe('h3-output-quality 源文可溯口播(2026-11-13 片段13 回放)', () => {
  /** 送进 skill 的原始提示词节选(分镜1 台词写成散文,分镜2/3 用花括号) */
  const SOURCE = [
    '- 李莉莉（女）：22岁；面部五官全程锁定 <Picture 4>，穿衣造型严格遵守 <Picture 1>。',
    '- 吴曼妮（女）：38岁；面部五官全程锁定 <Picture 5>，穿衣造型严格遵守 <Picture 2>。',
    '- 罗大鹏（男）：40岁；面部五官全程锁定 <Picture 6>，穿衣造型严格遵守 <Picture 3>。',
    '- 场景：参考 <Picture 7>（罗大鹏家客厅）。',
    '【分镜1 | 4s】中景，固定运镜，罗大鹏-正装照接过来笑了笑，说晚上饭局改八点，' +
      '吴曼妮-诱惑秘书装照「嗯」了一声，侧头看见李莉莉-出行便装照，点头算是招呼，保持面部特征稳定一致',
    '【分镜2 | 6s】中近景，语气客气地吴曼妮说{李小姐来了，那我先走了。}（音量适中，语调公事公办），' +
      '声音淡淡{我来的不是时候。}（尾音压得低），保持面部特征稳定一致',
    '【分镜3 | 5s】中近景，只低声罗大鹏说{莉莉，东西先放门口吧。}（音量平），保持面部特征稳定一致',
  ].join('\n');

  /** 真实模型输出(2026-11-13 11:22:53 deepseek-v4-pro)的 detailed_description 段 */
  const MODEL_DETAILED = [
    '[Shot 1] <Subject 3>, Luo Dapeng, the 40-year-old man whose facial features are locked to <Picture 6>,',
    'accepts the tea, smiles, and says <d>[Chinese] 晚上饭局改八点。</d>',
    '<Subject 2>, Wu Manni, whose facial features are locked to <Picture 5>, responds with a brief tone: <d>[Chinese] 嗯。</d>',
    'She then turns her head and sees <Subject 1>, Li Lili, whose facial features are locked to <Picture 4>.',
    '[Shot 2] <Subject 2>, Wu Manni, looks at <Subject 1> and says <d>[Chinese] 李小姐来了，那我先走了。</d>',
    '<Subject 1>, Li Lili, now speaks <d>[Chinese] 我来的不是时候。</d>',
    '[Shot 3] <Subject 3>, Luo Dapeng, does not look at <Subject 1> and says <d>[Chinese] 莉莉，东西先放门口吧。</d>',
  ].join(' ');

  const DIALOGUE: OpenH3DialogueLine[] = [
    { text: '李小姐来了，那我先走了。', language: 'Chinese' },
    { text: '我来的不是时候。', language: 'Chinese' },
    { text: '莉莉，东西先放门口吧。', language: 'Chinese' },
  ];

  const build = (detailed: string) =>
    [
      'subject_definitions:',
      '<Subject 1> is Li Lili, whose facial features are locked to <Picture 4>.',
      '<Subject 2> is Wu Manni, whose facial features are locked to <Picture 5>.',
      '<Subject 3> is Luo Dapeng, whose facial features are locked to <Picture 6>.',
      'summary:',
      '[reference generation] A scene in Luo Dapeng living room.',
      'retention_analysis:',
      '<Subject 1>: fully_preserved. <Subject 2>: fully_preserved. <Subject 3>: fully_preserved.',
      'detailed_description:',
      detailed,
      'overall_soundscape:',
      'Room tone with the clink of a teacup.',
      'non_diegetic_music:',
      'N/A',
    ].join('\n');

  it('旧口径(不传 groundedSpeech)复现现场失败:3 句锁定 + 2 条散文台词被判新增语音', () => {
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: build(MODEL_DETAILED),
      dialogue: DIALOGUE,
      pictureCount: 7,
    });
    expect(result.invalid).toContain('未锁定/续写台词');
    expect(result.metrics).toMatchObject({
      lockedCount: 3,
      verbatimCount: 3,
      missingCount: 0,
      duplicateCount: 0,
      unlockedCount: 2,
    });
  });

  it('开启源文可溯:散文写就的两条台词放行,整稿通过', () => {
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: build(MODEL_DETAILED),
      dialogue: DIALOGUE,
      pictureCount: 7,
      groundedSpeech: extractGroundedSpeech(SOURCE),
    });
    expect(result.invalid).toBeNull();
    expect(result.metrics).toMatchObject({
      lockedCount: 3,
      verbatimCount: 3,
      missingCount: 0,
      duplicateCount: 0,
      unlockedCount: 0,
      groundedCount: 2,
    });
  });

  it('真幻觉(源文没有的台词)即便开启源文可溯仍必须拒收', () => {
    const hallucinated = MODEL_DETAILED.replace(
      '</d>',
      '</d><d>[Chinese] 你们先坐，我马上回来。</d>',
    );
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: build(hallucinated),
      dialogue: DIALOGUE,
      pictureCount: 7,
      groundedSpeech: extractGroundedSpeech(SOURCE),
    });
    expect(result.invalid).toContain('未锁定/续写台词');
    expect(result.metrics.unlockedCount).toBe(1);
    expect(result.metrics.groundedCount).toBe(2);
  });

  it('说话人前缀必须来自源文:源文没有的前缀不能借剥前缀夹带内容', () => {
    const injected = MODEL_DETAILED.replace(
      '<d>[Chinese] 晚上饭局改八点。</d>',
      '<d>[Chinese] 我爱你：晚上饭局改八点。</d>',
    );
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: build(injected),
      dialogue: DIALOGUE,
      pictureCount: 7,
      groundedSpeech: extractGroundedSpeech(SOURCE),
    });
    expect(result.invalid).toContain('未锁定/续写台词');
    expect(result.metrics.groundedCount).toBe(1); // 只有「嗯」那条可溯源
  });

  it('说话人前缀来自源文时按剥前缀后的文本比对(模型把说话人写进 <d> 内的兼容形态)', () => {
    const withSpeaker = MODEL_DETAILED.replace(
      '<d>[Chinese] 晚上饭局改八点。</d>',
      '<d>[Chinese] 罗大鹏：晚上饭局改八点。</d>',
    );
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: build(withSpeaker),
      dialogue: DIALOGUE,
      pictureCount: 7,
      groundedSpeech: extractGroundedSpeech(SOURCE),
    });
    expect(result.invalid).toBeNull();
    expect(result.metrics.groundedCount).toBe(2);
  });

  it('锁定台词被改词仍必须拒收(源文可溯不放宽逐字校验)', () => {
    const changed = MODEL_DETAILED.replace('我来的不是时候。', '我不是来得时候。');
    const result = inspectH3OutputQuality({
      mode: 'REF2V',
      text: build(changed),
      dialogue: DIALOGUE,
      pictureCount: 7,
      groundedSpeech: extractGroundedSpeech(SOURCE),
    });
    expect(result.invalid).toContain('锁定台词未逐字');
  });
});

/**
 * 源文可溯口播的形态覆盖(2026-11-13 独立复核后补齐)
 *
 * 复核发现初版只覆盖「单小句 + 带说话动词」一种形态,以下三种仍会被误杀:
 * ① 散文台词内部带标点(「说A，B」)—— 区域被标点截断;
 * ② 「角色名:台词」写法(剧本标准写法)—— 三类抽取都覆盖不到;
 * ③ 同一条口播被模型写两遍 —— 初版走 grounded 分支后没有任何重复检测。
 */
describe('h3-output-quality 源文可溯口播的形态覆盖(2026-11-13 复核补齐)', () => {
  const build = (detailed: string) =>
    [
      'subject_definitions:',
      '<Subject 1> is Luo Dapeng.',
      'summary:',
      '[reference generation] A scene.',
      'retention_analysis:',
      '<Subject 1>: fully_preserved.',
      'detailed_description:',
      detailed,
      'overall_soundscape:',
      'Room tone continues throughout, with the faint creak of the old wooden door and fabric rustling.',
      'non_diegetic_music:',
      'N/A',
    ].join('\n');

  const gate = (source: string, detailed: string) =>
    inspectH3OutputQuality({
      mode: 'REF2V',
      text: build(detailed),
      dialogue: [],
      pictureCount: 3,
      groundedSpeech: extractGroundedSpeech(source),
    });

  it('散文台词内部带逗号:整句一条 <d> 必须放行', () => {
    const source =
      '【分镜1 | 5s】中景，罗大鹏-正装照接过来笑了笑，说晚上饭局改八点，李总在那头等你，保持面部特征稳定一致';
    const res = gate(source, '[Shot 1] <Subject 1> says <d>[Chinese] 晚上饭局改八点，李总在那头等你。</d>');
    expect(res.invalid).toBeNull();
    expect(res.metrics.groundedCount).toBe(1);
  });

  it('散文台词内部带逗号:模型拆成两条 <d> 也必须放行', () => {
    const source =
      '【分镜1 | 5s】中景，罗大鹏-正装照接过来笑了笑，说晚上饭局改八点，李总在那头等你，保持面部特征稳定一致';
    const res = gate(
      source,
      '[Shot 1] <Subject 1> says <d>[Chinese] 晚上饭局改八点</d><d>[Chinese] 李总在那头等你。</d>',
    );
    expect(res.invalid).toBeNull();
    expect(res.metrics.groundedCount).toBe(2);
  });

  it('「角色名:台词」写法必须放行', () => {
    const source = '【分镜1 | 5s】中景，罗大鹏-正装照：晚上饭局改八点，保持面部特征稳定一致';
    const res = gate(source, '[Shot 1] <Subject 1> says <d>[Chinese] 晚上饭局改八点。</d>');
    expect(res.invalid).toBeNull();
    expect(res.metrics.groundedCount).toBe(1);
  });

  it('同一条可溯源口播被写两遍必须拒收(重复检测不能因 grounded 分支而失效)', () => {
    const source = '【分镜1 | 5s】中景，吴曼妮-诱惑秘书装照「嗯」了一声';
    const res = gate(
      source,
      '[Shot 1] <Subject 1> says <d>[Chinese] 嗯。</d><d>[Chinese] 嗯。</d>',
    );
    expect(res.invalid).toContain('未锁定/续写台词');
    expect(res.metrics.groundedCount).toBe(1);
  });

  it('碎片(「晚上」)不能冒充整句口播放行', () => {
    const source = '【分镜1 | 5s】中景，罗大鹏说晚上饭局改八点，保持面部特征稳定一致';
    const res = gate(source, '[Shot 1] <Subject 1> says <d>[Chinese] 晚上</d>');
    expect(res.invalid).toContain('未锁定/续写台词');
  });
});

/**
 * 画外音误杀回归(2026-11-14 stable 片段3A / 片段14)
 *
 * 现场:片段3A 的「别怕,我在。」(可见角色李艾艾对担架上的妹妹说)与片段14 的
 * 「张叔,茜茜的事我们早说清楚了」(可见角色朝门外喊)都被画外音检测误判成 outside_door,
 * 质量门据此要求「in an off-screen voiceover」固定句式 + 全员闭嘴声明 + 声源路由,
 * 而模型照实写可见角色台词 → 整片段连续重试十几次全失败(stable 当天 6 个片段栽在这)。
 *
 * 两条根因:
 * ① 检测器:分镜之间只有空格没有句号,240 字窗口把**前一句台词的语境**带进当前句,
 *    前一分镜的「门外传来…」信号污染了当前可见台词的判定;
 * ② 质量门:只认一个固定英文短语与固定 (Sx) 编号规则,模型写的等价写法全被判缺项。
 */
describe('h3-output-quality 画外音误杀回归(2026-11-14 stable)', () => {
  const makeVoiceText = (
    detailed: string,
    soundscape = 'Quiet room tone continues throughout, with the soft hum of a fluorescent light.',
  ) =>
    [
      'subject_definitions:',
      '<Subject 1> is Li Aiai, the young pregnant woman.',
      'summary:',
      '[reference generation] A scene at a doorway.',
      'retention_analysis:',
      '<Subject 1>: fully_preserved.',
      'detailed_description:',
      detailed,
      'overall_soundscape:',
      soundscape,
      'non_diegetic_music:',
      'N/A',
    ].join('\n');

  it('可见角色台词紧跟前一分镜的「门外传来」时,不得误判为画外音', () => {
    // 源文:分镜之间只有空格(无句号),前一分镜后景里的「门外走廊」+ 上一句的「声音哽咽」
    // 正好落在检测器的 240 字窗口内 —— 旧口径会把可见台词判成 outside_door
    const src =
      '【分镜2 | 5s】中近景，固定运镜，李莉莉回头找李艾艾，一串眼泪掉下来，' +
      '她看着姐姐，嘴唇颤抖着李莉莉说{姐……我真没想杀人……}（声音哽咽，断断续续），' +
      '手铐在她手腕上轻轻晃动，后景：门外走廊的警灯红光与担架轮廓，保持面部特征稳定一致 ' +
      '【分镜3 | 6s】近景，推近运镜，李艾艾被护士扶着躺上担架，她偏过头看向李莉莉，' +
      '眉心从紧锁慢慢松开，嘴角极轻地向上弯了一下，又咽下去，说{别怕，我在。}（声音很轻，但稳住了尾音），' +
      '她的眼睛始终锁在李莉莉脸上，保持面部特征稳定一致';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue).toHaveLength(2);
    expect(out.dialogue.every((d) => !d.voiceover)).toBe(true);
  });

  it('可见角色「朝门外喊」不得被前一句的「门外传来」污染成画外音', () => {
    const src =
      '【分镜2 | 8s】中近景，固定运镜，门外传来张爱国的吼声{李艾艾！开门！再不开我卸了你这扇门！}' +
      '（声音大而凶，整扇门都在跟着震），李艾艾站起来，腿有点软，扶住沙发背，嘴唇发白，' +
      '朝门外喊{张叔，茜茜的事我们早说清楚了，您别这样上门闹。}（声音发颤却努力抬高）';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue).toHaveLength(2);
    // 第 1 句是真画外音(门外传来),第 2 句是可见角色 → 只有第 1 句带 voiceover
    expect(out.dialogue[0].voiceover?.source).toBe('outside_door');
    expect(out.dialogue[1].voiceover).toBeUndefined();
  });

  it('上一分镜的画外音不得污染下一分镜「小声叫了一句」的可见台词', () => {
    // 源文:分镜2 是内心画外音,分镜3 是苏杰进屋小声叫「曼曼?」(可见角色)
    // 动词表漏「叫」+ 句界不含【分镜N】⇒ 旧口径把可见台词判成画外音 → 门要求 off-screen 格式
    const src =
      '【分镜2 | 5s】中近景，推运镜，冯曼曼眼睫半垂，画外音从冯曼曼心里浮起来' +
      '{她的声音，会从这条语音里爬出来。}（声音低而缓），门外苏杰的脚步声近了，保持面部特征稳定一致 ' +
      '【分镜3 | 5s】近景，固定运镜，苏杰推门进来，轻手轻脚躺回床上，小声叫了一句{曼曼？}' +
      '（声音很轻，几乎只有气音），冯曼曼没应，眼睛睁着，保持面部特征稳定一致';
    const out = extractOpenH3Dialogue(src);
    expect(out.dialogue).toHaveLength(2);
    // 第 1 句是画外音(源文明写「画外音从心里浮起来」),第 2 句是可见角色 → 只有第 1 句带 voiceover
    expect(out.dialogue[0].voiceover?.source).toBe('narration');
    expect(out.dialogue[1].voiceover).toBeUndefined();
  });

  it('全员闭嘴声明写成「No other visible character\'s lips move」也算合规(语义判据)', () => {
    const dialogue: OpenH3DialogueLine[] = [
      { text: '他们走了。', language: 'Chinese', voiceover: { source: 'narration', cue: '画外音' } },
    ];
    const text = makeVoiceText(
      '[Shot 1] An unseen voice (S3) says in an off-screen voiceover: <d>[Chinese] 他们走了。</d> ' +
        "No other visible character's lips move; the voice is heard only inside the room.",
      'A low murmur of a non-diegetic inner voice inside the room.',
    );
    const result = inspectH3OutputQuality({ mode: 'REF2V', text, dialogue, pictureCount: 2 });
    expect(result.invalid).toBeNull();
  });

  it('模型用等价句式(an unseen … voice shouts from outside the door)时通过', () => {
    const dialogue: OpenH3DialogueLine[] = [
      { text: '李艾艾！开门！', language: 'Chinese', voiceover: { source: 'outside_door', cue: '门外传来' } },
    ];
    const text = makeVoiceText(
      '[Shot 1] From outside the door, an unseen deep, rasping male voice (S4) with loud volume ' +
        'shouts from outside the door through the hallway, making the whole door shake: ' +
        '<d>[Chinese] 李艾艾！开门！</d> ' +
        "No visible character's lips move; every on-screen character keeps their lips completely closed. " +
        'The voice seems to come from outside the door through the seam and hallway.',
      "张爱国's furious male roar booms from outside the front door while the room stays hushed.",
    );
    const result = inspectH3OutputQuality({ mode: 'REF2V', text, dialogue, pictureCount: 2 });
    expect(result.invalid).toBeNull();
    expect(result.metrics.voiceoverInvalidCount).toBe(0);
  });

  it('画外音角色自带 Subject(只闻其声)时可沿用其 Subject 编号', () => {
    const dialogue: OpenH3DialogueLine[] = [
      { text: '李艾艾！开门！', language: 'Chinese', voiceover: { source: 'outside_door', cue: '门外传来' } },
    ];
    const text = [
      'subject_definitions:',
      '<Subject 1> is Li Aiai, the visible young woman.',
      '<Subject 3> is 张爱国, the man who remains outside the front door and is heard only as an off-screen voice.',
      'summary:',
      '[reference generation] A scene at a doorway.',
      'retention_analysis:',
      '<Subject 1>: fully_preserved.',
      'detailed_description:',
      '[Shot 1] An unseen male voice (S3) shouts from outside the door: <d>[Chinese] 李艾艾！开门！</d> ' +
        "No visible character's lips move; every on-screen character keeps their lips completely closed.",
      'overall_soundscape:',
      "张爱国's furious male roar booms from outside the front door.",
      'non_diegetic_music:',
      'N/A',
    ].join('\n');
    const result = inspectH3OutputQuality({ mode: 'REF2V', text, dialogue, pictureCount: 2 });
    expect(result.invalid).toBeNull();
  });
});
