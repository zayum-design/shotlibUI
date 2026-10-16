import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsString,
  IsOptional,
  IsBoolean,
  IsNumber,
  IsEnum,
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

  @ApiPropertyOptional({ description: '音乐时长（秒）', example: 30 })
  @IsOptional()
  @IsNumber()
  duration?: number;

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
