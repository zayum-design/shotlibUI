import { ApiProperty } from '@nestjs/swagger';
import {
  IsString,
  IsNotEmpty,
  IsOptional,
  MinLength,
  IsBoolean,
} from 'class-validator';

/** 短视频创意生成请求（创意模块 step1） */
export class GenerateCreativeIdeaRequest {
  @ApiProperty({ example: '为什么越努力越焦虑', description: '创意主题/方向（一句话概念/产品/现象/完整故事文本）' })
  @IsNotEmpty()
  @IsString()
  @MinLength(1)
  topic: string;

  @ApiProperty({
    example: 'deepseek',
    description: '使用的AI模型',
    required: false,
  })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiProperty({
    example: 'koubo',
    description: '短视频类型ID（对应 presets/creative/video-types.json 的 types[].id）',
    required: false,
  })
  @IsOptional()
  @IsString()
  videoType?: string;

  @ApiProperty({
    example: 'koubo-kepu',
    description: '子类型ID（对应所选类型的 subTypes[].id）',
    required: false,
  })
  @IsOptional()
  @IsString()
  subType?: string;

  @ApiProperty({
    example: '60s',
    description: '时长档ID（对应 durationTiers[].id，如 30s/60s/3min/5min/10min）',
    required: false,
  })
  @IsOptional()
  @IsString()
  durationTier?: string;

  @ApiProperty({
    example: 'douyin',
    description: '目标平台ID（对应 platforms[].id）',
    required: false,
  })
  @IsOptional()
  @IsString()
  platform?: string;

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
    example: 'proj-xxx',
    description:
      '项目ID（可选；异步队列模式随任务入队透传，供刷新/关浏览器后按项目反查任务找回）',
    required: false,
  })
  @IsOptional()
  @IsString()
  projectId?: string;
}

export class GenerateCreativeIdeaResponse {
  @ApiProperty({ example: true, description: '是否成功' })
  success: boolean;

  @ApiProperty({
    example: { script: '...', summary: '...' },
    description: '生成结果：脚本正文（# 脚本正文）与故事梗概（# 故事梗概），或异步模式的 jobId',
    required: false,
  })
  data?: {
    script?: string;
    summary?: string;
    jobId?: number | string;
    status?: string;
  };

  @ApiProperty({ example: '错误信息', description: '错误信息', required: false })
  message?: string;
}

/** 短视频类型预设响应（video-types.json 全量内容） */
export class CreativeVideoTypesResponse {
  @ApiProperty({ example: true, description: '是否成功' })
  success: boolean;

  @ApiProperty({ description: '预设内容：durationTiers/platforms/types', required: false })
  data?: any;

  @ApiProperty({ example: '错误信息', description: '错误信息', required: false })
  message?: string;
}
