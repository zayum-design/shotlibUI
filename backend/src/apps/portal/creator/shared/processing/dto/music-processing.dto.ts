import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsString,
  IsOptional,
  IsBoolean,
  IsNumber,
  IsInt,
  IsEnum,
  Matches,
  Min,
  Max,
} from 'class-validator';

// 音乐风格
export enum MusicStyle {
  POP = 'pop',
  ROCK = 'rock',
  ELECTRONIC = 'electronic',
  JAZZ = 'jazz',
  CLASSICAL = 'classical',
  HIPHOP = 'hiphop',
  RNB = 'rnb',
  FOLK = 'folk',
  COUNTRY = 'country',
  BLUES = 'blues',
  METAL = 'metal',
  REGGAE = 'reggae',
  FUNK = 'funk',
  SOUL = 'soul',
  INDIE = 'indie',
  AMBIENT = 'ambient',
  CINEMATIC = 'cinematic',
  LOFI = 'lofi',
  EDM = 'edm',
  DISCO = 'disco',
}

// 音乐情绪
export enum MusicMood {
  HAPPY = 'happy',
  SAD = 'sad',
  ENERGETIC = 'energetic',
  CALM = 'calm',
  ROMANTIC = 'romantic',
  EPIC = 'epic',
  MELANCHOLIC = 'melancholic',
  UPBEAT = 'upbeat',
  DARK = 'dark',
  DREAMY = 'dreamy',
  UPLIFTING = 'uplifting',
  MYSTERIOUS = 'mysterious',
  TENSE = 'tense',
  PEACEFUL = 'peaceful',
  NOSTALGIC = 'nostalgic',
  AGGRESSIVE = 'aggressive',
  PLAYFUL = 'playful',
  DRAMATIC = 'dramatic',
}

// 音乐模型（与 SunoAPI 对齐；V6 系列为当前默认，V4~V5_5 已废弃但兼容）
export enum MusicModel {
  V4 = 'V4',
  V4_5 = 'V4_5',
  V4_5PLUS = 'V4_5PLUS',
  V4_5ALL = 'V4_5ALL',
  V5 = 'V5',
  V5_5 = 'V5_5',
  V6 = 'V6',
  V6_WILD = 'V6_WILD',
  V6_MINI = 'V6_MINI',
}

// 人声性别
export enum VocalGender {
  MALE = 'm',
  FEMALE = 'f',
}

// Persona 模型类型
export enum PersonaModel {
  STYLE = 'style_persona',
  VOICE = 'voice_persona',
}

// 音乐生成请求
export class MusicGenerationRequest {
  @ApiProperty({
    description: '音乐生成提示词',
    example: '一首关于夏日海滩的轻快流行歌曲',
  })
  @IsString()
  prompt: string;

  @ApiPropertyOptional({
    description: '音乐风格',
    enum: MusicStyle,
    example: MusicStyle.POP,
  })
  @IsOptional()
  @IsEnum(MusicStyle)
  style?: MusicStyle;

  @ApiPropertyOptional({
    description: '音乐情绪',
    enum: MusicMood,
    example: MusicMood.HAPPY,
  })
  @IsOptional()
  @IsEnum(MusicMood)
  mood?: MusicMood;

  @ApiPropertyOptional({
    description: '音乐模型',
    enum: MusicModel,
    example: MusicModel.V4,
  })
  @IsOptional()
  @IsEnum(MusicModel)
  model?: MusicModel;

  @ApiPropertyOptional({ description: '是否纯音乐（无歌词）', example: false })
  @IsOptional()
  @IsBoolean()
  instrumental?: boolean;

  @ApiPropertyOptional({ description: '音乐时长（秒）', example: 60 })
  @IsOptional()
  @IsNumber()
  duration?: number;

  @ApiPropertyOptional({
    description:
      '随机种子：同一提示词换 seed = 换一版音乐（官方推荐的重试方式）。' +
      '必须一路透传到队列 worker 与厂商适配器，否则换 seed 重试会静默失效（随机种子）',
    example: 12345,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  seed?: number;

  @ApiPropertyOptional({
    description:
      '目标音乐模型 id（决定提示词体检规则：ACE-Step 系走 tags 体检；MiniMax Music 3 走结构化 caption，不做 tags 改写）',
    example: 'minimax-music3-t2m',
  })
  @IsOptional()
  @IsString()
  targetModel?: string;

  @ApiPropertyOptional({
    description: '自定义歌词',
    example: '这是歌词内容...',
  })
  @IsOptional()
  @IsString()
  lyrics?: string;

  @ApiPropertyOptional({ description: '是否启用自定义模式', example: false })
  @IsOptional()
  @IsBoolean()
  customMode?: boolean;

  @ApiPropertyOptional({ description: '歌曲标题', example: '夏日海滩' })
  @IsOptional()
  @IsString()
  title?: string;

  @ApiPropertyOptional({
    description: '负面标签（排除的风格）',
    example: '重金属, 电子',
  })
  @IsOptional()
  @IsString()
  negativeTags?: string;

  @ApiPropertyOptional({
    description: '人声性别',
    enum: VocalGender,
    example: VocalGender.FEMALE,
  })
  @IsOptional()
  @IsEnum(VocalGender)
  vocalGender?: VocalGender;

  @ApiPropertyOptional({ description: '风格权重 (0-1)', example: 0.5 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  styleWeight?: number;

  @ApiPropertyOptional({ description: '怪异度约束 (0-1)', example: 0.3 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  weirdnessConstraint?: number;

  @ApiPropertyOptional({ description: '音频权重 (0-1)', example: 0.5 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  audioWeight?: number;

  @ApiPropertyOptional({ description: 'Persona ID', example: 'persona-123' })
  @IsOptional()
  @IsString()
  personaId?: string;

  @ApiPropertyOptional({
    description: 'Persona 模型类型',
    enum: PersonaModel,
    example: PersonaModel.STYLE,
  })
  @IsOptional()
  @IsEnum(PersonaModel)
  personaModel?: PersonaModel;

  @ApiPropertyOptional({
    description: '是否异步执行（返回 jobId）',
    example: false,
  })
  @IsOptional()
  @IsBoolean()
  async?: boolean;

  @ApiPropertyOptional({ description: '是否仅返回预览信息', example: false })
  @IsOptional()
  @IsBoolean()
  preview?: boolean;

  @ApiPropertyOptional({
    description: '关联项目ID，用于后端自动持久化任务记录',
    example: 'proj-123',
  })
  @IsOptional()
  @IsString()
  projectId?: string;

  @ApiPropertyOptional({ description: '速度 BPM（与提示词的调性建议配套）', example: 72 })
  @IsOptional()
  @IsNumber()
  bpm?: number;

  @ApiPropertyOptional({ description: '调性（如 C minor）', example: 'C minor' })
  @IsOptional()
  @IsString()
  keyscale?: string;

  @ApiPropertyOptional({ description: '歌词语言（en / zh）', example: 'en' })
  @IsOptional()
  @IsString()
  language?: string;
}

// 生成的音乐
export interface GeneratedMusic {
  id: string;
  title: string;
  prompt: string;
  style?: string;
  mood?: string;
  audioUrl: string;
  coverUrl?: string;
  duration: number;
  createdAt: string;
  lyrics?: string;
  /** 质量提示（如"疑似单一乐器/长延音贯穿"，供前端提示用户调整提示词或重试） */
  warning?: string;
}

// 音乐生成状态
export enum MusicGenerationStatus {
  IDLE = 'idle',
  GENERATING = 'generating',
  COMPLETED = 'completed',
  FAILED = 'failed',
}

// 音乐生成任务
export interface MusicGenerationTask {
  id: string;
  status: MusicGenerationStatus;
  request: MusicGenerationRequest;
  result?: GeneratedMusic[];
  progress?: number;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

// Suno 额度响应
export interface SunoCreditsResponse {
  credits_left: number;
  total_credits: number;
}

/**
 * 音乐提示词生成请求
 *
 * 全部字段都是「展示名」而非 id：前端在弹窗里已经把 id 解析成名称，
 * 后端只负责据此写提示词，不再回查预设（省一次请求，也避免预设变更导致口径漂移）。
 */
export class MusicPromptGenerateRequest {
  @ApiPropertyOptional({
    description: '文本模型 ID（缺省用默认文本模型；不可用时自动回退）',
    example: 'deepseek-chat',
  })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiPropertyOptional({ description: '创作模式名称', example: '付费短剧' })
  @IsOptional()
  @IsString()
  creationMode?: string;

  @ApiPropertyOptional({ description: '剧本类型名称', example: '都市甜宠' })
  @IsOptional()
  @IsString()
  genre?: string;

  @ApiPropertyOptional({ description: '电影风格名称', example: '写实主义' })
  @IsOptional()
  @IsString()
  agentType?: string;

  @ApiPropertyOptional({ description: '子风格名称', example: '都市写实' })
  @IsOptional()
  @IsString()
  subStyle?: string;

  @ApiPropertyOptional({ description: '画风名称', example: '电影质感' })
  @IsOptional()
  @IsString()
  artStyle?: string;

  @ApiPropertyOptional({ description: '故事梗概' })
  @IsOptional()
  @IsString()
  summary?: string;

  @ApiPropertyOptional({
    description: '历史时代名称（决定配乐器与调式，如「民国上海」）',
    example: '民国上海',
  })
  @IsOptional()
  @IsString()
  eraName?: string;

  @ApiPropertyOptional({ description: '年代范围', example: '1937-1945' })
  @IsOptional()
  @IsString()
  eraYear?: string;

  @ApiPropertyOptional({
    description: '国别与地域（地理背景，决定音乐地域色彩）',
    example: '中国·上海租界',
  })
  @IsOptional()
  @IsString()
  eraLocation?: string;

  @ApiPropertyOptional({ description: '文化特征（国别/地域文化）' })
  @IsOptional()
  @IsString()
  eraCulture?: string;

  @ApiPropertyOptional({ description: '社会背景' })
  @IsOptional()
  @IsString()
  eraSocial?: string;

  @ApiPropertyOptional({
    description: '已确认的音乐基调（用户编辑过；传入则模型必须严格遵循）',
    example: '中式民国悬疑：二胡与京胡点缀，爵士钢琴铺底，低音提琴与大提琴承担节奏',
  })
  @IsOptional()
  @IsString()
  styleAxis?: string;

  @ApiPropertyOptional({
    description:
      '本集剧情节拍清单（片段标题 + 简介逐行拼接）——配乐必须贴这些具体戏写，不能套通用桥段',
    example: '- 片段1：雪夜不速客：深夜破屋，斗篷人影立于门槛',
  })
  @IsOptional()
  @IsString()
  plotBeats?: string;

  @ApiPropertyOptional({
    description: '本集剧本正文摘录（截断）——供模型读具体对白/动作写贴片配乐',
  })
  @IsOptional()
  @IsString()
  scriptExcerpt?: string;

  @ApiPropertyOptional({
    description:
      '目标音乐模型 id（决定提示词格式：ACE-Step 系=一句话流 tags；MiniMax Music 3=结构化 caption）',
    example: 'minimax-music3-t2m',
  })
  @IsOptional()
  @IsString()
  targetModel?: string;

  @ApiPropertyOptional({
    description:
      '用户改写后的「生成请求文本」——前端顶部文本框展示的就是发给文本模型的 system prompt，' +
      '用户改完再提交则直接用这份（覆盖后端模板渲染结果）',
  })
  @IsOptional()
  @IsString()
  customPrompt?: string;
}

/** 音乐生成提交请求（前台调用；内部走队列） */
export class MusicSubmitRequest {
  @ApiProperty({ description: '音乐提示词', example: 'dark ambient drone...' })
  @IsString()
  prompt: string;

  @ApiPropertyOptional({
    description: '音乐模型变体 ID（如 V6）；缺省用后端默认',
    example: 'V6',
  })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiPropertyOptional({ description: '歌曲标题（仅日志/兜底命名用）' })
  @IsOptional()
  @IsString()
  title?: string;

  @ApiPropertyOptional({ description: '配乐类型 id（仅日志用）', example: 'suspense' })
  @IsOptional()
  @IsString()
  typeId?: string;

  @ApiPropertyOptional({ description: '关联项目 ID（用于音乐资产归档）' })
  @IsOptional()
  @IsString()
  projectId?: string;

  @ApiPropertyOptional({
    description: '速度 BPM（与提示词生成的调性建议配套，避免调性/速度打架）',
    example: 72,
  })
  @IsOptional()
  @IsNumber()
  bpm?: number;

  @ApiPropertyOptional({ description: '调性（如 C minor）', example: 'C minor' })
  @IsOptional()
  @IsString()
  keyscale?: string;

  @ApiPropertyOptional({ description: '歌词语言（en / zh）', example: 'en' })
  @IsOptional()
  @IsString()
  language?: string;

  @ApiPropertyOptional({
    description:
      '音乐时长（秒）。ACE-Step 的 LLM 音频码规划长度有限，时长越长尾部越容易退化成噪声，建议 60',
    example: 60,
  })
  @IsOptional()
  @IsNumber()
  duration?: number;

  @ApiPropertyOptional({
    description: '随机种子（同一提示词换 seed 可换一版音乐，官方推荐的重试方式）。必须是整数：ComfyUI 的 seed 是 INT 节点，小数/负数会在工作流校验阶段被拒',
    example: 12345,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  seed?: number;

  @ApiPropertyOptional({
    description:
      '目标音乐模型 id（决定提示词体检规则：ACE-Step 系走 tags 体检；MiniMax Music 3 走结构化 caption，不做 tags 改写）',
    example: 'minimax-music3-t2m',
  })
  @IsOptional()
  @IsString()
  targetModel?: string;
}


/**
 * 按 ComfyUI promptId 反查音乐产物（队列任务记录丢失时的兜底）
 *
 * ⚠️ 必须用 DTO 类而不是内联对象类型：内联类型的 class-validator 元数据不生效，
 * ValidationPipe（全局 forbidNonWhitelisted）不会校验 → promptId 会被原样拼进
 * ComfyUI 的 /history/{taskId} URL（路径注入风险），且多余字段不被拒。
 */
export class RecoverMusicByPromptDto {
  @ApiProperty({ description: 'ComfyUI prompt_id（uuid 形态）' })
  @IsString()
  @Matches(/^[A-Za-z0-9_-]+$/)
  promptId!: string;

  @ApiPropertyOptional({
    description:
      '音乐模型变体 id；缺失时后端按「音乐模型能力位」遍历候选变体反查（公共层不含厂商知识）',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_.-]+$/)
  modelId?: string;

  @ApiPropertyOptional({ description: '项目 id（用于资产归属）' })
  @IsOptional()
  @IsString()
  projectId?: string;
}
