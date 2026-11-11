/**
 * prompt-loader.acting.spec.ts — 片段生成提示词「表演/视线/节奏」单测
 *
 * 覆盖 2026-11-08「Step4 片段生成系统提示词优化」的关键行为：
 * 1. 对话视线锚定条款（A 对 B 说话、眼神却看着 C）—— 主模板/重生成模板/校验模板三处同源
 * 2. 微表情工程条款（部位库 + 强度分档 + 随台词变化）
 * 3. 按创作模式的秒数分配（drama/story/mood 三套节奏模板，互不相同）
 * 4. 校验/修改提示词按 creationMode 注入模式叠加层；未注入时条件块整体消失且不留占位符
 *
 * 注：共享模板（SHOT_LANGUAGE / modes/episode/*）走 dist 优先、src 回退，
 *     改完 src 需 rebuild（nest watch 会自动同步 dist）才能在本单测里看到新内容。
 */

import { PromptLoaderService } from './prompt-loader.service';
import { AIModelService } from '../ai-model.service';

const loader = new PromptLoaderService();
const service = new AIModelService(null as any, loader, null as any);

/** 视线锚定条款的锚点词（模板标题） */
const GAZE_MARKER = '对话视线锚定';
/** 微表情工程条款的锚点词 */
const MICRO_EXPR_MARKER = '微表情工程';
/** 按模式秒数分配的锚点词 */
const RHYTHM_MARKER = '时长秒数分配';

const baseOptions = {
  script: '测试剧本',
  characters: [{ id: 'c1', name: '程晨', description: '测试角色' }],
  scenes: [{ id: 's1', name: '林家客厅（深夜暖灯）' }],
};

describe('片段生成提示词：视线锚定 + 微表情工程', () => {
  it('整集生成提示词包含视线锚定与微表情工程条款', () => {
    const prompt = service.buildEpisodeGenerationPrompt('deepseek', {
      ...baseOptions,
    } as any);
    expect(prompt).toContain(GAZE_MARKER);
    expect(prompt).toContain(MICRO_EXPR_MARKER);
    // 共享镜头语言合同同源注入（即时创作等其它分镜入口同样受益）
    expect(prompt).toContain('对白镜头的人物视线契约');
    expect(prompt).toContain('微表情强度分级');
  });

  it('整集生成提示词包含按模式秒数分配条款', () => {
    const prompt = service.buildEpisodeGenerationPrompt('deepseek', {
      ...baseOptions,
    } as any);
    expect(prompt).toContain(RHYTHM_MARKER);
    // 差异化硬规则（等长 = AI 味）
    expect(prompt).toContain('秒数必须差异化');
  });

  it('单片段重生成提示词与整集同源（含视线锚定与微表情条款）', () => {
    const prompt = service.buildEpisodeShotsRegenerationPrompt('deepseek', {
      ...baseOptions,
      description: '一段描述',
      episodeIndex: 0,
    } as any);
    expect(prompt).toContain(GAZE_MARKER);
    // 重生成模板引用共享合同的「微表情强度分级」小节（单一事实源）
    expect(prompt).toContain('微表情强度分级');
  });

  it('渲染后不残留模板占位符', () => {
    const prompt = service.buildEpisodeGenerationPrompt('deepseek', {
      ...baseOptions,
    } as any);
    expect(prompt).not.toContain('{{');
    expect(prompt).not.toContain('}}');
  });
});

describe('创作模式叠加层：秒数分配模板差异化', () => {
  it('三种模式都提供秒数分配模板', () => {
    for (const mode of ['drama', 'story', 'mood']) {
      const overlay = loader.loadEpisodeModeOverlay(mode);
      expect(overlay).toContain(RHYTHM_MARKER);
      expect(overlay).toContain('秒数必须差异化');
    }
  });

  it('三种模式的秒数模板互不相同（不同模式 = 不同节奏）', () => {
    const drama = loader.loadEpisodeModeOverlay('drama');
    const story = loader.loadEpisodeModeOverlay('story');
    const mood = loader.loadEpisodeModeOverlay('mood');
    expect(drama).not.toBe(story);
    expect(story).not.toBe(mood);
    expect(drama).not.toBe(mood);
    // drama 快切（钩子镜短）/ story 允许慢（情感落点长）/ mood 峰值镜最长
    expect(drama).toContain('钩子/冲突开场');
    expect(story).toContain('氛围/处境铺垫');
    expect(mood).toContain('情绪峰值');
  });
});

describe('校验/修改提示词：按创作模式注入 + 新增审核维度', () => {
  const reviewOptions = {
    script: '测试剧本',
    episodes: [{ id: 'ep1', title: '片段1', shots: [] }],
    characters: [{ id: 'c1', name: '程晨' }],
  };

  it('不带 creationMode → 不注入模式叠加层、且不留占位符', () => {
    const { systemPrompt } = service.buildEpisodeReviewPrompt(
      'deepseek',
      'review',
      reviewOptions as any,
    );
    expect(systemPrompt).not.toContain('本项目创作模式');
    expect(systemPrompt).not.toContain('{{');
    expect(systemPrompt).not.toContain('}}');
  });

  it('带 creationMode → 注入模式叠加层，供按本模式节奏核对秒数', () => {
    const { systemPrompt } = service.buildEpisodeReviewPrompt(
      'deepseek',
      'review',
      { ...reviewOptions, creationMode: 'story' } as any,
    );
    expect(systemPrompt).toContain('本项目创作模式');
    expect(systemPrompt).toContain('氛围/处境铺垫');
    expect(systemPrompt).not.toContain('{{');
  });

  it('校验维度含视线锚定 / 微表情强度 / 时长节奏三项', () => {
    const { systemPrompt } = service.buildEpisodeReviewPrompt(
      'deepseek',
      'review',
      reviewOptions as any,
    );
    expect(systemPrompt).toContain('对话视线锚定（红线·重点核查项）');
    expect(systemPrompt).toContain('微表情强度与台词呼应（重点核查项）');
    expect(systemPrompt).toContain('分镜时长与创作模式节奏核验');
  });

  it('修改提示词含新增的表演红线与模式叠加层', () => {
    const { systemPrompt } = service.buildEpisodeReviewPrompt(
      'deepseek',
      'modify',
      { ...reviewOptions, requirement: '把视线错位修掉', creationMode: 'drama' } as any,
    );
    expect(systemPrompt).toContain('对话视线锚定（红线）');
    expect(systemPrompt).toContain('微表情强度');
    expect(systemPrompt).toContain('秒数分配（按创作模式）');
    expect(systemPrompt).toContain('本项目创作模式');
  });
});
