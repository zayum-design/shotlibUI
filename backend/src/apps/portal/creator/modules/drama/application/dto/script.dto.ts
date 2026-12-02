import { ApiProperty } from '@nestjs/swagger';
import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsArray,
  MinLength,
  IsBoolean,
  ArrayMinSize,
  ArrayMaxSize,
  ValidateNested,
  IsObject,
} from 'class-validator';
import { Type } from 'class-transformer';

export class GenerateScriptRequest {
  @ApiProperty({ example: '都市悬疑爱情故事', description: '剧本主题' })
  @IsNotEmpty()
  @IsString()
  @MinLength(1)
  topic: string;

  @ApiProperty({
    example: 'gpt-4',
    description: '使用的AI模型',
    required: false,
  })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiProperty({
    example: '创作型',
    description: '智能体类型',
    required: false,
  })
  @IsOptional()
  @IsString()
  agentType?: string;

  @ApiProperty({
    example: ['情节设计', '对话生成'],
    description: '技能列表',
    required: false,
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  skills?: string[];

  @ApiProperty({
    example: false,
    description: '是否仅返回预览信息',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  preview?: boolean;

  @ApiProperty({
    example: false,
    description: '是否异步执行（返回 jobId）',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  async?: boolean;

  @ApiProperty({
    example: 'realism_urban',
    description: '子风格ID（可选）',
    required: false,
  })
  @IsOptional()
  @IsString()
  subStyle?: string;

  @ApiProperty({
    example: 'cinematic',
    description: '画风ID（可选）',
    required: false,
  })
  @IsOptional()
  @IsString()
  artStyle?: string;

  @ApiProperty({
    example: 'urban-sweet',
    description: '剧本类型ID（可选，对应 genres 预设，决定类型专属创作指引）',
    required: false,
  })
  @IsOptional()
  @IsString()
  genre?: string;

  @ApiProperty({
    example: false,
    description: '是否为大结局（本集作为最终集收尾）',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  isEnding?: boolean;

  @ApiProperty({
    example: 'drama',
    description:
      '创作模式：drama(付费短剧，默认) / story(故事短片) / mood(氛围情绪短片)',
    required: false,
  })
  @IsOptional()
  @IsString()
  creationMode?: string;

  @ApiProperty({
    example: 'proj-xxx',
    description:
      '项目ID（可选；异步队列模式随任务入队透传，供刷新/关浏览器后按项目反查任务找回）',
    required: false,
  })
  @IsOptional()
  @IsString()
  projectId?: string;
}

export class GenerateScriptResponse {
  @ApiProperty({ example: true, description: '请求是否成功' })
  success: boolean;

  @ApiProperty({
    example: {
      script: '第一幕\n场景：繁华都市的街道...',
      summary:
        '年轻女记者在调查企业家时意外发现关键证据，却被神秘人跟踪，最终陷入生死危机。',
    },
    description: '返回的数据',
    type: Object,
  })
  data: {
    script: string;
    summary?: string;
  };
}

export class ReviewScriptRequest {
  @ApiProperty({
    example: '第一幕\n场景：繁华都市的街道...',
    description: '待校验/修改的剧本内容',
  })
  @IsNotEmpty()
  @IsString()
  @MinLength(1)
  script: string;

  @ApiProperty({
    example: '年轻女记者在调查企业家时意外发现关键证据...',
    description: '故事梗概（校验审阅的对照依据）',
    required: false,
  })
  @IsOptional()
  @IsString()
  summary?: string;

  @ApiProperty({
    example: 'review',
    description:
      '模式：review=校验审阅，modify=按要求修改剧本，audience-review=观众审阅（构建目标受众观众 agent 审阅）',
    enum: ['review', 'modify', 'audience-review'],
  })
  @IsNotEmpty()
  @IsString()
  mode: 'review' | 'modify' | 'audience-review';

  @ApiProperty({
    example: '把第二幕的冲突加强，让女主更主动',
    description: '修改要求（mode=modify 时必填）',
    required: false,
  })
  @IsOptional()
  @IsString()
  requirement?: string;

  @ApiProperty({
    example: ['都市职场女性', '下沉市场中老年'],
    description: '目标受众群体（mode=audience-review 时必填，构建观众 agent 的画像依据）',
    required: false,
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  audiences?: string[];

  @ApiProperty({
    example: 'drama',
    description: '创作模式（drama/story/mood），影响校验的节奏评判标准',
    required: false,
  })
  @IsOptional()
  @IsString()
  creationMode?: string;

  @ApiProperty({
    example: 'gpt-4',
    description: '使用的AI模型',
    required: false,
  })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiProperty({
    example: false,
    description: '是否异步执行（返回 jobId）',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  async?: boolean;

  @ApiProperty({
    example: [{ name: '林小满-童年', age: '8岁', gender: '女', description: '...' }],
    description:
      '当前角色清单（mode=review 时用于角色覆盖检测：剧本中出现但清单缺失的人物、年龄段与名称不符的角色）',
    required: false,
    type: () => [ReviewCharacterRefDto],
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ReviewCharacterRefDto)
  characters?: ReviewCharacterRefDto[];

  @ApiProperty({
    example: 'proj-xxx',
    description:
      '项目ID（可选；异步队列模式随任务入队透传，供刷新/关浏览器后按项目反查任务找回）',
    required: false,
  })
  @IsOptional()
  @IsString()
  projectId?: string;
}

/** 校验审阅引用的角色清单条目（只读引用，最小字段集） */
export class ReviewCharacterRefDto {
  @ApiProperty({ example: '林小满-童年', description: '角色名（含年龄阶段后缀）' })
  @IsNotEmpty()
  @IsString()
  name: string;

  @ApiProperty({ example: '8岁', description: '角色年龄', required: false })
  @IsOptional()
  @IsString()
  age?: string;

  @ApiProperty({ example: '女', description: '角色性别', required: false })
  @IsOptional()
  @IsString()
  gender?: string;

  @ApiProperty({ example: '农村小女孩，倔强护母', description: '角色设定简介', required: false })
  @IsOptional()
  @IsString()
  description?: string;
}

/** 待补充的缺失角色条目（由校验审阅报告产出，经用户确认后提交） */
export class MissingCharacterDto {
  @ApiProperty({ example: '王老汉', description: '角色名' })
  @IsNotEmpty()
  @IsString()
  name: string;

  @ApiProperty({ example: '60岁', description: '角色年龄', required: false })
  @IsOptional()
  @IsString()
  age?: string;

  @ApiProperty({ example: '男', description: '角色性别', required: false })
  @IsOptional()
  @IsString()
  gender?: string;

  @ApiProperty({ example: '老年', description: '年龄阶段（童年/少年/青年/中年/晚年），拆分角色命名用', required: false })
  @IsOptional()
  @IsString()
  stage?: string;

  @ApiProperty({ example: '留守老人，朴实执拗', description: '角色设定简介', required: false })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({ example: '第二幕 营业厅', description: '剧本中首次出场位置', required: false })
  @IsOptional()
  @IsString()
  firstAppearance?: string;
}

export class CompleteCharactersRequest {
  @ApiProperty({
    example: '第一幕\n场景：...',
    description: '剧本正文（供模型推断缺失角色的设定与提示词）',
  })
  @IsNotEmpty()
  @IsString()
  script: string;

  @ApiProperty({
    description: '待补充的缺失角色列表',
    type: () => [MissingCharacterDto],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => MissingCharacterDto)
  missing: MissingCharacterDto[];

  @ApiProperty({
    example: 'gpt-4',
    description: '使用的AI模型',
    required: false,
  })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiProperty({
    example: 'realism',
    description: '电影风格 id（step1 选择，解析为 styleGuide 使补全角色提示词与全片风格一致）',
    required: false,
  })
  @IsOptional()
  @IsString()
  agentType?: string;

  @ApiProperty({
    example: 'realism_urban',
    description: '子风格 id（step1 选择，随 agentType 一起解析 styleGuide）',
    required: false,
  })
  @IsOptional()
  @IsString()
  subStyle?: string;

  @ApiProperty({
    example: 'cinematic',
    description: '画风 id（step1 选择，随 agentType 一起解析 styleGuide）',
    required: false,
  })
  @IsOptional()
  @IsString()
  artStyle?: string;
}

export class VoicePromptCharacterDto {
  @ApiProperty({ example: '桂英', description: '角色名' })
  @IsNotEmpty()
  @IsString()
  name: string;

  @ApiProperty({ example: '女', description: '角色性别（男/女）', required: false })
  @IsOptional()
  @IsString()
  gender?: string;

  @ApiProperty({
    example: '28岁，农村家庭主妇，性子硬、能扛、护孩子',
    description: '角色设定简介',
    required: false,
  })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({
    description: '台词摘录（供模型挑选示例台词）',
    required: false,
  })
  @IsOptional()
  @IsArray()
  sampleLines?: string[];
}

export class GenerateVoicePromptsRequest {
  @ApiProperty({
    description: '待生成音色提示词的角色列表',
    type: () => VoicePromptCharacterDto,
    isArray: true,
  })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => VoicePromptCharacterDto)
  characters: VoicePromptCharacterDto[];

  @ApiProperty({
    example: '农村家庭妇女在困境中守护孩子的故事...',
    description: '剧情梗概（供模型理解角色语境）',
    required: false,
  })
  @IsOptional()
  @IsString()
  summary?: string;

  @ApiProperty({
    example: 'deepseek',
    description: '文本模型ID（默认 deepseek）',
    required: false,
  })
  @IsOptional()
  @IsString()
  model?: string;
}

export class ReviewAssetsRequest {
  @ApiProperty({
    example: '第一幕\n场景：繁华都市的街道...',
    description: '剧本正文（校验/修改提示词的对照依据）',
  })
  @IsNotEmpty()
  @IsString()
  @MinLength(1)
  script: string;

  @ApiProperty({
    description:
      '分解产出的角色数组（含 name/description/imagePrompt/avatarPrompt/voicePrompt 等）',
    type: [Object],
  })
  @IsArray()
  characters: any[];

  @ApiProperty({
    description: '分解产出的场景数组（含 name/description/imagePrompt 等）',
    type: [Object],
  })
  @IsArray()
  scenes: any[];

  @ApiProperty({
    example: 'review',
    description: '模式：review=校验审阅，modify=按要求修改提示词',
    enum: ['review', 'modify'],
  })
  @IsNotEmpty()
  @IsString()
  mode: 'review' | 'modify';

  @ApiProperty({
    example: '把所有角色的形象提示词统一为写实风格',
    description: '修改要求（mode=modify 时必填）',
    required: false,
  })
  @IsOptional()
  @IsString()
  requirement?: string;

  @ApiProperty({
    example: 'gpt-4',
    description: '使用的AI模型',
    required: false,
  })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiProperty({
    example: false,
    description: '是否异步执行（返回 jobId）',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  async?: boolean;

  @ApiProperty({
    example: 'proj-xxx',
    description:
      '项目ID（可选；异步队列模式随任务入队透传，供刷新/关浏览器后按项目反查任务找回）',
    required: false,
  })
  @IsOptional()
  @IsString()
  projectId?: string;
}

export class ReviewEpisodesRequest {
  @ApiProperty({
    example: '第一幕\n场景：繁华都市的街道...',
    description: '剧本正文（校验/修改提示词的对照依据）',
  })
  @IsNotEmpty()
  @IsString()
  @MinLength(1)
  script: string;

  @ApiProperty({
    description:
      '片段数组（含 id/title/description/videoPrompt/firstFramePrompt/lastFramePrompt/firstLastFrameVideoPrompt/shots）',
    type: [Object],
  })
  @IsArray()
  episodes: any[];

  @ApiProperty({
    description:
      '角色数组（含 id/name/fullBodyImages），用于校验/修正 @<portrait> 标签的 character-id 归属',
    type: [Object],
    required: false,
  })
  @IsOptional()
  @IsArray()
  characters?: any[];

  @ApiProperty({
    example: 'drama',
    description:
      '创作模式（drama 付费短剧 / story 故事短片 / mood 氛围情绪短片）。' +
      '用于把该模式的片段分解结构规则注入校验/修改提示词——' +
      '审阅时按它核对分镜秒数分配与节奏是否合规；缺省则不注入，行为与改动前一致',
    required: false,
  })
  @IsOptional()
  @IsString()
  creationMode?: string;

  @ApiProperty({
    example: 'review',
    description: '模式：review=校验审阅，modify=按要求修改提示词',
    enum: ['review', 'modify'],
  })
  @IsNotEmpty()
  @IsString()
  mode: 'review' | 'modify';

  @ApiProperty({
    example: '把所有视频提示词的运镜改得更激进一些',
    description: '修改要求（mode=modify 时必填）',
    required: false,
  })
  @IsOptional()
  @IsString()
  requirement?: string;

  @ApiProperty({
    example: 'gpt-4',
    description: '使用的AI模型',
    required: false,
  })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiProperty({
    example: false,
    description: '是否异步执行（返回 jobId）',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  async?: boolean;

  @ApiProperty({
    example: 'proj-xxx',
    description:
      '项目ID（可选；异步队列模式随任务入队透传，供刷新/关浏览器后按项目反查任务找回）',
    required: false,
  })
  @IsOptional()
  @IsString()
  projectId?: string;
}

/**
 * 融合画风要求到提示词（2026-11-27 三层架构「融入画风」按钮）
 */
export class FuseStyleRequest {
  @ApiProperty({
    example: '中年古装男人大头照，参考车保罗面部特征，夸张拉长脸型…',
    description: '原提示词（事实描述，融合后不删改）',
  })
  @IsNotEmpty()
  @IsString()
  prompt: string;

  @ApiProperty({
    example: '三渲二卡通渲染（cel-shading），上美影《天书奇谭》式复古国风…',
    description: '画风要求（对应素材的画风描述，来自 GET art-style-prompts）',
  })
  @IsNotEmpty()
  @IsString()
  stylePrompt: string;

  @ApiProperty({
    example: 'deepseek',
    description: '文本模型 id（可选，默认 deepseek）',
    required: false,
  })
  @IsString()
  @IsOptional()
  model?: string;

  @ApiProperty({
    example: 'anime_liaozhai_shaw_cel',
    description: '画风 id（可选）：提供时后端按渲染态锚词校验融合结果，缺画风则机械追加',
    required: false,
  })
  @IsString()
  @IsOptional()
  artStyle?: string;
}

export class ParseScriptRequest {
  @ApiProperty({
    example: '第一幕\n场景：繁华都市的街道...',
    description: '待解析的剧本内容',
  })
  @IsNotEmpty()
  @IsString()
  @MinLength(1)
  script: string;

  @ApiProperty({
    example: 'gpt-4',
    description: '使用的AI模型',
    required: false,
  })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiProperty({
    example: false,
    description: '是否仅返回预览信息',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  preview?: boolean;

  @ApiProperty({
    example: false,
    description: '是否异步执行（返回 jobId）',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  async?: boolean;

  @ApiProperty({
    example: [{ name: '李丝丝', age: 6 }],
    description:
      '前面分集已确立的角色清单（name+age 年龄基线）。续集解析时据此判定同名角色是否跨年龄桶，' +
      '跨桶则按「姓名-年龄段」拆分命名（如 6岁→19岁 输出「李丝丝-青年」），防止跨集角色复用旧形象',
    required: false,
    type: () => PreviousCharacterItem,
    isArray: true,
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PreviousCharacterItem)
  previousCharacters?: PreviousCharacterItem[];

  @ApiProperty({
    example: 'realism',
    description:
      '电影风格 id（step1 选择，注入剧本解析提示词的视觉风格契约 styleGuide，' +
      '使产出的角色 avatarPrompt/imagePrompt/形象照 prompt 与全片风格一致）',
    required: false,
  })
  @IsOptional()
  @IsString()
  agentType?: string;

  @ApiProperty({
    example: 'realism_urban',
    description: '子风格 id（step1 选择，随 agentType 一起解析 styleGuide）',
    required: false,
  })
  @IsOptional()
  @IsString()
  subStyle?: string;

  @ApiProperty({
    example: 'cinematic',
    description: '画风 id（step1 选择，随 agentType 一起解析 styleGuide）',
    required: false,
  })
  @IsOptional()
  @IsString()
  artStyle?: string;

  @ApiProperty({
    example: 'proj-xxx',
    description:
      '项目ID（可选；异步队列模式随任务入队透传，供刷新/关浏览器后按项目反查任务找回）',
    required: false,
  })
  @IsOptional()
  @IsString()
  projectId?: string;

  @ApiProperty({
    example: 'story',
    description:
      '创作模式（项目级，决定剧本解析注入哪个剧集结构叠加层）:drama(付费短剧，默认) / story(故事短片) / mood(氛围情绪短片)。' +
      '其剧集结构/幕标题/节拍功能口径决定分集纲要 episodeOutlines 的形态',
    required: false,
  })
  @IsOptional()
  @IsString()
  creationMode?: string;

  @ApiProperty({
    example: 'urban-sweet',
    description:
      '剧本类型 id（项目级，step1 选择）：注入剧本解析提示词的「剧本类型指引」块，' +
      '影响角色/场景/道具提取口径与分集纲要的题材贴合度',
    required: false,
  })
  @IsOptional()
  @IsString()
  genre?: string;
}

/** 前面分集角色清单条目（年龄基线） */
export class PreviousCharacterItem {
  @ApiProperty({ example: '李丝丝', description: '角色名（含可能已有的年龄段后缀）' })
  @IsString()
  name: string;

  @ApiProperty({ example: '6岁', description: '该角色在前面分集时的年龄（字符串，如 "6岁"/"30"）', required: false })
  @IsOptional()
  @IsString()
  age?: string;
}

export class ParseScriptResponse {
  @ApiProperty({ example: true, description: '请求是否成功' })
  success: boolean;

  @ApiProperty({
    example: {
      characters: [
        { id: 'char-123', name: '林小雨', description: '28岁女记者' },
      ],
      scenes: [{ id: 'scene-123', name: '繁华都市的街道' }],
      props: [
        { id: 'prop-123', name: '老式怀表', description: '父亲遗留的信物' },
      ],
      era: { id: 'era-123', name: '当代都市' },
      relationshipNetwork: { id: 'network-123', name: '人物关系网' },
    },
    description: '解析后的剧本数据',
    type: Object,
  })
  data: {
    characters: any[];
    scenes: any[];
    props: any[];
    era: any;
    relationshipNetwork: any;
  };
}

export class HotScriptItem {
  @ApiProperty({ example: '都市悬疑爱情故事', description: '热门剧本标题' })
  title: string;

  @ApiProperty({
    example: '一位年轻女记者与成功企业家之间的悬疑爱情故事...',
    description: '热门剧本文本，不超过30字',
  })
  content: string;

  @ApiProperty({ example: 123, description: '点击次数' })
  clicks: number;
}

export class HotScriptsResponse {
  @ApiProperty({ example: true, description: '请求是否成功' })
  success: boolean;

  @ApiProperty({
    example: {
      items: [
        {
          title: '都市悬疑爱情故事',
          content: '一位年轻女记者与成功企业家之间的悬疑爱情故事...',
          clicks: 123,
        },
        {
          title: '科幻时空穿越',
          content: '未来科学家意外穿越到古代，改变历史进程...',
          clicks: 89,
        },
        {
          title: '校园青春励志',
          content: '高中生克服困难，最终实现梦想的温馨故事...',
          clicks: 56,
        },
      ],
    },
    description: '热门剧本列表',
    type: Object,
  })
  data: {
    items: HotScriptItem[];
  };
}

// ============ 电影风格 (智能体类型) DTO ============

export class AgentTypeItem {
  @ApiProperty({ example: 'realism', description: '风格ID' })
  id: string;

  @ApiProperty({ example: '写实主义', description: '风格名称' })
  name: string;

  @ApiProperty({ example: '📷', description: '图标' })
  icon: string;

  @ApiProperty({
    example: '贴近现实生活，真实细腻的叙事风格',
    description: '风格描述',
  })
  description: string;

  @ApiProperty({
    example: '写实风格，真实感强，细腻描写日常生活细节',
    description: '生成剧本时的提示词补充',
  })
  promptHint: string;
}

/** agent-types 端点的数据体 */
export class AgentTypesData {
  @ApiProperty({
    example: [
      {
        id: 'realism',
        name: '写实主义',
        icon: '📷',
        description: '贴近现实生活，真实细腻的叙事风格',
        promptHint: '写实风格，真实感强，细腻描写日常生活细节',
      },
    ],
    description: '电影风格列表',
    type: Object,
  })
  items: AgentTypeItem[];

  /**
   * 画风素材子分类（头像/形象照多视图/场景/道具）。
   *
   * 每个子分类带一段**独立的系统提示词**（systemPrompt），描述"画风在该素材上
   * 如何落地"与该素材的着重点。四段互不干扰——头像靠头饰耳饰帽冠、形象照多视图
   * 靠年代服饰鞋履手上饰物、场景靠年代建筑室内装饰家具、道具靠年代产物。
   */
  @ApiProperty({
    example: [
      {
        id: 'avatar',
        name: '头像',
        description: '角色头像/面部特写',
        focus: ['头饰', '耳饰', '帽冠与发髻'],
        systemPrompt: '头像子类的画风落地要求：…',
      },
    ],
    description: '画风素材子分类及其独立系统提示词',
    type: Object,
  })
  artStyleCategories?: ArtStyleCategoryItem[];
}

export class AgentTypesResponse {
  @ApiProperty({ example: true, description: '请求是否成功' })
  success: boolean;

  @ApiProperty({
    example: {
      items: [
        {
          id: 'realism',
          name: '写实主义',
          icon: '📷',
          description: '贴近现实生活，真实细腻的叙事风格',
          promptHint: '写实风格，真实感强，细腻描写日常生活细节',
        },
      ],
    },
    description: '电影风格列表',
    type: Object,
  })
  data: AgentTypesData;
}

/** 画风素材子分类定义（画风在某一类素材上的独立落地要求） */
export class ArtStyleCategoryItem {
  @ApiProperty({ example: 'avatar', description: '子分类 id' })
  id: string;

  @ApiProperty({ example: '头像', description: '子分类名称' })
  name: string;

  @ApiProperty({ example: '角色头像/面部特写', description: '子分类说明' })
  description: string;

  @ApiProperty({
    example: ['头饰', '耳饰', '帽冠与发髻'],
    description: '该子分类的着重点清单',
    type: [String],
  })
  focus: string[];

  @ApiProperty({
    example: '头像子类的画风落地要求：…',
    description:
      '该子分类的独立系统提示词；严禁含渲染方式判定词（三渲二/赛璐璐/油画/水墨/动漫/3D 等），' +
      '否则会把该子分类下的所有画风拉向同一种渲染方式',
  })
  systemPrompt: string;
}

/**
 * 画风素材子分类系统提示词响应（4 组互不干扰的独立提示词）。
 */

// ============ AI 技能 DTO ============

export class SkillItem {
  @ApiProperty({ example: 'character', description: '技能ID' })
  id: string;

  @ApiProperty({ example: '人物描写', description: '技能名称' })
  name: string;

  @ApiProperty({ example: '👤', description: '图标' })
  icon: string;

  @ApiProperty({
    example: '深入刻画人物性格、外貌和内心世界',
    description: '技能描述',
  })
  description: string;
}

export class SkillsResponse {
  @ApiProperty({ example: true, description: '请求是否成功' })
  success: boolean;

  @ApiProperty({
    example: {
      items: [
        {
          id: 'character',
          name: '人物描写',
          icon: '👤',
          description: '深入刻画人物性格、外貌和内心世界',
        },
      ],
    },
    description: 'AI 技能列表',
    type: Object,
  })
  data: {
    items: SkillItem[];
  };
}

// ============ 单条提示词 AI 改写 DTO（Step3 剧本分解卡片） ============

/** 改写上下文（分解同源信息，供改写模型参照，全部可选）。
 *  内层 era/relationships 为自由结构（不嵌套校验），字段由前端组装。 */
export class RewritePromptContext {
  @ApiProperty({ example: '林晚', description: '资产名称（角色/场景/道具名）', required: false })
  @IsOptional()
  @IsString()
  assetName?: string;

  @ApiProperty({ example: '冷艳女总裁…', description: '资产描述（角色设定/场景描述等）', required: false })
  @IsOptional()
  @IsString()
  assetDescription?: string;

  @ApiProperty({ example: '女', description: '角色性别（仅角色类）', required: false })
  @IsOptional()
  @IsString()
  assetGender?: string;

  @ApiProperty({ example: '28', description: '角色年龄（字符串化的数字或年龄段）', required: false })
  @IsOptional()
  @IsString()
  assetAge?: string;

  @ApiProperty({
    example: '地点：总裁办公室顶层\n时间段：夜晚\n季节：冬\n天气：雪',
    description: '附加属性行（场景类：地点/时间段/季节/天气，一行一条）',
    required: false,
  })
  @IsOptional()
  @IsString()
  assetMeta?: string;

  @ApiProperty({ example: '第一幕…', description: '剧本正文（改写的剧情事实依据）', required: false })
  @IsOptional()
  @IsString()
  script?: string;

  @ApiProperty({
    example: { name: '现代都市', year: '2020年代', visualStyle: '…' },
    description: '故事背景 era（分解产出，字段结构同分解）',
    required: false,
    type: Object,
  })
  @IsOptional()
  @IsObject()
  era?: Record<string, any>;

  @ApiProperty({
    example: [{ fromCharacterName: '林晚', toCharacterName: '程晨', relationship: '对手', description: '…', intensity: 8 }],
    description: '与该角色相关的人物关系列表（仅角色类传入，已按角色过滤）',
    required: false,
    type: [Object],
  })
  @IsOptional()
  @IsArray()
  relationships?: Array<Record<string, any>>;

  @ApiProperty({
    example: { avatarPrompt: '…' },
    description: '同一资产的其他提示词（如改全身提示词时传入头像提示词，保证同角色外貌一致）',
    required: false,
    type: Object,
  })
  @IsOptional()
  @IsObject()
  siblingPrompts?: Record<string, string>;
}

/** 单条提示词 AI 改写请求 */
export class RewritePromptRequest {
  @ApiProperty({
    example: '上世纪90年代28岁中国女性，瓜子脸…',
    description: '原提示词（可为空，为空时按改写要求直接撰写）',
    required: false,
  })
  @IsOptional()
  @IsString()
  prompt?: string;

  @ApiProperty({
    example: 'avatar',
    description: '提示词字段类型：avatar=头像 / fullbody=全身 / voice=音色 / scene=场景 / prop=道具 / global=故事全局 / portrait=形象照 / firstFrame=首帧 / lastFrame=尾帧 / firstLastFrameVideo=首尾帧视频 / shot=分镜',
    enum: ['avatar', 'fullbody', 'voice', 'scene', 'prop', 'global', 'portrait', 'firstFrame', 'lastFrame', 'firstLastFrameVideo', 'shot'],
  })
  @IsNotEmpty()
  @IsString()
  kind: 'avatar' | 'fullbody' | 'voice' | 'scene' | 'prop' | 'global' | 'portrait' | 'firstFrame' | 'lastFrame' | 'firstLastFrameVideo' | 'shot';

  @ApiProperty({
    example: '更突出成熟干练的气质，去掉微笑表情',
    description: '改写要求（必填）',
  })
  @IsNotEmpty()
  @IsString()
  requirement: string;

  @ApiProperty({ example: 'deepseek', description: '文本模型ID（默认 deepseek）', required: false })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiProperty({ example: 'urban-romance', description: '电影风格 id（step1 选择，解析为视觉风格契约）', required: false })
  @IsOptional()
  @IsString()
  agentType?: string;

  @ApiProperty({ example: 'sweet', description: '子风格 id（step1 选择）', required: false })
  @IsOptional()
  @IsString()
  subStyle?: string;

  @ApiProperty({ example: 'cinematic', description: '画风 id（step1 选择）', required: false })
  @IsOptional()
  @IsString()
  artStyle?: string;

  @ApiProperty({
    description: '分解同源上下文（剧本/故事背景/角色关系/资产设定/同资产其他提示词）',
    required: false,
    type: RewritePromptContext,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => RewritePromptContext)
  context?: RewritePromptContext;

  @ApiProperty({
    example: 'story',
    description:
      '创作模式（drama/story/mood，可选）：分镜与首尾帧四类字段的改写契约随模式分化，缺省按 drama 处理',
    required: false,
  })
  @IsOptional()
  @IsString()
  creationMode?: string;
}
