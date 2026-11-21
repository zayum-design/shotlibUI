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
const EPISODE_MD = fs.readFileSync(
  path.join(SRC_ROOT, 'workflow/EPISODE_GENERATION.md'),
  'utf-8',
);
const EPISODE_DRAMA_MD = fs.readFileSync(
  path.join(SRC_ROOT, 'workflow/modes/episode/EPISODE_DRAMA.md'),
  'utf-8',
);
const SHORT_DRAMA_MD = fs.readFileSync(
  path.join(SRC_ROOT, 'workflow/modes/SHORT_DRAMA.md'),
  'utf-8',
);
const STORY_MD = fs.readFileSync(
  path.join(SRC_ROOT, 'workflow/modes/STORY.md'),
  'utf-8',
);
const MOOD_MD = fs.readFileSync(
  path.join(SRC_ROOT, 'workflow/modes/MOOD.md'),
  'utf-8',
);
const EPISODE_STORY_MD = fs.readFileSync(
  path.join(SRC_ROOT, 'workflow/modes/episode/EPISODE_STORY.md'),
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

/**
 * 对白容量口径（2026-11-15）
 *
 * 故障：剧本链按「8 字/秒」写对白（付费短剧模式要求 70-110 字/拍），
 * 片段链按「2.5 字/秒」排秒数（15 秒片段）⇒ 缺口 2-3 倍 ⇒
 * 模型只能压语速 ⇒ 成片念经（实测 104 字塞进 8 秒 = 13 字/秒）。
 *
 * 修复：容量口径写进《导演核心协议》（剧本链/分镜链/核查链共用），
 *       密度红线下调到 15 秒片段装得下的量级，两条链禁止"压语速"。
 */
describe('对白容量口径：剧本链与分镜链同源（防语速过快复发）', () => {
  /** 递归收集 drama 下所有 .md 提示词模板 */
  function collectMd(dir: string, out: string[] = []): string[] {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) collectMd(full, out);
      else if (name.endsWith('.md')) out.push(full);
    }
    return out;
  }

  /** 从文本里抽第一个捕获组（抽数字比对，避免字面量匹配随改数变红） */
  function cap(md: string, re: RegExp): number | null {
    const m = re.exec(md);
    return m ? Number(m[1]) : null;
  }

  it('共享底座里有一份唯一的容量口径（语速 + 换算公式 + 处置顺序）', () => {
    expect(CORE_MD).toContain('对白容量口径');
    // ⚠️ 必须断言这句完整短语：只断言 '5 字/秒' 会被 '2.5 字/秒' 之类的字符串误命中
    expect(CORE_MD).toContain('正常对白 = 6 字/秒');
    expect(CORE_MD).toContain('÷ 语速 + 1');
    expect(CORE_MD).toContain('禁止压语速');
  });

  it('全仓不再残留旧语速口径与"下调后"的中间密度值', () => {
    for (const f of collectMd(SRC_ROOT)) {
      const txt = fs.readFileSync(f, 'utf-8');
      expect(txt).not.toContain('2.5 字/秒');
      expect(txt).not.toContain('÷ 2.5');
      expect(txt).not.toContain('÷2.5');
      expect(txt).not.toContain('÷ 1.8');
      // 2026-11-15 事故期间用过的下调中间值（它们让每集总对白少了 40%）
      expect(txt).not.toContain('40-55 字');
      expect(txt).not.toContain('35-45 字');
      expect(txt).not.toContain('50-60 字');
      expect(txt).not.toContain('40-50 字');
      expect(txt).not.toContain('120 字');
    }
  });

  it('共享底座与合同不得出现模式配额（模式差异一律归 modes/ 层）', () => {
    for (const md of [CORE_MD, CRAFT_MD]) {
      expect(md).not.toMatch(/每拍对白上限\s*\**\d+/);
      // ⚠️ 只拦「每拍/每集」形态的配额；像「每镜可装 24-36 字」这种物理推导不在此列
      expect(md).not.toMatch(/每拍[^。\n]{0,12}\d+-\d+ 字/);
      expect(md).not.toMatch(/\d+-\d+ 字\/拍/);
      expect(md).not.toMatch(/台词占比\s*0\.[67]/);
      expect(md).not.toMatch(/付费短剧[^\n]{0,20}\d+ 字/);
      expect(md).not.toMatch(/故事短片[^\n]{0,20}\d+ 字/);
    }
  });

  it('单句字数上限跨链一致（剧本层与片段层同一个数）', () => {
    const scriptCap = cap(GEN_MD, /超过 (\d+) 字是硬缺陷/);
    const episodeCap = cap(EPISODE_MD, /单句对白超过 (\d+) 字须拆/);
    expect(scriptCap).toBeTruthy();
    expect(episodeCap).toBeTruthy();
    expect(scriptCap).toBe(episodeCap);
  });

  it('剧本链 / 分镜链 / 核查链都引用同一份容量口径', () => {
    expect(GEN_MD).toContain('对白容量口径');
    expect(EPISODE_MD).toContain('对白容量口径');
    expect(REVIEW_MD).toContain('{{directingCore}}');
    expect(REVIEW_MD).toContain('对白装得下');
  });

  it('核查链渲染后确实看得见容量口径（registry 注入生效）', () => {
    const { systemPrompt } = service.buildScriptReviewPrompt('deepseek', 'review', {
      script: '测试剧本',
      summary: '测试梗概',
      creationMode: 'drama',
    } as any);
    expect(systemPrompt).toContain('对白容量口径');
  });

  it('付费短剧/故事短片密度红线已恢复到"第 1-4 集"的水平', () => {
    // 2026-11-15 事故：密度被下调到 50-60 字/拍 ⇒ 每集总对白少 40% ⇒ 每集从 8 分钟缩到 3.5 分钟。
    // 修复口径 = 恢复旧红线（付费短剧 70-110 / 故事短片 60-90），拆段由片段层负责。
    expect(cap(SHORT_DRAMA_MD, /对抗拍[^\n]*?\*\*\d+-(\d+) 字/)).toBe(110);
    expect(cap(STORY_MD, /冲突\/信息拍[^\n]*?\*\*\d+-(\d+) 字/)).toBe(90);
    // 基座默认口径恢复 45-70 字/拍
    expect(cap(GEN_MD, /一个节拍的对白总量为 \*\*\d+-(\d+) 字/)).toBe(70);
  });

  it('每个片段（episode）的对白上限三处同源：共享底座 / 付费短剧片段层 / 故事短片片段层', () => {
    // 共享底座是权威（35 字 = 2 个对白镜 × 5-7 秒 × 6 字/秒）
    const coreMax = cap(CORE_MD, /一个片段的对白总量 ≤ (\d+) 字/);
    expect(coreMax).toBeTruthy();
    // 付费短剧片段层必须用同一个数
    const dramaMax = cap(EPISODE_DRAMA_MD, /对白总量 ≤ (\d+) 字/);
    expect(dramaMax).toBe(coreMax);
    // 故事短片的台词占比下限更低（0.6 vs 0.7）⇒ 每片段的字上限相应**收紧**（不是放宽）
    const storyMax = cap(EPISODE_STORY_MD, /对白上限 \*\*(\d+) 字/);
    expect(storyMax).toBeTruthy();
    expect(storyMax).toBeLessThan(coreMax as number);
  });

  it('剧本层「装得下」按"会拆成几个片段"来算（不是"装不装得进一个片段"）', () => {
    // 剧本层必须用 ÷ 片段上限 的口径，且必须写明"拆得多不是缺陷"
    expect(GEN_MD).toContain('÷ 35');
    expect(GEN_MD).toContain('会被片段层拆成');
    expect(GEN_MD).toContain('不是超载');
  });

  it('氛围情绪短片不设对白密度红线（模式分化反向守卫）', () => {
    expect(MOOD_MD).not.toMatch(/对抗拍|冲突\/信息拍/);
  });

  /**
   * 注入层守卫（2026-11-15 深度核查）：
   * 提示词侧改成 6 字/秒后，**注入层**（片段时长规则后缀 + 深度思考引导）仍写着 2.5 字/秒，
   * 而那段后缀自称「优先级高于模板中任何默认时长约束」⇒ 模型实际按 2.5 字/秒排秒数，
   * 提示词层的修复**完全没生效**。这条守卫锁死注入层不许再出现旧语速。
   */
  describe('注入层口径（提示词改了，注入层必须同步）', () => {
    const AI_SERVICE = path.resolve(
      __dirname,
      '../ai-model.service.ts',
    );

    it('片段链注入后缀与深度思考引导都不得再出现 2.5 字/秒', () => {
      const src = fs.readFileSync(AI_SERVICE, 'utf-8');
      expect(src).not.toContain('2.5 字/秒');
      expect(src).not.toContain('2.5-3 字/秒');
      expect(src).toContain('正常语速 6 字/秒');
    });

    it('深度思考引导不得再教模型写已废弃的 subShots 字段（后端只读 beats ⇒ 写进去的机位会消失）', () => {
      // ⚠️ 只查**实际注入给模型的文本**，不查源文件（源文件里的历史注释提到 subShots 是正常的）
      const instr = service.buildEpisodeThinkingInstruction();
      expect(instr).not.toContain('subShots');
      expect(instr).toContain('beats');
    });

    it('片段链注入后缀必须带「每 episode 对白上限」与「不要压语速」', () => {
      const src = fs.readFileSync(AI_SERVICE, 'utf-8');
      expect(src).toContain('单个 episode 的对白总量上限');
      expect(src).toContain('不要压语速');
    });
  });

  /**
   * 剧本分解链守卫（2026-11-15）：
   * ① thisEpisode 是片段层的「拍摄授权清单」——没列出的节拍不会被拍 ⇒ 必须逐拍覆盖；
   * ② 形象照命名两端同源（角色名-年龄段-场景装照），解析端只照抄不改名。
   */
  describe('剧本分解链：事件桶逐拍覆盖 + 形象照命名同源', () => {
    const PARSING_MD = fs.readFileSync(
      path.join(SRC_ROOT, 'workflow/SCRIPT_PARSING.md'),
      'utf-8',
    );

    it('thisEpisode 必须逐拍覆盖（漏列的节拍不会被拍出来）', () => {
      expect(PARSING_MD).toContain('逐拍覆盖');
      expect(PARSING_MD).toContain('条数 == 剧本的片段节拍数');
    });

    it('形象照命名：两端同源「角色名-年龄段-场景装照」，解析端不再要求加工龄段前缀', () => {
      expect(GEN_MD).toContain('角色名-年龄段-场景装照');
      expect(PARSING_MD).toContain('角色名-年龄段-场景装照');
      expect(PARSING_MD).not.toContain('年龄段前缀');
    });
  });

  it('剧本链与分镜链都明写"禁止压语速"（装不下时的唯一处置顺序）', () => {
    expect(GEN_MD).toContain('禁止压语速');
    expect(EPISODE_MD).toContain('禁止压语速');
    expect(EPISODE_DRAMA_MD).toContain('压语速');
  });

  it('剧本链有"对白装得下"容量自检项', () => {
    expect(GEN_MD).toContain('对白装得下');
  });

  /**
   * 形状守卫（2026-11-15 第三/四轮）：**密度靠范文与输出格式的形状落地，不靠区间数字**。
   *
   * 实测事故：付费短剧模式写着 70-110 字/拍，模型仍只写 16.7 字/拍（2.3 回合）——
   * 因为①主范文是动作拍（4 拍只有 1 句台词）②输出格式只示范 2 行台词。
   * ⇒ 这三条守卫锁死"默认形态 = 对白拍"，防止再被改回去。
   */
  describe('形状守卫：默认形态必须是对白拍', () => {
    it('输出格式示例必须示范 ≥4 行台词（格式本身就是最强的模仿信号）', () => {
      // 取「## 输出格式」段里第一个【片段节拍1】块的台词行数
      const fmtSection = GEN_MD.slice(GEN_MD.indexOf('## 输出格式'));
      const m = /【片段节拍1】[\s\S]*?(?=\n【片段节拍2】)/.exec(fmtSection);
      expect(m).toBeTruthy();
      const lines = m![0].split('\n').filter((l) => l.includes('「台词内容」'));
      expect(lines.length).toBeGreaterThanOrEqual(4);
    });

    it('对白拍范文必须排在动作拍范文之前，且对白拍示范 ≥4 个回合', () => {
      // 用小节标题定位（导语里也提到"范文 A/B"，不能用 indexOf('范文 A')）
      const iA = GEN_MD.indexOf('### 范文 A');
      const iB = GEN_MD.indexOf('### 范文 B');
      expect(iA).toBeGreaterThan(0);
      expect(iB).toBeGreaterThan(iA);
      // 范文 A 的台词行数 ≥ 4
      const aBlock = GEN_MD.slice(iA, iB);
      const turns = (aBlock.match(/「/g) || []).length;
      expect(turns).toBeGreaterThanOrEqual(4);
    });

    it('模式层写明「默认形态 = 对白拍」，但氛围情绪短片不写（对白非必须）', () => {
      expect(SHORT_DRAMA_MD).toContain('默认形态 = 对白拍');
      expect(STORY_MD).toContain('默认形态 = 对白拍');
      // 模式分化：氛围短片不得被强推对白拍
      expect(MOOD_MD).not.toContain('默认形态 = 对白拍');
    });

    it('主模板写明「每个节拍默认是对白拍」且可数（4-6 回合）', () => {
      expect(GEN_MD).toContain('每个节拍默认是「对白拍」');
      expect(GEN_MD).toContain('4-6 个对白回合');
    });
  });
});
