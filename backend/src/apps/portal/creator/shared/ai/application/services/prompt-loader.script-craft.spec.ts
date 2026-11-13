/**
 * prompt-loader.script-craft.spec.ts — 剧本生成/核查/修改三条链的「剧作手艺合同」单测
 *
 * 覆盖 2026-11-13「剧本生成提示词优化（提取 drama-skills 剧作手艺 + 消除三处冲突）」的关键行为：
 * 1. 生成链注入《剧作手艺合同》（场次发动机 / 接招方后果 / 交换说话者测试 / 退出状态六项 …）
 * 2. 核查链与修改链**同源**注入同一份合同（生成写出来了、核查必须审得出来）
 * 3. 三条链渲染后都不残留模板占位符
 * 4. **去重守卫**：合同里不得出现本系统的产能配额数字（配额只在主模板一处，避免两处数字打架）
 * 5. **去冲突守卫**：导演核心协议不再保留「关键情绪台词不超过 15 字」这类与剧本层 8-25 字打架的数字，
 *    也不得再出现「禁止角色说出作者想交代的信息」这种与「关键设定必须台词化」字面矛盾的绝对禁令
 *
 * 注：共享模板（DIRECTING_CORE / SCRIPT_CRAFT）运行时走 dist 优先、src 回退，
 *     改完 src 需 rebuild 才能在运行时生效；本守卫直接读 src 源文件核对内容。
 */

import * as path from 'path';
import * as fs from 'fs';
import { PromptLoaderService } from './prompt-loader.service';
import { AIModelService } from '../ai-model.service';

const loader = new PromptLoaderService();
const service = new AIModelService(null as any, loader, null as any);

const SRC_ROOT = path.resolve(__dirname, '../../../../../../../assets/prompts/drama');

const CRAFT_MD = fs.readFileSync(
  path.join(SRC_ROOT, 'shared/SCRIPT_CRAFT.md'),
  'utf-8',
);
const CORE_MD = fs.readFileSync(
  path.join(SRC_ROOT, 'shared/DIRECTING_CORE.md'),
  'utf-8',
);
const GEN_MD = fs.readFileSync(
  path.join(SRC_ROOT, 'workflow/SCRIPT_GENERATION.md'),
  'utf-8',
);
const REVIEW_MD = fs.readFileSync(
  path.join(SRC_ROOT, 'workflow/SCRIPT_REVIEW.md'),
  'utf-8',
);
const MODIFY_MD = fs.readFileSync(
  path.join(SRC_ROOT, 'workflow/SCRIPT_MODIFY.md'),
  'utf-8',
);

/** 剧作手艺合同的锚点（各链都必须能看到同一份） */
const CRAFT_MARKERS = [
  '场次发动机',
  '接招方要有后果',
  '交换说话者测试',
  '退出状态写六项交接事实',
];

describe('剧本链：剧作手艺合同注入', () => {
  it('剧本生成提示词包含剧作手艺合同的关键小节', () => {
    const prompt = service.buildScriptGenerationPrompt('deepseek', {
      topic: '测试话题',
      agentType: 'realism',
      skills: ['dialogue'],
      isEnding: false,
      genreGuide: '',
      genreHooks: '',
      creationMode: 'drama',
    } as any);
    for (const marker of CRAFT_MARKERS) {
      expect(prompt).toContain(marker);
    }
  });

  it('剧本生成提示词含规则分级（红线是上限不是配额）与新增结构要求', () => {
    const prompt = service.buildScriptGenerationPrompt('deepseek', {
      topic: '测试话题',
      creationMode: 'drama',
    } as any);
    expect(prompt).toContain('规则分级');
    expect(prompt).toContain('红线是上限，不是目标');
    expect(prompt).toContain('每场戏都要有发动机');
    expect(prompt).toContain('退出状态写六项交接事实');
  });

  it('核查链与生成链同源注入同一份合同', () => {
    const { systemPrompt } = service.buildScriptReviewPrompt(
      'deepseek',
      'review',
      { script: '测试剧本', summary: '测试梗概' } as any,
    );
    for (const marker of CRAFT_MARKERS) {
      expect(systemPrompt).toContain(marker);
    }
    expect(systemPrompt).toContain('场次发动机检测');
    expect(systemPrompt).toContain('反应承担后果检测');
    expect(systemPrompt).toContain('退出状态交接检测');
    expect(systemPrompt).toContain('过度加工检测');
  });

  it('修改链同样注入合同，并写明「不许改坏发动机/退出状态」', () => {
    const { systemPrompt } = service.buildScriptReviewPrompt(
      'deepseek',
      'modify',
      {
        script: '测试剧本',
        summary: '测试梗概',
        requirement: '把第二场改一下',
      } as any,
    );
    for (const marker of CRAFT_MARKERS) {
      expect(systemPrompt).toContain(marker);
    }
    expect(systemPrompt).toContain('改戏不许改坏发动机');
    expect(systemPrompt).toContain('改戏不许改坏退出状态');
  });

  it('三条链渲染后都不残留模板占位符', () => {
    const gen = service.buildScriptGenerationPrompt('deepseek', {
      topic: '测试话题',
      creationMode: 'drama',
    } as any);
    const review = service.buildScriptReviewPrompt('deepseek', 'review', {
      script: '测试剧本',
      summary: '测试梗概',
    } as any);
    const modify = service.buildScriptReviewPrompt('deepseek', 'modify', {
      script: '测试剧本',
      summary: '测试梗概',
      requirement: '改一下',
    } as any);
    for (const prompt of [gen, review.systemPrompt, modify.systemPrompt]) {
      expect(prompt).not.toContain('{{');
      expect(prompt).not.toContain('}}');
    }
  });
});

describe('剧作手艺合同：去重与去冲突守卫', () => {
  it('三条链的模板都声明了 {{scriptCraft}} 注入位', () => {
    expect(GEN_MD).toContain('{{scriptCraft}}');
    expect(REVIEW_MD).toContain('{{scriptCraft}}');
    expect(MODIFY_MD).toContain('{{scriptCraft}}');
  });

  it('合同里不出现本系统的产能配额数字（配额只在主模板一处）', () => {
    // 这些数字由「核心约束」统一管理；合同里再写一遍 = 两处数字可能打架 = 重复
    expect(CRAFT_MD).not.toContain('45-70');
    expect(CRAFT_MD).not.toContain('3-6 个对白回合');
    expect(CRAFT_MD).not.toContain('8-25 字');
  });

  it('合同里不出现模板语法（会被 renderTemplate 当变量/条件块解析）', () => {
    expect(CRAFT_MD).not.toContain('{{');
    expect(CRAFT_MD).not.toContain('}}');
  });

  it('导演核心协议不再保留与剧本层打架的字数上限', () => {
    expect(CORE_MD).not.toContain('不超过 15 字');
  });

  it('导演核心协议不再出现与「关键设定必须台词化」矛盾的绝对禁令', () => {
    expect(CORE_MD).not.toContain('禁止角色说出作者想交代的信息');
    // 调和后的口径
    expect(CORE_MD).toContain('禁止替作者做纯设定解说');
    expect(CORE_MD).toContain('观众必须知道的关键信息，必须由角色亲口说出');
  });

  it('「必须用满」这类配额式措辞已从剧本层移除（红线是上限不是配额）', () => {
    expect(GEN_MD).not.toContain('这个容量必须用满');
  });

  it('规则分级表只在合同里一份（主模板不再重复同一张表）', () => {
    expect(CRAFT_MD).toContain('A 类·产能红线');
    expect(GEN_MD).not.toContain('A 类·产能红线');
  });

  it('核查维度不再内联合同里的清单（避免同一条提示词里出现两份）', () => {
    expect(REVIEW_MD).not.toContain('①人物此刻想达成什么');
    expect(REVIEW_MD).toContain('判定口径见本合同第一节');
  });

  it('六项交接事实清单在合同里是唯一展开处', () => {
    expect(CRAFT_MD).toContain('退出状态写六项交接事实');
    expect(CRAFT_MD).toContain('哪项动作已经不可撤回');
  });
});

describe('按创作模式严格分化（不把付费短剧的标准套到另外两种模式）', () => {
  it('合同里有三模式分化表，并写明氛围情绪短片不要求有对手', () => {
    expect(CRAFT_MD).toContain('按创作模式分化');
    expect(CRAFT_MD).toContain('氛围情绪短片');
    expect(CRAFT_MD).toContain('不要求对手');
    // 抉择在氛围情绪短片不启用
    expect(CRAFT_MD).toContain('氛围情绪短片不启用');
  });

  it('生成链的核心约束与自检按模式分流', () => {
    expect(GEN_MD).toContain('按创作模式分化');
    expect(GEN_MD).toContain('氛围情绪短片不要求有对手');
    expect(GEN_MD).toContain('氛围情绪短片模式降级为');
    expect(GEN_MD).toContain('氛围情绪短片不启用本条');
  });

  it('核查链按模式分流，并禁止拿付费短剧标准判氛围戏', () => {
    expect(REVIEW_MD).toContain('按当前创作模式分流');
    expect(REVIEW_MD).toContain('氛围情绪短片模式不要求有对手');
    expect(REVIEW_MD).toContain('不得用冲突戏的标准去套氛围戏');
  });

  it('核查/修改/观众三条链都注入创作模式叠加层', () => {
    expect(REVIEW_MD).toContain('{{modeGuide}}');
    expect(MODIFY_MD).toContain('{{modeGuide}}');
    const review = service.buildScriptReviewPrompt('deepseek', 'review', {
      script: '测试剧本',
      summary: '测试梗概',
      creationMode: 'mood',
    } as any);
    const modify = service.buildScriptReviewPrompt('deepseek', 'modify', {
      script: '测试剧本',
      summary: '测试梗概',
      requirement: '改一下',
      creationMode: 'mood',
    } as any);
    // 氛围情绪短片模式叠加层有「情绪」口径，与付费短剧不同
    expect(review.systemPrompt).toContain('创作模式：氛围情绪短片');
    expect(modify.systemPrompt).toContain('创作模式：氛围情绪短片');
    expect(modify.systemPrompt).not.toContain('{{');
    expect(modify.systemPrompt).not.toContain('}}');
    // 两个模式的叠加层内容不同（证明确实按模式注入而非固定文案）
    const drama = service.buildScriptReviewPrompt('deepseek', 'review', {
      script: 's',
      summary: 's',
      creationMode: 'drama',
    } as any);
    expect(drama.systemPrompt).toContain('创作模式：付费短剧');
    expect(drama.systemPrompt).not.toBe(review.systemPrompt);
  });

  it('观众审阅链按本模式契约打分，不强制黄金三秒', () => {
    const { systemPrompt } = service.buildScriptReviewPrompt(
      'deepseek',
      'audience-review',
      {
        script: '测试剧本',
        summary: '测试梗概',
        audiences: ['都市女性'],
        creationMode: 'mood',
      } as any,
    );
    expect(systemPrompt).toContain('该模式不强制黄金三秒/强悬念时，不许据此判弃剧');
    expect(systemPrompt).not.toContain('{{');
  });
});

describe('不照搬参考 skill：例子与人名必须自有', () => {
  it('合同里不得出现参考 skill 的人名与例子', () => {
    for (const name of ['岑予', '岑放', '叶澄', '齐曼', '葛晴', '游森']) {
      expect(CRAFT_MD).not.toContain(name);
    }
  });

  it('合同与主模板的示例不重复（同一提示词里不出现两份同题材示例）', () => {
    // 合同用的是「苏雯/老陈」洗衣店；主模板的结构对照另起炉灶
    expect(CRAFT_MD).toContain('苏雯');
    expect(GEN_MD).not.toContain('苏雯');
    expect(GEN_MD).toContain('结构对照');
  });
});

describe('深度核查修复项守卫（2026-11-13）', () => {
  it('同步修改链必须透传 creationMode（否则 story/mood 被套用付费短剧口径）', () => {
    // modifyScript 的入参类型必须带 creationMode
    const src = fs.readFileSync(
      path.join(
        SRC_ROOT,
        '../../../apps/portal/creator/shared/ai/application/ai-model.service.ts',
      ),
      'utf-8',
    );
    const m = src.match(/async modifyScript\([\s\S]*?\): Promise<\{ script/);
    expect(m).toBeTruthy();
    expect(m![0]).toContain('creationMode');
  });

  it('生成链深度思考自检指令不再硬写对白密度数字（会与模式叠加层打架）', () => {
    const svc = service.buildThinkingSelfCheckInstruction('drama');
    expect(svc).not.toContain('45-70 字/拍');
    expect(svc).toContain('按**本片创作模式**的密度要求');
  });

  it('审阅链深度思考指令覆盖新增的剧作维度与模式分流', () => {
    const svc = service.buildReviewThinkingInstruction('review');
    expect(svc).toContain('场次发动机');
    expect(svc).toContain('退出状态六项交接事实');
    expect(svc).toContain('模式分流');
    // 修改链也要约束"不许改坏发动机/退出状态"
    expect(service.buildReviewThinkingInstruction('modify')).toContain(
      '不破坏场次发动机',
    );
  });

  it('对白密度口径按模式判（核查链不得用 45-70/70 字上限去判付费短剧）', () => {
    expect(REVIEW_MD).toContain('密度口径按本片创作模式判');
    expect(GEN_MD).toContain('创作模式叠加层另有对白密度要求时以叠加层为准');
  });

  it('存量剧本不被新增维度一次性判死（标 ⚠️ 新标准升级项）', () => {
    expect(REVIEW_MD).toContain('新标准升级项');
  });
});
