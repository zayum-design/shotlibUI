/**
 * promptType 注册表（单一配置源）
 *
 * 集中声明所有通过 PromptLoaderService 加载的提示词类型：
 * - 每个类型的用途说明
 * - 需要内联注入的共享模板（sharedVars：模板变量名 → 共享模板相对路径）
 * - 渲染时必须提供的业务变量（requiredVars，用于文档与排查）
 *
 * 规则：
 * - 新增 promptType 时必须在此登记，禁止在业务代码中散落路径拼接逻辑
 * - 未登记的类型仍会按旧的路径推断逻辑解析（向后兼容），但会输出警告日志
 */

export interface PromptTypeEntry {
  /** 用途说明 */
  description: string;
  /**
   * 共享模板注入：模板中的 `{{变量名}}` 占位符 → assets/prompts 下的共享模板相对路径（不含 .md）。
   * 在模板加载时内联替换，渲染业务变量前完成，调用方无感知。
   */
  sharedVars?: Record<string, string>;
  /** 渲染时应提供的业务变量名（文档作用，便于排查模板占位符未替换问题） */
  requiredVars?: string[];
}

/** 短剧创作工艺库（题材钩子库）目录：assets/prompts/drama/workflow/drama/ */
export const DRAMA_CRAFT_GUIDE_DIR = 'drama/workflow/drama';

/**
 * 剧本类型默认注入的创作工艺指南（genres.json 中单个题材可用 craftGuides 字段覆盖）。
 * 对应 assets/prompts/drama/workflow/drama/ 下的同名 .md 文件。
 */
export const DEFAULT_DRAMA_CRAFT_GUIDES = [
  'short-drama-hook',
  'short-drama-opening',
  'short-drama-rhythm',
  'short-drama-satisfaction',
];

/** 剧本创作模式 id（项目级选择，缺省 drama 保持存量行为） */
export type ScriptCreationMode = 'drama' | 'story' | 'mood';

/**
 * 创作模式 → 提示词根目录（2026-11-29 三模式提示词完全隔离）。
 * story=mood 不再共享 drama 基座+叠加层，而是各自独立的提示词集：
 *   cinema（电影叙事）/ atmosphere（氛围影像），目录结构与 drama 同构
 *   （workflow/ + shared/ + directives/）。
 * 未登记的模式一律回落 drama——付费短剧路径逐字不变。
 */
export const CREATION_MODE_PROMPT_ROOTS: Partial<Record<ScriptCreationMode, string>> = {
  story: 'cinema',
  mood: 'atmosphere',
};

/**
 * 创作模式 → 预设（题材库 / 发展方向）根目录。
 * presets/{drama|cinema|atmosphere}/ 下各有 genres.json 与 development-directions.json。
 */
export const CREATION_MODE_PRESET_ROOTS: Partial<Record<ScriptCreationMode, string>> = {
  story: 'cinema',
  mood: 'atmosphere',
};

/**
 * 创作模式 → 代码内硬编码文本的外置文件根目录（cinema/directives/、atmosphere/directives/）：
 * THINKING_GUIDES.md（按二级标题分节的深度思考自检）、EPISODE_DURATION_RULE.md（片段时长规则后缀）。
 */
export const CREATION_MODE_DIRECTIVE_ROOTS: Partial<Record<ScriptCreationMode, string>> = {
  story: 'cinema',
  mood: 'atmosphere',
};

/**
 * 审阅 / 修改链的 mode → 深度思考自检节名（THINKING_GUIDES.md 的二级标题）。
 * ⚠️ 必须显式映射：mode 里的 'review' / 'modify' 是**剧本**审阅 / 修改，节名却是 'script-review' /
 * 'script-modify'——直接拿 mode 当节名会查找落空 ⇒ getModeThinkingGuide 返回 null ⇒
 * **静默回落到付费短剧的硬编码指令**（2026-11-29 隔离守卫单测抓到）。
 */
export const REVIEW_THINKING_SECTIONS: Record<
  'review' | 'modify' | 'audience-review' | 'episode-review' | 'episode-modify',
  string
> = {
  review: 'script-review',
  modify: 'script-modify',
  'audience-review': 'script-audience-review',
  'episode-review': 'episode-review',
  'episode-modify': 'episode-modify',
};

/**
 * 「AI 改写单条提示词」里**随创作模式分化**的字段类型。
 * 这些字段的改写契约含创作口径（视线落点、表演密度、首尾帧是否必须有人物/表情），
 * story/mood 读各自 `directives/REWRITE_RULES.md` 的同名节；其余字段类型
 * （avatar / fullbody / voice / scene / prop / global / portrait）是生图与音色的资产契约，
 * 三模式相同，始终用 ai-model.service.ts 里的硬编码版本。
 */
export const REWRITE_MODE_KINDS = ['shot', 'firstFrame', 'lastFrame', 'firstLastFrameVideo'] as const;
const REWRITE_MODE_KIND_SET: ReadonlySet<string> = new Set<string>(REWRITE_MODE_KINDS);

/** 该字段类型的 AI 改写契约是否随创作模式分化（是 ⇒ story/mood 读外置契约） */
export function isModeRewriteKind(kind: string): boolean {
  return REWRITE_MODE_KIND_SET.has(kind);
}

/**
 * 三种创作模式**各有独立模板**的链路——只有这些链路参与按模式路由。
 * 不在表里的通用件（asset-prompt-* / complete-characters / fuse-style / video-* / voice-prompts 等，
 * 没有创作口径，三模式共用 drama/ 下的同一份）**不得被路由**：新模式目录里没有这些文件，
 * 路由过去会静默回落到默认提示词。新增一条「按模式分化」的链路时，先在 cinema/ atmosphere/
 * 各放一份模板，再登记到这里。
 */
export const MODE_ROUTED_CHAINS = [
  'script-generation',
  'script-parsing',
  'script-review',
  'script-modify',
  'script-audience-review',
  'episode-generation',
  'episode-shots-regeneration',
  'episode-synopsis-generation',
  'episode-prompt-review',
  'episode-prompt-modify',
] as const;

const MODE_ROUTED_CHAIN_SET: ReadonlySet<string> = new Set<string>(MODE_ROUTED_CHAINS);

/**
 * 按创作模式改写 promptType 前缀（单一路由入口）：
 * 'drama/<链路>' + story/mood → '<新根>/<链路>'；其余情况原样返回——
 * 缺省 / 未知模式、非 drama 前缀、以及不在 MODE_ROUTED_CHAINS 里的通用件。
 * 调用方一律先 resolve 再 loadPromptTemplate，禁止散落手写路径替换。
 */
export function resolvePromptType(promptType: string, creationMode?: string): string {
  if (!promptType.startsWith('drama/')) return promptType;
  const root = creationMode
    ? CREATION_MODE_PROMPT_ROOTS[creationMode as ScriptCreationMode]
    : undefined;
  if (!root) return promptType;
  const chain = promptType.slice('drama/'.length);
  if (!MODE_ROUTED_CHAIN_SET.has(chain)) return promptType;
  return `${root}/${chain}`;
}

/** 创作模式 → 预设根目录名（presets/<root>/）；未登记模式回落 drama（存量行为） */
export function resolvePresetRoot(creationMode?: string): 'drama' | 'cinema' | 'atmosphere' {
  const root = creationMode
    ? CREATION_MODE_PRESET_ROOTS[creationMode as ScriptCreationMode]
    : undefined;
  return (root || 'drama') as 'drama' | 'cinema' | 'atmosphere';
}

/** 预设文件路径解析：<root>/<fileName>（如 cinema/workflow/genres.json） */
export function resolvePresetPath(fileName: string, creationMode?: string): string {
  return `${resolvePresetRoot(creationMode)}/${fileName}`;
}

/**
 * 剧本类型叠加层模板（assets/prompts 相对路径，不含 .md）。
 * 2026-11-29 三模式隔离后只有 drama 保留叠加层形态（基座+叠加层）；
 * story/mood 已整体迁入 cinema/ atmosphere/ 独立提示词集，不再有叠加层——
 * 用 `null` **显式登记「本模式没有叠加层」**（加载时返回空串，模板 {{#if modeGuide}} 块整体移除）。
 * ⚠️ `null` 与「未登记」是两回事：未登记的非法模式值（如前端传了脏数据）
 * 仍按改造前的存量行为**回退 drama**，不因本次隔离而变成「没有叠加层」。
 */
export const SCRIPT_MODE_OVERLAYS: Record<ScriptCreationMode, string | null> = {
  drama: 'drama/workflow/modes/SHORT_DRAMA',
  story: null,
  mood: null,
};

/**
 * 片段分解叠加层模板（assets/prompts 相对路径，不含 .md）。
 * 2026-11-29 三模式隔离后只有 drama 保留叠加层形态；story/mood 显式登记为 null（无叠加层）。
 */
export const EPISODE_MODE_OVERLAYS: Record<ScriptCreationMode, string | null> = {
  drama: 'drama/workflow/modes/episode/EPISODE_DRAMA',
  story: null,
  mood: null,
};

/**
 * 各创作模式默认注入的创作工艺指南（钩子/付费点类工艺仅付费短剧模式需要）。
 */
export const MODE_CRAFT_GUIDES: Record<ScriptCreationMode, string[]> = {
  drama: DEFAULT_DRAMA_CRAFT_GUIDES,
  story: [],
  mood: [],
};

/** 创意模块短视频类型 id */
export type CreativeVideoType =
  | 'koubo'
  | 'zhongcao'
  | 'juqing'
  | 'vlog'
  | 'ceping'
  | 'jiaocheng';

/**
 * 短视频类型 → 类型叠加层模板（assets/prompts 相对路径，不含 .md）。
 * 叠加层定义该类型的结构模板/口吻人设/形式约束，注入 IDEA_GENERATION 的 {{typeGuide}}。
 * 未知类型回退 koubo（口播）。
 */
export const CREATIVE_TYPE_OVERLAYS: Record<CreativeVideoType, string> = {
  koubo: 'creative/workflow/types/KOUBO',
  zhongcao: 'creative/workflow/types/ZHONGCAO',
  juqing: 'creative/workflow/types/JUQING',
  vlog: 'creative/workflow/types/VLOG',
  ceping: 'creative/workflow/types/CEPING',
  jiaocheng: 'creative/workflow/types/JIAOCHENG',
};

export const PROMPT_TYPE_REGISTRY: Record<string, PromptTypeEntry> = {
  // ============ drama / workflow ============
  'drama/script-generation': {
    description: '短剧剧本生成（钩子集/连载集/大结局）',
    sharedVars: {
      directingCore: 'drama/shared/DIRECTING_CORE',
      // 剧作手艺合同（写作方法层）：场次发动机/因果升级/对白手艺/退出状态/抉择双向…
      // 与生成、核查、修改三条链**同源**，避免"生成写出来了、核查审不出来"。
      scriptCraft: 'drama/shared/SCRIPT_CRAFT',
    },
    requiredVars: [
      'topic',
      'agentType',
      'genreGuide',
      'genreHooks',
      'isEnding',
    ],
  },
  'drama/script-parsing': {
    description:
      '剧本分解为结构化 JSON（角色/场景/时代/关系/形象照/分集纲要 + 视觉风格契约 + 创作模式剧集结构口径 + 剧本类型题材口径）',
    requiredVars: ['previousCharacters', 'styleGuide', 'modeGuide', 'genreGuide'],
  },
  'drama/fuse-style': {
    description:
      '融合画风要求到提示词（2026-11-27 三层架构「融入画风」按钮）：事实描述原样保留 + 画风要点完整落在对象上',
    requiredVars: ['stylePrompt', 'prompt'],
  },
  'drama/script-review': {
    description: '剧本校验审阅（含 AI 味检测维度 + 剧作手艺合同同源口径 + 创作模式叠加层）',
    sharedVars: {
      // 导演核心协议：核查链必须看得到「对白容量口径」——
      // 否则只能按模式密度判"够不够密"，看不出"写下了却装不进 15 秒片段"（成片念经的根因）。
      directingCore: 'drama/shared/DIRECTING_CORE',
      scriptCraft: 'drama/shared/SCRIPT_CRAFT',
    },
    requiredVars: ['summary', 'characterList', 'modeGuide'],
  },
  'drama/script-audience-review': {
    description: '观众审阅：构建目标受众观众 agent，以观众视角审阅剧本并汇总修改建议',
    requiredVars: ['summary', 'audienceList', 'modeGuide'],
  },
  'drama/complete-characters': {
    description: '按缺失角色清单补全角色条目（avatarPrompt/imagePrompt/description）',
    requiredVars: ['missingList'],
  },
  'drama/script-modify': {
    description: '按修改要求输出完整修改后剧本（含反 AI 味红线 + 剧作手艺合同同源口径 + 创作模式叠加层）',
    sharedVars: {
      directingCore: 'drama/shared/DIRECTING_CORE',
      scriptCraft: 'drama/shared/SCRIPT_CRAFT',
    },
    requiredVars: ['summary', 'requirement', 'modeGuide'],
  },
  'drama/asset-prompt-review': {
    description: '角色/场景资产提示词校验审阅',
    requiredVars: ['characters', 'scenes'],
  },
  'drama/asset-prompt-modify': {
    description: '角色/场景资产提示词修改（JSON 输出）',
    requiredVars: ['characters', 'scenes', 'requirement'],
  },
  'drama/asset-prompt-rewrite': {
    description:
      '单条提示词 AI 改写（Step3 卡片「AI改写」按钮）：按改写要求+分解同源上下文（剧本/故事背景/角色关系/资产设定/画风契约）改写一条提示词，纯文本输出',
    requiredVars: [
      'kindLabel',
      'kindRule',
      'originalPrompt',
      'requirement',
      'styleGuide',
      'assetText',
      'eraText',
      'relationshipsText',
      'siblingPromptsText',
    ],
  },
  'drama/episode-generation': {
    description:
      '短剧分镜/片段生成（镜头合同 + 上集状态 + 事件分桶 + 创作模式叠加层 + 视觉风格契约 + 剧本类型题材指引）',
    sharedVars: {
      directingCore: 'drama/shared/DIRECTING_CORE',
      shotLanguage: 'drama/shared/SHOT_LANGUAGE',
    },
    requiredVars: [
      'script',
      'characters',
      'scenes',
      'previousEndingState',
      'eventBuckets',
      'episodeModeGuide',
      'genreGuide',
      'styleGuide',
    ],
  },
  'drama/episode-shots-regeneration': {
    description:
      '单片段按新简介重新生成分镜提示词（命名契约/镜头合同/风格契约/题材指引与整集生成同源，输出单元素 episodes 数组）',
    sharedVars: {
      directingCore: 'drama/shared/DIRECTING_CORE',
      shotLanguage: 'drama/shared/SHOT_LANGUAGE',
    },
    requiredVars: [
      'title',
      'description',
      'characters',
      'scenes',
      'props',
      'episodeModeGuide',
      'genreGuide',
    ],
  },
  'drama/episode-synopsis-generation': {
    description: '一句话故事描述 → 片段简介（80-150字自含概述，场景/角色名逐字取自清单，输出纯文本）',
    requiredVars: ['scenes', 'characters'],
  },
  'drama/episode-prompt-review': {
    description:
      '片段提示词校验审阅（含连续性/AI 味/视线锚定/微表情强度/秒数节奏维度；episodeModeGuide 可选——有则按创作模式核对节奏）',
    // 2026-11-12 复核修正：核查链原本**不注入**共享合同 ⇒ 审阅模型看不到
    // 「前景可留空」「特写按剧情需要」这些新口径 ⇒ 会把合法的新产出判成缺项、
    // 把存量片段刷出大批假问题。注入后与生成链同源。
    sharedVars: {
      directingCore: 'drama/shared/DIRECTING_CORE',
      shotLanguage: 'drama/shared/SHOT_LANGUAGE',
    },
    requiredVars: ['characters', 'episodes', 'episodeModeGuide'],
  },
  'drama/episode-prompt-modify': {
    description: '片段提示词修改（JSON 输出，含镜头合同/反 AI 味约束）',
    sharedVars: {
      directingCore: 'drama/shared/DIRECTING_CORE',
      shotLanguage: 'drama/shared/SHOT_LANGUAGE',
    },
    requiredVars: ['characters', 'episodes', 'requirement', 'episodeModeGuide'],
  },
  'drama/video-negatives': {
    description: '视频生成禁止项（追加到视频提示词末尾）',
  },
  'drama/video-audio-directive': {
    description: '视频音频业务口径（仅追加到 H3 Context-IR 出口，不进 IR 输入）',
  },

  // ============ drama / instant ============
  'drama/scene-shots-generation': {
    description: '即时创作：场景分镜生成（轻量版镜头合同）',
    sharedVars: {
      directingCore: 'drama/shared/DIRECTING_CORE',
      shotLanguage: 'drama/shared/SHOT_LANGUAGE',
    },
  },
  'drama/character-portrait': {
    description: '即时创作：角色形象照生成提示词',
  },

  // ============ cinema / 电影叙事（原 story 模式，2026-11-29 独立提示词集） ============
  // 结构与 drama 同构；代码层经 resolvePromptType('drama/<链路>', 'story') 路由到 cinema/<链路>。
  // 通用件（画风契约 / 资产提示词审阅与修改 / 补全角色 / 融合画风）仍走 drama/*（无创作口径）。
  'cinema/script-generation': {
    description: '电影叙事·剧本生成（画面先于语言；节拍=一个可见的转变；零对白合法）',
    sharedVars: {
      directingCore: 'cinema/shared/DIRECTING_CORE',
      scriptCraft: 'cinema/shared/SCRIPT_CRAFT',
    },
    requiredVars: ['topic'],
  },
  'cinema/script-parsing': {
    description:
      '电影叙事·剧本分解为结构化 JSON（角色增写欲望/身体与说话方式/本段弧光；场景增写光源逻辑；道具门槛放宽；thisEpisode 逐拍覆盖）',
    requiredVars: ['previousCharacters', 'styleGuide', 'genreGuide'],
  },
  'cinema/script-review': {
    description: '电影叙事·剧本审阅（剧本医生视角：人物/选择/因果/画面叙事/解释性对白；不查对白密度与钩子）',
    sharedVars: {
      directingCore: 'cinema/shared/DIRECTING_CORE',
      scriptCraft: 'cinema/shared/SCRIPT_CRAFT',
    },
    requiredVars: ['summary', 'characterList'],
  },
  'cinema/script-audience-review': {
    description: '电影叙事·观众审阅（影迷/普通观众/挑剔观众：沉浸感/可信度/出戏点/余味）',
    requiredVars: ['summary', 'audienceList'],
  },
  'cinema/script-modify': {
    description: '电影叙事·剧本修改（守住画面先于语言；不加对白不加争吵；改戏不改坏价值转变与退出状态）',
    sharedVars: {
      directingCore: 'cinema/shared/DIRECTING_CORE',
      scriptCraft: 'cinema/shared/SCRIPT_CRAFT',
    },
    requiredVars: ['summary', 'requirement'],
  },
  'cinema/episode-generation': {
    description: '电影叙事·片段分镜生成（一拍一集；先当导演再写镜头；衔接由导演决定接或切）',
    sharedVars: {
      directingCore: 'cinema/shared/DIRECTING_CORE',
      shotLanguage: 'cinema/shared/SHOT_LANGUAGE',
    },
    requiredVars: ['script', 'characters', 'scenes', 'previousEndingState', 'eventBuckets', 'styleGuide'],
  },
  'cinema/episode-shots-regeneration': {
    description: '电影叙事·单片段按新简介重新生成分镜（输出契约与整集生成同源）',
    sharedVars: {
      directingCore: 'cinema/shared/DIRECTING_CORE',
      shotLanguage: 'cinema/shared/SHOT_LANGUAGE',
    },
    requiredVars: ['title', 'description', 'characters', 'scenes', 'props'],
  },
  'cinema/episode-synopsis-generation': {
    description: '电影叙事·一句话描述 → 片段简介（画面叙事；不添台词）',
    requiredVars: ['scenes', 'characters'],
  },
  'cinema/episode-prompt-review': {
    description: '电影叙事·片段提示词审阅（覆盖/命名/对白归属/镜头设计/表演/接与切；不查台词密度）',
    sharedVars: {
      directingCore: 'cinema/shared/DIRECTING_CORE',
      shotLanguage: 'cinema/shared/SHOT_LANGUAGE',
    },
    requiredVars: ['characters', 'episodes'],
  },
  'cinema/episode-prompt-modify': {
    description: '电影叙事·片段提示词修改（JSON 输出；保留镜头决策与形象照标签）',
    sharedVars: {
      directingCore: 'cinema/shared/DIRECTING_CORE',
      shotLanguage: 'cinema/shared/SHOT_LANGUAGE',
    },
    requiredVars: ['characters', 'episodes', 'requirement'],
  },

  // ============ atmosphere / 氛围影像（原 mood 模式，2026-11-29 独立提示词集） ============
  'atmosphere/script-generation': {
    description: '氛围影像·剧本生成（情绪只住在光/材质/运动/声音里；每拍有变化；意象变奏；可全片无人）',
    sharedVars: {
      directingCore: 'atmosphere/shared/DIRECTING_CORE',
      scriptCraft: 'atmosphere/shared/SCRIPT_CRAFT',
    },
    requiredVars: ['topic'],
  },
  'atmosphere/script-parsing': {
    description: '氛围影像·剧本分解为结构化 JSON（入画才算出场人物；无人时空数组；道具=核心意象）',
    requiredVars: ['previousCharacters', 'styleGuide', 'genreGuide'],
  },
  'atmosphere/script-review': {
    description: '氛围影像·剧本审阅（情绪与影像审稿人：核心情绪/曲线/每拍变化/意象/感官具体性/空词）',
    sharedVars: {
      directingCore: 'atmosphere/shared/DIRECTING_CORE',
      scriptCraft: 'atmosphere/shared/SCRIPT_CRAFT',
    },
    requiredVars: ['summary', 'characterList'],
  },
  'atmosphere/script-audience-review': {
    description: '氛围影像·观众审阅（有没有被情绪包围/愿不愿意继续看；不按叙事标准判）',
    requiredVars: ['summary', 'audienceList'],
  },
  'atmosphere/script-modify': {
    description: '氛围影像·剧本修改（不加人物不加台词不加情节；守住光与意象）',
    sharedVars: {
      directingCore: 'atmosphere/shared/DIRECTING_CORE',
      scriptCraft: 'atmosphere/shared/SCRIPT_CRAFT',
    },
    requiredVars: ['summary', 'requirement'],
  },
  'atmosphere/episode-generation': {
    description: '氛围影像·片段分镜生成（长镜优先；光的行为是内容；无人则零角色令牌）',
    sharedVars: {
      directingCore: 'atmosphere/shared/DIRECTING_CORE',
      shotLanguage: 'atmosphere/shared/SHOT_LANGUAGE',
    },
    requiredVars: ['script', 'characters', 'scenes', 'previousEndingState', 'eventBuckets', 'styleGuide'],
  },
  'atmosphere/episode-shots-regeneration': {
    description: '氛围影像·单片段按新简介重新生成分镜（输出契约与整集生成同源）',
    sharedVars: {
      directingCore: 'atmosphere/shared/DIRECTING_CORE',
      shotLanguage: 'atmosphere/shared/SHOT_LANGUAGE',
    },
    requiredVars: ['title', 'description', 'characters', 'scenes', 'props'],
  },
  'atmosphere/episode-synopsis-generation': {
    description: '氛围影像·一句话描述 → 片段简介（只写看得见听得见的；零角色时不安排人物入画）',
    requiredVars: ['scenes', 'characters'],
  },
  'atmosphere/episode-prompt-review': {
    description: '氛围影像·片段提示词审阅（光与运动/声音层次/空词/接与切；空镜长镜合法）',
    sharedVars: {
      directingCore: 'atmosphere/shared/DIRECTING_CORE',
      shotLanguage: 'atmosphere/shared/SHOT_LANGUAGE',
    },
    requiredVars: ['characters', 'episodes'],
  },
  'atmosphere/episode-prompt-modify': {
    description: '氛围影像·片段提示词修改（JSON 输出；零角色清单时画面不得出现人物）',
    sharedVars: {
      directingCore: 'atmosphere/shared/DIRECTING_CORE',
      shotLanguage: 'atmosphere/shared/SHOT_LANGUAGE',
    },
    requiredVars: ['characters', 'episodes', 'requirement'],
  },

  // ============ 其他业务线（登记用途，无共享注入） ============
  'music/lyrics-generation': {
    description: '音乐歌词生成',
    requiredVars: ['prompt', 'style', 'mood'],
  },
  'music/minimax-music-prompts': {
    description:
      'MiniMax Music 3 音乐提示词生成（结构化 caption：Global Metadata/Mood/Instruments/Vocals/Production）',
    requiredVars: [
      'creationMode',
      'genre',
      'agentType',
      'subStyle',
      'artStyle',
      'summary',
      'types',
    ],
  },
  'music/drama-music-prompts': {
    description:
      '短剧音乐提示词生成（按配乐类型目录逐类产出 AI 音乐模型可用的提示词）',
    requiredVars: [
      'creationMode',
      'genre',
      'agentType',
      'subStyle',
      'artStyle',
      'summary',
      'types',
    ],
  },
  'video/anti-ai-suffix': {
    description: '视频生成反 AI 味全局后缀',
  },
  'mv2/mv-script-generation': {
    description: 'MV 脚本生成',
  },
  'mv2/avatar': {
    description: 'MV2 头像生成提示词',
  },
  'mv2/singer-portrait': {
    description: 'MV2 歌手形象照提示词',
  },
  'mv2/singer-multiview': {
    description: 'MV2 歌手多视图提示词',
  },
  'mv2/singer-scene': {
    description: 'MV2 歌手场景提示词',
  },
  'advertisement2/analyze-storyboard': {
    description: '广告分镜分析',
  },
  'advertisement2/generate-actor-prompts': {
    description: '广告演员提示词生成',
  },
  'advertisement2/generate-brief': {
    description: '广告创意简报生成',
  },
  'advertisement2/generate-scene-prompts': {
    description: '广告场景提示词生成',
  },
  'advertisement2/review-brief': {
    description: '广告创意方案校验审阅（概念/脚本/旁白）',
  },
  'advertisement2/modify-brief': {
    description: '广告创意方案按修改要求修改（输出 JSON）',
  },
  'advertisement2/review-storyboard': {
    description: '广告分镜校验审阅',
  },
  'advertisement2/modify-storyboard': {
    description: '广告分镜按修改要求修改（输出 segments JSON）',
  },

  // ============ creative / 短视频创意 ============
  'creative/idea-generation': {
    description: '短视频创意生成（主框架 + 类型叠加层 + 时长/平台/子类型参数）',
    requiredVars: [
      'topic',
      'typeGuide',
      'durationGuide',
      'subTypeHint',
      'platformGuide',
    ],
  },
};

/** 查询注册表条目（未注册返回 undefined） */
export function getPromptTypeEntry(
  promptType: string,
): PromptTypeEntry | undefined {
  return PROMPT_TYPE_REGISTRY[promptType];
}
