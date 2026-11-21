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
    ).toBeNull();
  });
});
