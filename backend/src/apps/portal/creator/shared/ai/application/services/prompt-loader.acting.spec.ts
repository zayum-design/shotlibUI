/**
 * prompt-loader.acting.spec.ts — 片段生成提示词「表演/视线/节奏」单测
 *
 * 覆盖 2026-11-08「Step4 片段生成系统提示词优化」的关键行为：
 * 1. 对话视线锚定条款（A 对 B 说话、眼神却看着 C）—— 主模板/重生成模板/校验模板三处同源
 * 2. 微表情工程条款（部位库 + 强度分档 + 随台词变化）
 * 3. 按创作模式的秒数分配：付费短剧叠加层仍提供秒数模板；story/mood 自 2026-11-29 三模式
 *    提示词完全隔离后不再走叠加层（各自是独立提示词集，秒数口径写在各自的模板里）
 * 4. 校验/修改提示词按 creationMode 路由到对应模式的提示词集；未注入时条件块整体消失且不留占位符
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

describe('创作模式叠加层：只剩付费短剧（2026-11-29 三模式提示词完全隔离）', () => {
  it('付费短剧叠加层仍提供秒数分配模板', () => {
    const overlay = loader.loadEpisodeModeOverlay('drama');
    expect(overlay).toContain(RHYTHM_MARKER);
    expect(overlay).toContain('秒数必须差异化');
    expect(overlay).toContain('钩子/冲突开场');
  });

  it('story / mood 不再走叠加层（各自是独立提示词集，不再有叠加层文件）', () => {
    expect(loader.loadEpisodeModeOverlay('story')).toBe('');
    expect(loader.loadEpisodeModeOverlay('mood')).toBe('');
    expect(loader.loadScriptModeOverlay('story')).toBe('');
    expect(loader.loadScriptModeOverlay('mood')).toBe('');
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

  it('带 creationMode=story → 审阅提示词来自电影叙事提示词集（不是付费短剧叠加层）', () => {
    const { systemPrompt } = service.buildEpisodeReviewPrompt(
      'deepseek',
      'review',
      { ...reviewOptions, creationMode: 'story' } as any,
    );
    expect(systemPrompt).toContain('本片是电影叙事');
    expect(systemPrompt).toContain('导演守则（电影叙事）');
    // 旧的故事短片段层叠加层标志不复存在
    expect(systemPrompt).not.toContain('氛围/处境铺垫');
    expect(systemPrompt).not.toContain('创作模式叠加层');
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
