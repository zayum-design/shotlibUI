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
 * 创作模式 → 结构叠加层模板（assets/prompts 相对路径，不含 .md）。
 * 叠加层定义剧集结构/幕标题/节拍功能/开场与结尾规则，注入 SCRIPT_GENERATION 的 {{modeGuide}}。
 * 新增模式只需添加 md 文件并在此登记一行。
 */
export const SCRIPT_MODE_OVERLAYS: Record<ScriptCreationMode, string> = {
  drama: 'drama/workflow/modes/SHORT_DRAMA',
  story: 'drama/workflow/modes/STORY',
  mood: 'drama/workflow/modes/MOOD',
};

/**
 * 创作模式 → 片段分解叠加层模板（assets/prompts 相对路径，不含 .md）。
 * 叠加层定义片段拆分/结尾档案/对白密度/空镜政策的模式分化规则，
 * 注入 EPISODE_GENERATION 的 {{episodeModeGuide}}；与基座冲突处以叠加层为准。
 * 新增模式只需添加 md 文件并在此登记一行。
 */
export const EPISODE_MODE_OVERLAYS: Record<ScriptCreationMode, string> = {
  drama: 'drama/workflow/modes/episode/EPISODE_DRAMA',
  story: 'drama/workflow/modes/episode/EPISODE_STORY',
  mood: 'drama/workflow/modes/episode/EPISODE_MOOD',
};

/**
 * 各创作模式默认注入的创作工艺指南（钩子/付费点类工艺仅付费短剧模式需要）。
 */
export const MODE_CRAFT_GUIDES: Record<ScriptCreationMode, string[]> = {
  drama: DEFAULT_DRAMA_CRAFT_GUIDES,
  story: ['short-drama-rhythm'],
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
