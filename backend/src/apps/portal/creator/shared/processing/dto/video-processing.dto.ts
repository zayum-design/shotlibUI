import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsString,
  IsOptional,
  IsEnum,
  IsNumber,
  IsObject,
} from 'class-validator';
import type { AiAssetNamingTemplate } from '@/shared/upload/ai-asset-naming.type';

export enum VideoProcessingType {
  GENERATION = 'generation',
  EDIT = 'edit',
  INTERPOLATION = 'interpolation',
  STYLE_TRANSFER = 'style_transfer',
  TEXT_TO_VIDEO = 'text_to_video',
  IMAGE_TO_VIDEO = 'image_to_video',
}

export class VideoGenerationRequest {
  @ApiProperty({ description: '模型ID', example: 'SVD' })
  @IsString()
  modelId: string;

  @ApiPropertyOptional({
    description: '提示词',
    example: '一只蝴蝶在花丛中飞舞',
  })
  @IsString()
  @IsOptional()
  prompt?: string;

  @ApiPropertyOptional({
    description: '输入图片URL或Base64（用于image_to_video）',
  })
  @IsString()
  @IsOptional()
  inputImage?: string;

  @ApiPropertyOptional({
    description: '输入视频URL或Base64（用于edit/interpolation）',
  })
  @IsString()
  @IsOptional()
  inputVideo?: string;

  @ApiPropertyOptional({ description: '视频时长（秒）', example: 5 })
  @IsNumber()
  @IsOptional()
  duration?: number;

  @ApiPropertyOptional({ description: '帧率', example: 24 })
  @IsNumber()
  @IsOptional()
  fps?: number;

  @ApiPropertyOptional({ description: '分辨率宽度', example: 1024 })
  @IsNumber()
  @IsOptional()
  width?: number;

  @ApiPropertyOptional({ description: '分辨率高度', example: 576 })
  @IsNumber()
  @IsOptional()
  height?: number;

  @ApiPropertyOptional({ description: '视频比例', example: '9:16' })
  @IsString()
  @IsOptional()
  ratio?: string;

  @ApiPropertyOptional({
    description: '附加参数',
    example: { steps: 50, cfgScale: 7.0 },
  })
  @IsObject()
  @IsOptional()
  parameters?: Record<string, any>;
}

export class VideoProcessingResponse {
  @ApiProperty({ description: '生成的视频URL（首个）' })
  videoUrl: string;

  @ApiPropertyOptional({ description: '所有生成的视频URL列表', type: [String] })
  videoUrls?: string[];

  @ApiPropertyOptional({
    description: '异步任务的 taskId（用于客户端继续轮询）',
  })
  taskId?: string;

  @ApiPropertyOptional({ description: '预览图片URL' })
  previewUrl?: string;

  @ApiProperty({ description: '使用的模型ID', example: 'SVD' })
  modelId: string;

  @ApiProperty({ description: '处理类型', example: 'generation' })
  type: string;

  @ApiProperty({ description: '处理时间（毫秒）', example: 15000 })
  processingTime: number;

  @ApiPropertyOptional({ description: '视频时长（秒）', example: 5 })
  duration?: number;

  @ApiPropertyOptional({ description: '分辨率', example: '1024x576' })
  resolution?: string;

  @ApiPropertyOptional({ description: '额外信息', example: { seed: 789012 } })
  metadata?: Record<string, any>;

  @ApiPropertyOptional({
    description: '模型实际消耗的 tokens',
    example: { completion: 1000, total: 1000 },
  })
  tokens?: Record<string, any>;
}

export class VideoProcessingRequest {
  @ApiProperty({ description: '模型ID', example: 'SVD' })
  @IsString()
  modelId: string;

  @ApiProperty({
    description: '处理类型',
    enum: VideoProcessingType,
    example: VideoProcessingType.GENERATION,
  })
  @IsEnum(VideoProcessingType)
  type: VideoProcessingType;

  @ApiProperty({ description: '请求数据' })
  data: VideoGenerationRequest;

  @ApiPropertyOptional({ description: '附加参数' })
  @IsObject()
  @IsOptional()
  parameters?: Record<string, any>;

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

  /** 可选确定性资产命名模板；缺省保持 ai_ 随机文件 */
  @IsOptional()
  assetNaming?: AiAssetNamingTemplate;

  /**
   * 服务端重启恢复专用（非 API 入参，处理器内部传）：
   * 上一轮已提交模型拿到的远端 taskId——设置后跳过提交，直接续轮询该任务，
   * 防止 Bull 重启重新投递导致同一任务重复提交模型（重复计费）
   */
  @IsOptional()
  resumeTaskId?: string;

  /** 提交成功拿到远端 taskId 后的回调（处理器持久化到 Bull job.progress 用） */
  @IsOptional()
  onTaskId?: (taskId: string) => void | Promise<void>;
}
