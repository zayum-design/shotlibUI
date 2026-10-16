import { ApiProperty } from '@nestjs/swagger';
import {
  IsString,
  IsOptional,
  IsNumber,
  IsArray,
  IsBoolean,
} from 'class-validator';

/**
 * 首帧/尾帧图片生成请求 DTO
 */
export class GenerateFrameImageRequest {
  @ApiProperty({
    example: '林薇走进豪华酒店大堂，画面精致细腻...',
    description: '图片生成提示词',
  })
  @IsString()
  prompt: string;

  @ApiProperty({
    example: 'doubao-seedream-5-0-260128',
    description: '使用的图片模型',
    required: false,
  })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiProperty({
    example: '现代都市风格，电影质感...',
    description: '全局提示词',
    required: false,
  })
  @IsOptional()
  @IsString()
  globalPrompt?: string;

  @ApiProperty({
    example: 'https://example.com/character.jpg',
    description: '人物参考图片URL（用于图生图保持一致性）',
    required: false,
  })
  @IsOptional()
  @IsString()
  referenceImageUrl?: string;

  @ApiProperty({
    example: [
      'https://example.com/scene.jpg',
      'https://example.com/character.jpg',
    ],
    description: '参考图片URL列表（场景图+人物三视图）',
    required: false,
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  referenceImageUrls?: string[];

  @ApiProperty({ example: 2560, description: '图片宽度', required: false })
  @IsOptional()
  @IsNumber()
  width?: number;

  @ApiProperty({ example: 1440, description: '图片高度', required: false })
  @IsOptional()
  @IsNumber()
  height?: number;

  @ApiProperty({
    example: '16:9',
    description:
      '画面比例（业务语义，如 16:9/9:16/1:1/21:9）。厂商层据此解析 size',
    required: false,
  })
  @IsOptional()
  @IsString()
  aspectRatio?: string;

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
    example: 'a1b2c3d4',
    description: '项目ID（用于AI资产目录隔离）',
    required: false,
  })
  @IsOptional()
  @IsString()
  projectId?: string;

  @ApiProperty({
    example: 1,
    description: '分集序号（用于按分集隔离图片资产）',
    required: false,
  })
  @IsOptional()
  @IsNumber()
  episodeNumber?: number;
}

/**
 * 首帧/尾帧图片生成响应 DTO
 */
export class GenerateFrameImageResponse {
  @ApiProperty({ example: true, description: '请求是否成功' })
  success: boolean;

  @ApiProperty({
    example: { imageUrl: 'https://example.com/image/ep-123-first-frame.jpg' },
    description: '生成的图片URL',
    type: Object,
  })
  data: {
    imageUrl: string;
    imageAssetId?: string;
    // 图片生成参数（prompt/type/modelId/steps/cfgScale/seed 等），落盘到 asset.data.metadata
    metadata?: Record<string, any>;
  };

  @ApiProperty({
    example: '错误信息',
    description: '错误信息',
    required: false,
  })
  @IsOptional()
  @IsString()
  message?: string;
}
