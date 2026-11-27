import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsString,
  IsOptional,
  IsArray,
  IsEnum,
  IsNumber,
  IsBoolean,
  IsObject,
  IsUrl,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export enum ImageProcessingType {
  GENERATION = 'generation',
  EDIT = 'edit',
  VARIATION = 'variation',
  UPSCALE = 'upscale',
  INPAINTING = 'inpainting',
}

export class ImageGenerationRequest {
  @ApiProperty({ description: '模型ID', example: 'SDXL' })
  @IsString()
  modelId: string;

  @ApiProperty({ description: '提示词', example: '一只可爱的猫咪在花园里玩耍' })
  @IsString()
  prompt: string;

  @ApiPropertyOptional({ description: '负面提示词', example: '模糊, 低质量' })
  @IsString()
  @IsOptional()
  negativePrompt?: string;

  @ApiPropertyOptional({ description: '图片宽度', example: 1024 })
  @IsNumber()
  @IsOptional()
  width?: number;

  @ApiPropertyOptional({ description: '图片高度', example: 1024 })
  @IsNumber()
  @IsOptional()
  height?: number;

  @ApiPropertyOptional({
    description:
      '画面比例（业务语义，如 16:9/9:16/1:1/21:9）。厂商层据此解析 size；width/height 仅为旧厂商兼容过渡',
    example: '16:9',
  })
  @IsString()
  @IsOptional()
  aspectRatio?: string;

  @ApiPropertyOptional({
    description:
      '交付分辨率档位（业务语义，如 1k/2k/4k）。厂商按各自 model.json 的能力声明' +
      '（supports.max_resolution / supports.resolutions）出图：支持 4K 的出 4K，' +
      '不支持的在厂商层自动降级到自身最高档。不传则走厂商默认档',
    example: '4k',
  })
  @IsString()
  @IsOptional()
  resolution?: string;

  @ApiPropertyOptional({ description: '生成数量', example: 1 })
  @IsNumber()
  @IsOptional()
  numImages?: number;

  @ApiPropertyOptional({
    description: '参考图片URL或Base64（用于图生图）',
    example: 'https://example.com/image.jpg',
  })
  @IsString()
  @IsOptional()
  referenceImage?: string;

  @ApiPropertyOptional({
    description: '参考图片URL或Base64数组（用于多图参考，最多14张）',
    example: ['https://example.com/image.jpg'],
  })
  @IsArray()
  @IsOptional()
  referenceImages?: string[];

  @ApiPropertyOptional({
    description: '是否使用连续图片生成（用于生成系列视角图）',
    example: true,
  })
  @IsOptional()
  sequentialGeneration?: boolean;

  @ApiPropertyOptional({ description: '连续生成图片数量', example: 4 })
  @IsNumber()
  @IsOptional()
  sequentialMaxImages?: number;

  @ApiPropertyOptional({
    description: '提示词类型（用于后端提示词优化，如 scene 表示场景生成）',
    example: 'scene',
  })
  @IsString()
  @IsOptional()
  promptType?: string;

  @ApiPropertyOptional({
    description:
      '是否启用场景多视角生成模式（生成正面、左侧、右侧、背面4个视角）',
    example: true,
  })
  @IsOptional()
  sceneMultiView?: boolean;

  @ApiPropertyOptional({
    description: '视角角度（用于场景多视角生成）',
    example: 'front',
  })
  @IsString()
  @IsOptional()
  viewAngle?: string;

  @ApiPropertyOptional({
    description: '视角索引（用于场景多视角生成）',
    example: 0,
  })
  @IsNumber()
  @IsOptional()
  viewIndex?: number;

  @ApiPropertyOptional({
    description: '附加参数',
    example: { steps: 30, cfgScale: 7.5 },
  })
  @IsObject()
  @IsOptional()
  parameters?: Record<string, any>;
}

export class ImageEditRequest extends ImageGenerationRequest {
  @ApiProperty({
    description: '原图片URL或Base64',
    example: 'https://example.com/image.jpg',
  })
  @IsString()
  originalImage: string;

  @ApiPropertyOptional({ description: '遮罩图片URL或Base64（用于inpainting）' })
  @IsString()
  @IsOptional()
  maskImage?: string;
}

export class ImageProcessingResponse {
  @ApiProperty({ description: '生成的图片URL数组' })
  @IsArray()
  images: string[];

  @ApiPropertyOptional({
    description: '生成的图片资产ID数组（与 images 一一对应）',
  })
  @IsArray()
  @IsOptional()
  assetIds?: string[];

  @ApiProperty({ description: '使用的模型ID', example: 'SDXL' })
  modelId: string;

  @ApiProperty({ description: '处理类型', example: 'generation' })
  type: string;

  @ApiProperty({ description: '处理时间（毫秒）', example: 4500 })
  processingTime: number;

  @ApiPropertyOptional({
    description: '提示词',
    example: '一只可爱的猫咪在花园里玩耍',
  })
  prompt?: string;

  @ApiPropertyOptional({ description: '额外信息', example: { seed: 123456 } })
  metadata?: Record<string, any>;
}

export class ImageProcessingRequest {
  @ApiProperty({ description: '模型ID', example: 'SDXL' })
  @IsString()
  modelId: string;

  @ApiProperty({
    description: '处理类型',
    enum: ImageProcessingType,
    example: ImageProcessingType.GENERATION,
  })
  @IsEnum(ImageProcessingType)
  type: ImageProcessingType;

  @ApiProperty({ description: '请求数据' })
  @ValidateNested()
  @Type(() => ImageGenerationRequest)
  data: ImageGenerationRequest | ImageEditRequest;

  @ApiPropertyOptional({ description: '附加参数' })
  @IsObject()
  @IsOptional()
  parameters?: Record<string, any>;

  @ApiPropertyOptional({ description: '是否仅返回预览信息', example: false })
  @IsOptional()
  @IsBoolean()
  preview?: boolean;

  @ApiPropertyOptional({
    description: '项目ID（用于AI资产目录隔离）',
    example: 'a1b2c3d4',
  })
  @IsString()
  @IsOptional()
  projectId?: string;

  @ApiPropertyOptional({
    description: '项目类型（用于AI资产目录隔离）',
    example: 'drama',
  })
  @IsString()
  @IsOptional()
  projectType?: string;

  @ApiPropertyOptional({
    description: '登录用户ID（用于AI资产目录隔离）',
    example: 123,
  })
  @IsNumber()
  @IsOptional()
  memberId?: number;

  @ApiPropertyOptional({
    description: '图片资产类型（如 character_image / scene_image）',
    example: 'character_image',
  })
  @IsString()
  @IsOptional()
  assetType?: string;

  @ApiPropertyOptional({
    description: '分集序号（用于按分集隔离图片资产）',
    example: 1,
  })
  @IsNumber()
  @IsOptional()
  episodeNumber?: number;

  @ApiPropertyOptional({
    description: '是否在生成成功后立即创建 image_asset 资产行',
    example: true,
  })
  @IsBoolean()
  @IsOptional()
  createAssets?: boolean;

  @ApiPropertyOptional({
    description:
      '要覆盖的旧图片资产 ID（重新生成时传入）：新图覆盖写回同一存储地址，复用旧 assetId，不产生新 URL',
    example: 'a1b2c3d4-...',
  })
  @IsString()
  @IsOptional()
  overwriteAssetId?: string;

  @ApiPropertyOptional({
    description:
      '异步模式：true 且队列可用时立即返回 Bull jobId（生成在队列执行），' +
      '前端凭 jobId 轮询；false/队列不可用时保持同步返回',
    example: true,
  })
  @IsBoolean()
  @IsOptional()
  async?: boolean;
}
