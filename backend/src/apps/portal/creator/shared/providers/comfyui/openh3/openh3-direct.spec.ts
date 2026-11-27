/**
 * openh3-direct 单元测试(2026-10-29)
 * 覆盖:多模态消息组装(图+note+原始提示词)/ 输出校验(台词逐字/幻觉媒体/图片越界)。
 */
import {
  buildOpenH3DirectMessages,
  toOpenAIMessages,
  validateOpenH3DirectOutput,
  inspectOpenH3DirectOutput,
} from './openh3-direct';

describe('buildOpenH3DirectMessages(多模态消息组装)', () => {
  const OPTS = {
    mode: 'REF2V' as const,
    duration: 15,
    ratio: '9:16',
    prompt: '原始提示词全文{台词。}',
    imageUrls: ['http://oss/a.png', 'http://oss/b.png'],
    imageRoles: ['reference_image', 'reference_image'],
    notes: ['与 <Picture 2> 同属角色「甲」的同一人物', undefined] as Array<
      string | undefined
    >,
  };

  it('system 含参考清单与 note,user 为图文交错 content', () => {
    const { system, user } = buildOpenH3DirectMessages(OPTS);
    expect(system).toContain('<Picture 1>');
    expect(system).toContain('绑定说明:与 <Picture 2> 同属角色');
    expect(Array.isArray(user)).toBe(true);
    const parts = user as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    // 头部说明 + (图1 文本+图1 本体)+(图2 文本+图2 本体)+ 任务文本
    const images = parts.filter((p) => p.type === 'image_url');
    expect(images).toHaveLength(2);
    expect(images[0].image_url!.url).toBe('http://oss/a.png');
    const taskPart = parts[parts.length - 1] as { type: string; text: string };
    expect(taskPart.text).toContain('原始提示词全文{台词。}');
    expect(taskPart.text).toContain('不要任何解释');
  });

  it('无参考图:无 image_url 部分,清单为占位', () => {
    const { system, user } = buildOpenH3DirectMessages({
      ...OPTS,
      imageUrls: [],
      imageRoles: [],
      notes: [],
    });
    const parts = user as Array<{ type: string }>;
    expect(parts.some((p) => p.type === 'image_url')).toBe(false);
    expect(system).toContain('(无参考媒体)');
  });

  it('system 附带 direct 语义护栏,skill 原始模板零变化', () => {
    const { system } = buildOpenH3DirectMessages(OPTS);
    expect(system).toContain('Subject 与 speaker 是两套编号');
    expect(system).toContain('(S5)');
    expect(system).toContain('点数已经可见');
  });

  it('角色→参考图硬绑定块注入 system 与 user(面部/服装分工不可错位)', () => {
    const prompt = [
      '- 荷一官（男）：专属面部五官长相全程锁定完美复树 <Picture 4>；穿衣穿搭造型、装束样式严格遵守 <Picture 1>。',
      '- 林一宸（男）：专属面部五官长相全程锁定完美复树 <Picture 5>；穿衣穿搭造型、装束样式严格遵守 <Picture 2>。',
    ].join('\n');
    const { system, user } = buildOpenH3DirectMessages({
      ...OPTS,
      prompt,
      // 参考图数量需覆盖提示词里的编号(Picture 1~5),否则越界编号会被剔除
      imageUrls: [
        'http://oss/a.png',
        'http://oss/b.png',
        'http://oss/c.png',
        'http://oss/d.png',
        'http://oss/e.png',
      ],
      imageRoles: [
        'reference_image',
        'reference_image',
        'reference_image',
        'reference_image',
        'reference_image',
      ],
    });
    // system(规则位)与 user(近因位)各一份
    expect(system).toContain('【角色参考图绑定');
    expect(system).toContain('荷一官: 面部/五官=<Picture 4>;服装/造型/发型=<Picture 1>');
    const parts = user as Array<{ type: string; text?: string }>;
    const bindingPart = parts.find((p) => p.text?.includes('【角色参考图绑定'));
    expect(bindingPart).toBeDefined();
    expect(bindingPart!.text).toContain('林一宸: 面部/五官=<Picture 5>');
    // 绑定块必须排在【原始提示词】之前(近因位)
    const bindingIdx = parts.findIndex((p) => p.text?.includes('【角色参考图绑定'));
    const taskIdx = parts.findIndex((p) => p.text?.includes('【原始提示词】'));
    expect(bindingIdx).toBeGreaterThanOrEqual(0);
    expect(bindingIdx).toBeLessThan(taskIdx);
  });

  it('源提示词解析不出角色 → 不注入绑定块(零影响)', () => {
    const { system, user } = buildOpenH3DirectMessages({
      ...OPTS,
      prompt: '一个没有角色定义行的提示词',
    });
    expect(system).not.toContain('【角色参考图绑定');
    const parts = user as Array<{ type: string; text?: string }>;
    expect(parts.some((p) => p.text?.includes('【角色参考图绑定'))).toBe(false);
  });

  it('sourcePrompt 透传后启用语义质量门,缺省时兼容旧行为', () => {
    const text = [
      'subject_definitions:',
      '<Subject 1> is the environment of the modern Macau casino in <Picture 7>.',
      '<Subject 2> is the character He Yiguan (荷一官), whose face follows <Picture 4>.',
      'summary:',
      '[reference generation] A poker game.',
      'retention_analysis:',
      '<Subject 1>: fully_preserved. <Subject 2>: fully_preserved.',
      'detailed_description:',
      'The target video is bright and high-saturation.',
      '[Shot 1] He Yiguan (S1) says <d>[Chinese] 跟。</d>',
      'overall_soundscape:',
      'Room tone continues throughout the video, with the distant hum of the air conditioner and faint traffic noise.',
      'non_diegetic_music:',
      'N/A',
    ].join('\n');
    const dialogue = [{ text: '跟。', language: 'Chinese' }];
    const sourcePrompt =
      '【分镜1】荷一官跟注,画面明亮高饱和。';
    expect(
      validateOpenH3DirectOutput('REF2V', text, dialogue, 7, sourcePrompt),
    ).toContain('角色 Subject 绑定错误');
    expect(
      validateOpenH3DirectOutput('REF2V', text, dialogue, 7),
    ).toBeNull();
  });

  it('toOpenAIMessages:system 在前 user 在后', () => {
    const msgs = toOpenAIMessages('SYS', [{ type: 'text', text: 'U' }]) as Array<{
      role: string;
    }>;
    expect(msgs[0]).toEqual({ role: 'system', content: 'SYS' });
    expect(msgs[1].role).toBe('user');
  });
});

describe('validateOpenH3DirectOutput(输出校验)', () => {
  const DIALOGUE = [
    { text: '最后一张，红桃K。', language: 'Chinese' },
    { text: '梭哈，敢跟吗？', language: 'Chinese' },
  ];
  const BASE_OK = [
    'subject_definitions:',
    '<Subject 1> is the person in <Picture 1>, with white shirt.',
    'summary:',
    '[reference generation] The target video shows <Subject 1>.',
    'retention_analysis:',
    '<Subject 1> (appears in [Shot 1]): fully_preserved.',
    'detailed_description:',
    '[Shot 1] <Subject 1> says <d>[Chinese] 最后一张，红桃K。</d> and <d>[Chinese] 梭哈，敢跟吗？</d>',
    'overall_soundscape:',
    'Room tone continues throughout the video, with the distant hum of the air conditioner and faint traffic noise.',
    'non_diegetic_music:',
    'N/A',
  ].join('\n');

  it('合法输出通过', () => {
    expect(validateOpenH3DirectOutput('REF2V', BASE_OK, DIALOGUE, 2)).toBeNull();
  });

  it('台词外加引号装饰容忍( verbatim 口径不含引号)', () => {
    const quoted = BASE_OK.replace(
      '<d>[Chinese] 梭哈，敢跟吗？</d>',
      '<d>[Chinese] "梭哈，敢跟吗？"</d>',
    );
    expect(validateOpenH3DirectOutput('REF2V', quoted, DIALOGUE, 2)).toBeNull();
  });

  it('台词缺失 → 失败', () => {
    const missing = BASE_OK.replace(' and <d>[Chinese] 梭哈，敢跟吗？</d>', '');
    expect(validateOpenH3DirectOutput('REF2V', missing, DIALOGUE, 2)).toContain(
      '锁定台词未逐字出现',
    );
  });

  it('<Video N> 幻觉引用 → 失败', () => {
    const phantom = BASE_OK.replace('<Subject 1>.', '<Video 1>.');
    expect(validateOpenH3DirectOutput('REF2V', phantom, DIALOGUE, 2)).toContain(
      '幻觉引用',
    );
  });

  it('越界 <Picture N> → 失败', () => {
    const out = BASE_OK + '\n<Subject 9> is the person in <Picture 9>.';
    expect(validateOpenH3DirectOutput('REF2V', out, DIALOGUE, 2)).toContain(
      '越界 <Picture 9>',
    );
  });

  it('缺必备段 → 失败(与 skill 同级校验)', () => {
    const noSummary = BASE_OK.replace('summary:', 'sum_hidden:');
    expect(
      validateOpenH3DirectOutput('REF2V', noSummary, DIALOGUE, 2),
    ).toContain('缺少必备字段');
  });

  it('相同文案按出现次数消费:一句不足、两句通过、三句重复', () => {
    const repeated = [
      { text: '相同台词。', language: 'Chinese' },
      { text: '相同台词。', language: 'Chinese' },
    ];
    const original = '<d>[Chinese] 最后一张，红桃K。</d> and <d>[Chinese] 梭哈，敢跟吗？</d>';
    const withCount = (count: number) =>
      BASE_OK.replace(
        original,
        Array.from({ length: count }, () => '<d>[Chinese] 相同台词。</d>').join(' '),
      );

    expect(validateOpenH3DirectOutput('REF2V', withCount(1), repeated, 2)).toContain(
      '锁定台词未逐字出现',
    );
    expect(validateOpenH3DirectOutput('REF2V', withCount(2), repeated, 2)).toBeNull();
    expect(validateOpenH3DirectOutput('REF2V', withCount(3), repeated, 2)).toContain(
      '重复出现',
    );
    expect(inspectOpenH3DirectOutput('REF2V', withCount(3), repeated, 2).metrics).toEqual({
      lockedCount: 2,
      verbatimCount: 2,
      missingCount: 0,
      duplicateCount: 1,
      markerLeakCount: 0,
      unlockedCount: 0,
      groundedCount: 0,
      malformedDialogueTagCount: 0,
      bareLanguageTagCount: 0,
      voiceoverCount: 0,
      voiceoverInvalidCount: 0,
      musicContradictionCount: 0,
      subjectInvalidCount: 0,
      speakerInvalidCount: 0,
      semanticInvalidCount: 0,
      semanticSkipCount: 0,
      pictureBindingInvalidCount: 0,
      cardFactInvalidCount: 0,
      aliasSubjectCount: 0,
      subjectTagMissingCount: 0,
      aliasSkipCount: 0,
    });
  });

  it('语言必须匹配 canonical 标签,错误语言不能靠相同文案通过', () => {
    const wrong = BASE_OK.replace(
      '<d>[Chinese] 最后一张，红桃K。</d>',
      '<d>[English] 最后一张，红桃K。</d>',
    );
    expect(validateOpenH3DirectOutput('REF2V', wrong, DIALOGUE, 2)).toContain(
      '锁定台词未逐字出现',
    );
    const alias = BASE_OK.replace(
      '<d>[Chinese] 最后一张，红桃K。</d>',
      '<d>[中文] 最后一张，红桃K。</d>',
    );
    expect(validateOpenH3DirectOutput('REF2V', alias, DIALOGUE, 2)).toBeNull();
  });

  it('只容忍成对装饰引号,单侧引号拒绝', () => {
    const invalid = BASE_OK.replace(
      '<d>[Chinese] 梭哈，敢跟吗？</d>',
      '<d>[Chinese] "梭哈，敢跟吗？</d>',
    );
    expect(validateOpenH3DirectOutput('REF2V', invalid, DIALOGUE, 2)).toContain(
      '锁定台词未逐字出现',
    );
  });

  it('原始台词自身带成对引号时,逐字原样输出应通过', () => {
    const original = '<d>[Chinese] 最后一张，红桃K。</d> and <d>[Chinese] 梭哈，敢跟吗？</d>';
    const text = BASE_OK.replace(original, '<d>[Chinese] "你好。"</d>');
    const dialogue = [{ text: '"你好。"', language: 'Chinese' }];
    expect(validateOpenH3DirectOutput('REF2V', text, dialogue, 2)).toBeNull();
  });

  it('DIALOGUE 数字与字面量 N 都是编号泄漏;结构坏稿仍产出台词指标', () => {
    const leaked = `${BASE_OK}\n[DIALOGUE-1] [DIALOGUE-N]`;
    const inspection = inspectOpenH3DirectOutput('REF2V', leaked, DIALOGUE, 2);
    expect(inspection.invalid).toContain('编号泄漏');
    expect(inspection.metrics.markerLeakCount).toBe(2);

    const noSummary = BASE_OK.replace('summary:', 'sum_hidden:');
    const broken = inspectOpenH3DirectOutput('REF2V', noSummary, DIALOGUE, 2);
    expect(broken.invalid).toContain('缺少必备字段');
    expect(broken.metrics.lockedCount).toBe(2);
    expect(broken.metrics.verbatimCount).toBe(2);
  });
});
