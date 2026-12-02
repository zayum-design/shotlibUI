/**
 * h3-skill 系统提示词装配(厂商层)
 *
 * 覆盖两件事:
 * ① 角色音色保留护栏(overlay-voice-timbre.md)能按需追加到系统提示词末尾,且占位符被填充;
 * ② 不传护栏时提示词与改造前逐字一致(不传即零改动 —— direct 路径不受影响)。
 */
import {
  buildH3SkillSystemPrompt,
  validateH3SkillOutput,
  normalizeSkillVideoTags,
  VOICE_TIMBRE_OVERLAY_FILE,
} from './prompt-builder';

// 护栏文件的 H1 标题(模板里只是「另见文末《角色音色保留护栏》」的指引,不含本串)
const GUARD_MARK = '角色音色保留护栏(skill 后端补充规则';

describe('h3-skill 系统提示词装配', () => {
  it('skill 路径:追加音色护栏且在末尾(近因效应)', () => {
    const prompt = buildH3SkillSystemPrompt(
      'REF2V',
      8,
      '16:9',
      '<Picture 1> role=reference_image(参考图)',
      undefined,
      [VOICE_TIMBRE_OVERLAY_FILE],
    );
    expect(prompt).toContain(GUARD_MARK);
    // 护栏必须在画外音护栏之后(=提示词末尾),保证近因
    expect(prompt.indexOf(GUARD_MARK)).toBeGreaterThan(prompt.indexOf('画外音'));
    // 官方原文与既有护栏都还在(零回归)
    expect(prompt).toContain('integrated_multimodal_description');
    expect(prompt).toContain('subject_definitions');
    expect(prompt).toContain('in an off-screen voiceover');
    // 占位符全部被填充(护栏内的 {{MODE}} 也要替换)
    expect(prompt).not.toContain('{{MODE}}');
    expect(prompt).not.toContain('{{DURATION}}');
    expect(prompt).not.toContain('{{RATIO}}');
    expect(prompt).not.toContain('{{REFERENCE_LIST}}');
    expect(prompt).not.toContain('{{BASE_GUIDE}}');
    expect(prompt).not.toContain('{{REF_GUIDE}}');
    expect(prompt).toContain('当前改写模式:`REF2V`');
  });

  it('不传护栏时:提示词不含音色护栏(改动是 opt-in,direct 路径零影响)', () => {
    const prompt = buildH3SkillSystemPrompt('REF2V', 8, '16:9', '');
    expect(prompt).not.toContain(GUARD_MARK);
    expect(prompt).toContain('画外音');
  });

  it('direct 路径:既有专属护栏原样保留,且排在追加护栏之前', () => {
    const prompt = buildH3SkillSystemPrompt(
      'REF2V',
      8,
      '16:9',
      '',
      'overlay-direct-semantics.md',
      [VOICE_TIMBRE_OVERLAY_FILE],
    );
    expect(prompt).toContain('direct 语义一致性护栏');
    expect(prompt).toContain(GUARD_MARK);
    expect(prompt.indexOf('direct 语义一致性护栏')).toBeLessThan(
      prompt.indexOf(GUARD_MARK),
    );
  });

  it('模板硬性规则:音色已列入必须保留的语义', () => {
    const prompt = buildH3SkillSystemPrompt('T2V', 5, '', '');
    expect(prompt).toMatch(/必须保留用户原始提示词中的全部语义[\s\S]*音色/);
  });

  it('输出校验器:必备字段缺失即判无效(既有行为不变)', () => {
    expect(validateH3SkillOutput('REF2V', 'subject_definitions: x')).toContain(
      '缺少必备字段',
    );
    expect(
      validateH3SkillOutput(
        'REF2V',
        'subject_definitions: a\nsummary: b\nretention_analysis: c\ndetailed_description: d',
      ),
    ).toContain('overall_soundscape');
  });

  it('REF2V 必填六段(含音频两段)——缺任一段即判无效(2026-11-21 补齐)', () => {
    // 官方 REF2V 指南要求六段:subject_definitions / summary / retention_analysis /
    // detailed_description / overall_soundscape / non_diegetic_music。
    // 旧口径 REF2V 只查前 4 段(音频两段漏检),T2V/FL2V 却查了 —— 口径不对称,
    // 导致 REF2V(生产主力)的音频段缺失不会被拦。
    const full =
      'subject_definitions: a\nsummary: b\nretention_analysis: c\n' +
      'detailed_description: d\noverall_soundscape: e\nnon_diegetic_music: N/A';
    expect(validateH3SkillOutput('REF2V', full)).toBeNull();

    // 缺环境音段 → 拒
    expect(
      validateH3SkillOutput(
        'REF2V',
        'subject_definitions: a\nsummary: b\nretention_analysis: c\ndetailed_description: d\nnon_diegetic_music: N/A',
      ),
    ).toContain('overall_soundscape');

    // 缺配乐段 → 拒
    expect(
      validateH3SkillOutput(
        'REF2V',
        'subject_definitions: a\nsummary: b\nretention_analysis: c\ndetailed_description: d\noverall_soundscape: e',
      ),
    ).toContain('non_diegetic_music');
  });

  it('模板硬性规则:音频业务口径已写入(环境音必须有 + 禁 BGM)', () => {
    const prompt = buildH3SkillSystemPrompt('REF2V', 8, '16:9', '');
    expect(prompt).toContain('overall_soundscape');
    // 断言必须锁定**本项目口径的特征文本**,不能只断言 "non_diegetic_music...N/A"
    // (2026-11-22 复审 LOW-1:旧断言匹配到的是官方原文那条「无配乐写 N/A」,
    //  把本项目的音频口径整段删掉它照样通过 —— 无鉴别力)
    expect(prompt).toContain('一律写 `N/A`');
    expect(prompt).toContain('不得写成空段');
    expect(prompt).toContain('后期统一配轨');
    // 规则 5/6 合并后,不得再出现「有配乐就写 1~3 句配乐描述」这种许可式表述
    expect(prompt).not.toMatch(/1~3 句只描述配器/);
    expect(prompt).toMatch(/优先于上文官方指南中该段的写法与全部范例/);
  });

  it('模板硬性规则:skill 路径不提供视频参考,[视频N] 原样保留且禁输出 <Video N>(2026-12-01)', () => {
    const prompt = buildH3SkillSystemPrompt('REF2V', 8, '16:9', '');
    expect(prompt).toContain('不提供视频参考');
    expect(prompt).toContain('`[视频N]` 必须原样保留');
    expect(prompt).toContain('严禁输出 `<Video N>` 标签');
  });

  it('视频引用归一:模型幻觉输出的 <Video N> 转回 [视频N](2026-12-01)', () => {
    expect(normalizeSkillVideoTags('镜头延续<Video 1>,参考<Video 12>结束')).toBe(
      '镜头延续[视频1],参考[视频12]结束',
    );
    expect(normalizeSkillVideoTags('无视频引用')).toBe('无视频引用');
    expect(normalizeSkillVideoTags('')).toBe('');
  });
});
