/**
 * prompt-loader.voice-offscreen.spec.ts — 非可见说话者（旁白/电话远端/广播/画外音）表演契约 单测
 *
 * 覆盖 2026-11-08「片段分解系统提示词深度优化 + 旁白/电话说话部分加强」的关键行为：
 * 1. EPISODE_GENERATION.md 含「非可见说话者表演契约」五类分类 + 声源/听者/设备三件套
 * 2. 章节顺序按编号排列（〇.一 → 〇.二 → 〇.三 → 〇.四 → 〇.五），优先级信号不乱
 * 3. 台词占比阈值口径唯一（叠加层优先，不再 0.8 与 0.7/0.6 并存）
 * 4. 校验/修改/单片段重生成三个模板与基座同源
 * 5. 共享镜头语言合同含「非可见说话者的表演契约」（即时创作等其它入口同源受益）
 * 6. JSON 范文示例合法且演示了非可见声音的三件套
 */

import * as path from 'path';
import * as fs from 'fs';
import { PromptLoaderService } from './prompt-loader.service';
import { AIModelService } from '../ai-model.service';

const loader = new PromptLoaderService();
const service = new AIModelService(null as any, loader, null as any);

const SRC_ROOT = path.resolve(__dirname, '../../../../../../../assets/prompts/drama');

/** 读模板源文件（主模板 src 优先；此处直接读 src 校验内容本身） */
function readSrc(rel: string): string {
  return fs.readFileSync(path.join(SRC_ROOT, rel), 'utf-8');
}

describe('EPISODE_GENERATION：非可见说话者表演契约', () => {
  it('含五类非可见说话者分类', () => {
    const t = readSrc('workflow/EPISODE_GENERATION.md');
    expect(t).toContain('非可见说话者表演契约');
    for (const kw of ['旁白', '电话远端', '广播', '门外', '脑内声音']) {
      expect(t).toContain(kw);
    }
  });

  it('含「声源 + 声学质感 + 听者表演 + 设备可见」三件套硬指标', () => {
    const t = readSrc('workflow/EPISODE_GENERATION.md');
    expect(t).toContain('声学质感');
    expect(t).toContain('声源设备');
    expect(t).toContain('画面内角色的「听者表演」是硬指标');
    // 听者反应从声音中段开始
    expect(t).toContain('从声音中段就开始');
  });

  it('非可见声音同样要填 dialogue 字段（不能因为画面里没人说话就留空）', () => {
    const t = readSrc('workflow/EPISODE_GENERATION.md');
    expect(t).toContain('dialogue` 字段照填');
  });

  it('含非可见声音的输出前自检条目（7.5.1）', () => {
    const t = readSrc('workflow/EPISODE_GENERATION.md');
    expect(t).toContain('7.5.1.');
    expect(t).toContain('非可见说话者自检');
  });

  it('含非可见声音的范文示范（JSON 合法 + 演示三件套）', () => {
    const t = readSrc('workflow/EPISODE_GENERATION.md');
    expect(t).toContain('非可见说话者范例');
    // 范例里必须出现声源标记 + 声学质感 + 听者反应
    expect(t).toContain('带着电流杂音');
    expect(t).toContain('眉心先是一紧');
  });
});

describe('EPISODE_GENERATION：结构优化', () => {
  it('〇章节按编号顺序排列（〇.一 → 〇.二 → 〇.三 → 〇.四 → 〇.五）', () => {
    const t = readSrc('workflow/EPISODE_GENERATION.md');
    const order = [
      '## 〇.〇、创作模式叠加层',
      '## 〇.一、上集结尾状态',
      '## 〇.二、事件密度防火墙',
      '## 〇.三、视觉风格契约',
      '## 〇.四、画幅镜头合同',
      '## 〇.五、剧本类型指引',
    ].map((h) => t.indexOf(h));
    expect(order.every((i) => i >= 0)).toBe(true);
    for (let i = 1; i < order.length; i++) {
      expect(order[i]).toBeGreaterThan(order[i - 1]);
    }
  });

  it('台词占比阈值口径唯一（叠加层优先，不再 0.8 与 0.7/0.6 并存）', () => {
    const t = readSrc('workflow/EPISODE_GENERATION.md');
    expect(t).toContain('比例口径唯一来源＝〇.〇创作模式叠加层');
    expect(t).toContain('禁止把 0.8 与模式阈值混用');
    // 旧的自相矛盾写法（同一句里 80% 与 0.7/0.6 并存）必须已消失
    expect(t).not.toContain('drama 模式按 ≥ 0.7 验算、story 模式按 ≥ 0.6 验算');
  });

  it('付费短剧叠加层的台词占比交叉引用与基座口径一致（2026-11-29 起叠加层只剩 drama 一个）', () => {
    // story/mood 已迁入 cinema/ atmosphere/ 独立提示词集，不再是「基座 + 叠加层」形态；
    // 它们没有「台词占比」这种密度口径——隔离守卫见 prompt-mode-isolation.spec.ts
    for (const f of [
      'workflow/modes/episode/EPISODE_DRAMA.md',
    ]) {
      const t = readSrc(f);
      expect(t).toContain('覆盖基座「台词占提示词 80% 默认值」');
    }
  });
});

describe('校验 / 修改 / 单片段重生成：与基座同源', () => {
  it('校验审核含非可见说话者检测维度', () => {
    const t = readSrc('workflow/EPISODE_PROMPT_REVIEW.md');
    expect(t).toContain('非可见说话者表演检测');
    expect(t).toContain('声源与声学质感');
    expect(t).toContain('说话者与声源有没有写反');
    expect(t).toContain('旁白是否与画面互相锚定');
  });

  it('校验修改含非可见说话者修改红线', () => {
    const t = readSrc('workflow/EPISODE_PROMPT_MODIFY.md');
    expect(t).toContain('非可见说话者表演');
    expect(t).toContain('禁止各说各话');
  });

  it('单片段重生成含非可见说话者契约与自检', () => {
    const t = readSrc('workflow/EPISODE_SHOTS_REGENERATION.md');
    expect(t).toContain('非可见说话者表演契约');
    expect(t).toContain('非可见说话者自检');
  });

  it('共享镜头语言合同含非可见说话者契约（即时创作等入口同源受益）', () => {
    const t = readSrc('shared/SHOT_LANGUAGE.md');
    expect(t).toContain('非可见说话者的表演契约');
    expect(t).toContain('声源标记 + 声学质感');
    expect(t).toContain('画面内听者表演是硬指标');
  });
});

describe('渲染后无残留占位符', () => {
  it('片段生成提示词渲染后不含 {{ }}', () => {
    const prompt = service.buildEpisodeGenerationPrompt('deepseek', {} as any);
    expect(prompt).not.toContain('{{');
    expect(prompt).not.toContain('}}');
  });

  it('校验提示词渲染后不含 {{ }}', () => {
    const { systemPrompt } = service.buildEpisodeReviewPrompt('deepseek', 'review', {
      script: '测试剧本',
      episodes: [],
    } as any);
    expect(systemPrompt).not.toContain('{{');
    expect(systemPrompt).not.toContain('}}');
  });
});
