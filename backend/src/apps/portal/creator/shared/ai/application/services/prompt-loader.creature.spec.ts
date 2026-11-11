/**
 * prompt-loader.creature.spec.ts — 剧本分解「非人类贯穿角色」提取 单测
 *
 * 覆盖 2026-11-08「Step3 剧本分解：带人名的角色能分解、魔兽/动物/怪物/外星人等
 * 贯穿剧情的非人类角色漏分解」的修复：
 * 1. SCRIPT_PARSING.md 含「非人类贯穿角色」提取红线（characterType 契约）
 * 2. COMPLETE_CHARACTERS.md 与 SCRIPT_PARSING 同源（补全流程也能正确处理非人类角色）
 * 3. VOICE_PROMPTS.md 区分人类/非人类音色写法（creature 不套人类声线格式）
 * 4. enrichCharacters 对 characterType 的归一化（缺省 human / creature 保留）
 */

import { PromptLoaderService } from './prompt-loader.service';
import { AIModelService } from '../ai-model.service';

const loader = new PromptLoaderService();
const service = new AIModelService(null as any, loader, null as any);

describe('SCRIPT_PARSING：非人类贯穿角色提取契约', () => {
  it('模板含非人类贯穿角色的提取红线（characterType 契约）', () => {
    const prompt = service.buildScriptParsingPrompt('deepseek', {} as any);
    expect(prompt).toContain('非人类贯穿角色');
    expect(prompt).toContain('characterType');
    expect(prompt).toContain('creature');
    expect(prompt).toContain('不适用');
    expect(prompt).toContain('烛龙');
    expect(prompt).toContain('独眼魔兽');
  });

  it('模板含「角色提取完整性自检」防漏条款', () => {
    const prompt = service.buildScriptParsingPrompt('deepseek', {} as any);
    expect(prompt).toContain('角色提取完整性自检');
    expect(prompt).toContain('有名有姓的人物');
    expect(prompt).toContain('有名字的非人类存在');
    expect(prompt).toContain('无名字但贯穿剧情的非人类');
  });

  it('渲染后不残留模板占位符', () => {
    const prompt = service.buildScriptParsingPrompt('deepseek', {} as any);
    expect(prompt).not.toContain('{{');
    expect(prompt).not.toContain('}}');
  });
});

describe('COMPLETE_CHARACTERS：与 SCRIPT_PARSING 同源', () => {
  it('补全流程同样支持非人类角色（characterType 契约）', () => {
    const template = loader.loadPromptTemplate('deepseek', 'drama/complete-characters');
    expect(template).toContain('characterType');
    expect(template).toContain('creature');
    expect(template).toContain('不适用');
    expect(template).toContain('上古赤红巨龙');
  });
});

describe('VOICE_PROMPTS：区分人类/非人类音色写法', () => {
  it('音色模板含非人类角色的声线契约', () => {
    const template = loader.loadPromptTemplate('deepseek', 'drama/voice-prompts');
    expect(template).toContain('非人类贯穿角色');
    expect(template).toContain('严禁硬套人类年龄段+性别声线格式');
    expect(template).toContain('龙吟');
    expect(template).toContain('电子合成音');
    expect(template).toContain('（无台词，靠动作与表情传达）');
  });
});

describe('enrichCharacters：characterType 归一化', () => {
  // 通过私有方法测试归一化逻辑（直接调用 enrichCharacters）
  const serviceAny = service as any;
  const baseChar = {
    name: '烛龙',
    gender: '不适用',
    age: '不适用',
    description: '上古烛龙',
    avatarPrompt: '上古赤红巨龙头部特写',
    imagePrompt: '上古赤红巨龙，身长千丈',
    voicePrompt: '低沉雄浑的龙吟',
  };

  it('LLM 返回 characterType=creature → 保留', () => {
    const enriched = serviceAny.enrichCharacters([{ ...baseChar, characterType: 'creature' }], [], 123);
    expect(enriched[0].characterType).toBe('creature');
    expect(enriched[0].name).toBe('烛龙');
    expect(enriched[0].gender).toBe('不适用');
  });

  it('LLM 未返回 characterType（旧模型/旧数据）→ 默认 human', () => {
    const enriched = serviceAny.enrichCharacters([{ ...baseChar }], [], 123);
    expect(enriched[0].characterType).toBe('human');
  });

  it('LLM 返回其它值 → 归一化为 human（防脏数据）', () => {
    const enriched = serviceAny.enrichCharacters([{ ...baseChar, characterType: 'monster' }], [], 123);
    expect(enriched[0].characterType).toBe('human');
  });

  it('非人类角色的形象照正常挂载（portraits characterName 匹配）', () => {
    const enriched = serviceAny.enrichCharacters(
      [{ ...baseChar, characterType: 'creature' }],
      [{ characterName: '烛龙', name: '烛龙-常态照', prompt: '常态描述' }],
      123,
    );
    expect(enriched[0].fullBodyImages.length).toBe(2); // 人物多视图 + 形象照
    expect(enriched[0].fullBodyImages[1].name).toBe('烛龙-常态照');
    expect(enriched[0].fullBodyImages[1].isPortrait).toBe(true);
  });
});
