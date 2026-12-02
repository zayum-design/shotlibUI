/**
 * AI 模型服务相关的 DTO 和接口
 */

export interface AIModel {
  id: string;
  name: string;
  type: 'text' | 'image' | 'video' | 'music' | 'voice';
}

export interface ScriptGenerationOptions {
  topic: string;
  agentType?: string;
  subStyleHint?: string;
  skills?: string[];
  isEnding?: boolean;
  /** 剧本类型ID（对应 genres.json 预设） */
  genre?: string;
  /** 剧本类型专属创作指引（由 controller 从 genres.json 解析后注入系统提示词） */
  genreGuide?: string;
  /** 剧本类型对应的短剧创作工艺库内容（钩子/开场/节奏等，由 controller 按题材注入） */
  genreHooks?: string;
  /** 创作模式：drama(付费短剧，默认) / story(故事短片) / mood(氛围情绪短片) */
  creationMode?: string;
  /** 视觉风格契约（step1 电影风格/子风格/画风解析文本，模板 {{#if styleGuide}} 注入；
   *  缺省为空串时条件块整体移除，存量行为不变） */
  styleGuide?: string;
}

/** 短视频创意生成选项（创意模块 idea-generation） */
export interface CreativeIdeaOptions {
  /** 创意主题/方向（一句话概念/产品/现象/完整故事文本） */
  topic: string;
  /** 短视频类型 id（对应 presets/creative/video-types.json 的 types[].id） */
  videoType?: string;
  /** 子类型指引文案（由 controller 从预设 subTypes[].promptHint 解析后注入） */
  subTypeHint?: string;
  /** 时长契约文案（由 controller 从预设 durationTiers[].promptGuide 解析后注入） */
  durationGuide?: string;
  /** 目标平台口吻文案（由 controller 从预设 platforms[].promptHint 解析后注入） */
  platformGuide?: string;
}

export interface ScriptParsingOptions {
  script: string;
  /** 前面分集已确立的角色清单（name+age），供解析时判定同名角色是否跨年龄桶，
   * 跨桶则按「姓名-年龄段」拆分命名（续集时间跨度场景，如「13年后」） */
  previousCharacters?: Array<{ name: string; age?: string }>;
  /** 视觉风格契约（step1 电影风格/子风格/画风解析文本）：注入剧本解析提示词，
   *  使产出的角色 avatarPrompt/imagePrompt/形象照 prompt/sceneStylePrompt 与全片风格一致 */
  styleGuide?: string;
  /** 创作模式（项目级）:drama/story/mood —— 决定注入哪个「剧本生成侧」模式叠加层
   *  （SCRIPT_MODE_OVERLAYS），其剧集结构/幕标题/节拍功能口径决定分集纲要
   *  episodeOutlines 的 dramaticFunction / emotionalArc / cliffhanger 形态 */
  creationMode?: string;
  /** 剧本类型 id（项目级）：注入「剧本类型指引」块（题材爽点/必备元素/节奏悬念/禁忌），
   *  影响角色场景道具的提取口径与分集纲要的题材贴合度 */
  genre?: string;
  /** 画风素材要求（2026-11-27 架构改造）：step1 画风的 5 份素材 md 正向文本
   *  （avatar/views/portrait/scene/prop），注入剧本解析提示词，由大模型把画风要求
   *  直接写入返回的图片提示词字段；后端再按渲染态锚词做确定性兜底追加 */
  styleAssets?: Record<string, string>;
}

/** 校验审阅产出的角色清单修订建议（缺失角色 + 跨桶改名） */
export interface CharacterRevisionSuggestions {
  missingCharacters: Array<{
    name: string;
    age?: string;
    gender?: string;
    stage?: string;
    description?: string;
    firstAppearance?: string;
  }>;
  renames: Array<{
    from: string;
    to: string;
    reason?: string;
  }>;
}

// 片段生成相关接口
export interface EpisodeGenerationOptions {
  script: string;
  characters?: any[];
  scenes?: any[];
  /** 道具列表（分镜提示词通过【道具:名】标记引用，imageUrl 供参考图关联） */
  props?: any[];
  /** 上一集结尾状态（由后端从分集数据提取注入，首集为空） */
  previousEndingState?: string;
  /** 本集事件分桶文本（事件密度防火墙，由前端按剧本分解的分集纲要传入） */
  eventBuckets?: string;
  /** 片段时长上限（秒）:15 或 30,30s 仅长片段模型（如 seedance2.5）支持。默认 15 */
  maxEpisodeDuration?: number;
  /** 创作模式（项目级）:drama(付费短剧，默认) / story(故事短片) / mood(氛围情绪短片)，
   * 决定片段分解提示词注入哪个模式叠加层（EPISODE_MODE_OVERLAYS） */
  creationMode?: string;
  /** 剧本类型 id（项目级，step1 选择）：片段分解提示词按题材注入「剧本类型指引」
   *  块（PromptLoaderService.loadGenreGuide 解析 genres.json 的 promptGuide）；
   *  缺省/未命中 → 空串 → 模板 {{#if genreGuide}} 块整体移除（存量行为不变） */
  genre?: string;
  /** 视觉风格契约（step1 电影风格/子风格/画风解析文本，模板 {{#if styleGuide}} 注入；
   *  缺省为空串时条件块整体移除，存量行为不变） */
  styleGuide?: string;
  /** 项目画幅（9:16 / 16:9 / 1:1 / 21:9）。模板 {{#if aspectRatioGuide}} 注入画幅镜头合同；
   *  缺省 → 不注入（行为退化为改动前）。前端传的值必须与视频提交用的 ratio 同源，
   *  否则「分镜怎么写」与「视频怎么出」会不一致（2026-11-06 画幅镜头合同） */
  aspectRatio?: string;
}

/**
 * 单片段按新简介重新生成分镜（与整集生成共用 enrich 单 episode 富化，产物同构）。
 * LLM 清单由前端按当前分集 activeIds 过滤+精简（命名契约逐字要求与整集一致）。
 */
export interface EpisodeShotsRegenerationOptions {
  /** 目标片段原标题（模板展示用，LLM 可微调但不得改剧情） */
  title?: string;
  /** 用户修改后的片段简介（唯一剧情来源） */
  description: string;
  /** 片段在整集中的真实下标（衍生判定/默认标题回退用，必须传真实值） */
  episodeIndex: number;
  characters?: any[];
  scenes?: any[];
  props?: any[];
  /** 本集事件分桶文本（可选，事件密度防火墙） */
  eventBuckets?: string;
  /** 上一片段结尾定格（首镜承接锚点，可选） */
  anchorPrevious?: string;
  /** 下一片段首帧定格（末镜衔接锚点，可选） */
  anchorNext?: string;
  /** 片段时长上限（秒）:15 或 30。默认 15 */
  maxEpisodeDuration?: number;
  /** 创作模式叠加层（drama/story/mood，缺省 drama） */
  creationMode?: string;
  /** 剧本类型 id（项目级）：单片段重生成与整集生成同源，注入「剧本类型指引」块 */
  genre?: string;
  /** 视觉风格契约（可选） */
  styleGuide?: string;
  /** 项目画幅（9:16 / 16:9 / 1:1 / 21:9），注入画幅镜头合同；缺省 → 不注入 */
  aspectRatio?: string;
}

/**
 * 一句话故事描述 → 片段简介（Step4 片段卡片「生成简介」按钮）。
 * 场景/角色清单仅提供名称与描述（简介不引用形象照，无需形象照字段）。
 */
export interface EpisodeSynopsisOptions {
  /** 用户的一句话故事描述（唯一剧情来源，扩写不得改变其事实） */
  idea: string;
  /** 场景清单（名称+描述，简介中的场景名逐字取自此处） */
  scenes?: any[];
  /** 角色清单（名称+年龄+描述，简介中的角色名逐字取自此处） */
  characters?: any[];
  /** 创作模式（drama/story/mood，缺省 drama）：story/mood 渲染各自模式的简介模板 */
  creationMode?: string;
}

export interface LyricsGenerationOptions {
  prompt: string;
  style?: string;
  mood?: string;
}

// 角色信息接口（包含头像）
export interface CharacterInfo {
  id: string;
  name: string;
  description?: string;
  /** 角色年龄（年龄阶段拆分角色用于区分童年/成年等） */
  age?: string;
  avatarUrl?: string;
  fullBodyUrl?: string;
}

// 场景信息接口（包含图片）
export interface SceneInfo {
  id: string;
  name: string;
  description?: string;
  imageUrl?: string;
}

export interface Shot {
  id: string;
  duration: number;
  cameraMovements: string[];
  shotType: string;
  cameraAngle: string;
  lighting: string;
  mood: string;
  prompt: string; // 分镜提示词，对白内容已嵌入其中
  referencePrompt?: string;
  rawReferencePrompt?: string;
  dialogue?: string; // 分镜对白（与 prompt 中 {} 内文字一致；无对白时为空字符串）
}

export interface Episode {
  id: string;
  title: string;
  description: string;
  videoPrompt: string;
  rawVideoPrompt?: string;
  /**
   * 片段主体清单(2026-11-11):本片段用到的角色/场景/道具,
   * 以及角色在本片段使用的形象照名 —— IR 产出时确定,随片段数据下发并落库。
   * 前端据此生成「前置提示词」(主体描述 + 参考图绑定),不再从分镜文本反解。
   */
  subjects?: import('../../utils/episode-subject.util').EpisodeSubjectSpec[];
  model: string;
  shots: Shot[];
  firstFramePrompt?: string;
  lastFramePrompt?: string;
  firstLastFrameVideoPrompt?: string;
  firstFrameDialogue?: string;
  lastFrameDialogue?: string;
  /** 衍生片段标记：与上一片段同场景且时间紧接延续（LLM 输出 continuesFromPrevious 转换而来） */
  isDerivative?: boolean;
  /** 衍生适用性四项自检（LLM 输出 continuity 透传，供前端展示/二次校验）：
   *  同场景只是必要条件——同场景但换人物组/时间跳跃/上段结尾已收束均不可衍生（串脸/硬接穿帮） */
  continuity?: {
    sameScene: boolean;
    sameCast: boolean;
    timeContinuous: boolean;
    anchorEnding: boolean;
  };
}
