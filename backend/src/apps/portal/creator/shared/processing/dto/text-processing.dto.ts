import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsString,
  IsOptional,
  IsArray,
  IsEnum,
  IsObject,
  IsBoolean,
} from 'class-validator';

export enum TextProcessingType {
  GENERATION = 'generation',
  SUMMARIZATION = 'summarization',
  TRANSLATION = 'translation',
  ANALYSIS = 'analysis',
  PARAPHRASE = 'paraphrase',
}

export class TextProcessingRequest {
  @ApiProperty({ description: '模型ID', example: 'deepseek' })
  @IsString()
  modelId: string;

  @ApiProperty({
    description: '处理类型',
    enum: TextProcessingType,
    example: TextProcessingType.GENERATION,
  })
  @IsEnum(TextProcessingType)
  type: TextProcessingType;

  @ApiProperty({
    description: '输入文本',
    example: '请写一篇关于人工智能的短文',
  })
  @IsString()
  input: string;

  @ApiPropertyOptional({
    description: '附加参数',
    example: { temperature: 0.7, maxTokens: 1000 },
  })
  @IsObject()
  @IsOptional()
  parameters?: Record<string, any>;

  @ApiPropertyOptional({
    description: '系统提示词',
    example: '你是一位专业作家',
  })
  @IsString()
  @IsOptional()
  systemPrompt?: string;

  @ApiPropertyOptional({
    description:
      '提示词模板类型，用于从 backend/src/assets/prompts 目录加载对应的 MD 文件',
    example: 'scene-shots-generation',
  })
  @IsString()
  @IsOptional()
  promptType?: string;

  @ApiPropertyOptional({ description: '是否仅返回预览信息', example: false })
  @IsBoolean()
  @IsOptional()
  preview?: boolean;

  @ApiPropertyOptional({ description: '是否异步执行', example: false })
  @IsBoolean()
  @IsOptional()
  async?: boolean;
}

export class TextProcessingResponse {
  @ApiProperty({
    description: '处理结果',
    example: '人工智能是当今科技发展的前沿领域...',
  })
  text: string;

  @ApiProperty({ description: '使用的模型ID', example: 'deepseek' })
  modelId: string;

  @ApiProperty({ description: '处理类型', example: 'generation' })
  type: string;

  @ApiProperty({ description: '处理时间（毫秒）', example: 1250 })
  processingTime: number;

  @ApiPropertyOptional({ description: '额外信息', example: { tokens: 150 } })
  metadata?: Record<string, any>;
}

export class BatchTextProcessingRequest {
  @ApiProperty({ description: '模型ID', example: 'deepseek' })
  @IsString()
  modelId: string;

  @ApiProperty({
    description: '处理类型',
    enum: TextProcessingType,
    example: TextProcessingType.GENERATION,
  })
  @IsEnum(TextProcessingType)
  type: TextProcessingType;

  @ApiProperty({ description: '输入文本数组', example: ['文本1', '文本2'] })
  @IsArray()
  inputs: string[];

  @ApiPropertyOptional({
    description: '附加参数',
    example: { temperature: 0.7 },
  })
  @IsObject()
  @IsOptional()
  parameters?: Record<string, any>;
}

export class BatchTextProcessingResponse {
  @ApiProperty({ description: '处理结果数组' })
  results: TextProcessingResponse[];

  @ApiProperty({ description: '总处理时间（毫秒）', example: 2500 })
  totalProcessingTime: number;
}
