import { ApiProperty } from '@nestjs/swagger';
import {
  IsString,
  IsOptional,
  IsNumber,
  IsBoolean,
  IsArray,
  ValidateNested,
  IsInt,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';

/** 衍生尾帧后置拼接项(H3 Context-IR 新契约):尾帧图不进 IR 输入,由 ComfyUI 适配器
 * 在 IR 返回后追加为参考数组最后一张并注入「首帧严格参考 <Picture N>」引导语 */
export class DerivativeFirstFrameItem {
  @ApiProperty({ example: 0, description: '0 基分镜序号(引导语注入到【分镜N+1|前)' })
  @IsNumber()
  shotIndex: number;

  @ApiProperty({ example: 'https://example.com/tail-frame.jpg', description: '已截取的上一视频尾帧URL' })
  @IsString()
  imageUrl: string;
}

/**
 * 视频生成请求 DTO
 */
export class GenerateVideoRequest {
  @ApiProperty({
    example: '电影风格，夜景氛围，悬疑紧张...',
    description: '视频生成提示词',
  })
  @IsString()
  videoPrompt: string;

  @ApiProperty({
    example: 'SVD',
    description: '使用的视频模型',
    required: false,
  })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiProperty({ example: 12, description: '视频时长（秒）', required: false })
  @IsOptional()
  @IsNumber()
  duration?: number;

  @ApiProperty({ example: '16:9', description: '视频比例', required: false })
  @IsOptional()
  @IsString()
  ratio?: string;

  @ApiProperty({
    example: '720p',
    description: '输出分辨率（用于按分辨率计费，如 480p/720p/1080p/4k）',
    required: false,
  })
  @IsOptional()
  @IsString()
  resolution?: string;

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

  @ApiProperty({ example: 5, description: '1 基分集号（视频资产命名）', required: false })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  episodeNumber?: number;

  @ApiProperty({ example: 1, description: '0 基片段数组下标（视频资产命名）', required: false })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  episodeIndex?: number;
}

/**
 * 视频生成响应 DTO
 */
export class GenerateVideoResponse {
  @ApiProperty({ example: true, description: '请求是否成功' })
  success: boolean;

  @ApiProperty({
    example: { videoUrl: 'https://example.com/video/ep-123.mp4' },
    description: '生成的视频URL',
    type: Object,
  })
  data: {
    videoUrl: string;
    taskId?: string;
    tokens?: Record<string, any>;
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

// ========== 使用首尾帧生成视频 DTO ==========

/**
 * MiniMax H3 Context-IR 提示词预热请求 DTO(批量生成前置,不扣积分不建任务)
 */
/** 单个片段的 IR 缓存判定入参(与预热请求同口径) */
export class MinimaxH3IrCacheCheckItem {
  @ApiProperty({ description: '片段 id' })
  @IsString()
  episodeId: string;

  @ApiProperty({ description: '视频生成提示词(与提交视频时一致)' })
  @IsString()
  videoPrompt: string;

  @ApiProperty({ description: '使用的视频模型', required: false })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiProperty({ description: '视频时长（秒）', required: false })
  @IsOptional()
  @IsNumber()
  duration?: number;

  @ApiProperty({ description: '视频比例', required: false })
  @IsOptional()
  @IsString()
  ratio?: string;

  @ApiProperty({ description: '首帧图片URL', required: false })
  @IsOptional()
  @IsString()
  firstFrameUrl?: string;

  @ApiProperty({ description: '尾帧图片URL', required: false })
  @IsOptional()
  @IsString()
  lastFrameUrl?: string;

  @ApiProperty({ description: '参考图URL列表', required: false })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  referenceImageUrls?: string[];

  @ApiProperty({ description: '独立参考音频URL列表(与提交视频同口径,进IR缓存签名)', required: false })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  referenceAudioUrls?: string[];
}

/**
 * MiniMax H3 IR 缓存判定请求(批量一次问完,不触发 IR)
 */
export class MinimaxH3IrCacheCheckRequest {
  @ApiProperty({ description: '待判定的片段列表', type: [MinimaxH3IrCacheCheckItem] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MinimaxH3IrCacheCheckItem)
  items: MinimaxH3IrCacheCheckItem[];
}

export class MinimaxH3IrPreprocessRequest {
  @ApiProperty({ description: '视频生成提示词(与提交视频时一致)' })
  @IsString()
  videoPrompt: string;

  @ApiProperty({ description: '使用的视频模型', required: false })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiProperty({ description: '手动重新优化:跳过已有缓存并强制重跑(保留 inflight 单飞)', required: false })
  @IsOptional()
  @IsBoolean()
  reprocess?: boolean;

  @ApiProperty({
    description:
      '只查缓存不优化:返回 cached/stale/absent,用于批量生成前判定哪些片段需要重做 IR(不触发模型调用)',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  checkOnly?: boolean;

  @ApiProperty({ description: '视频时长（秒）', required: false })
  @IsOptional()
  @IsNumber()
  duration?: number;

  @ApiProperty({ description: '视频比例', required: false })
  @IsOptional()
  @IsString()
  ratio?: string;

  @ApiProperty({ description: '首帧图片URL', required: false })
  @IsOptional()
  @IsString()
  firstFrameUrl?: string;

  @ApiProperty({ description: '尾帧图片URL', required: false })
  @IsOptional()
  @IsString()
  lastFrameUrl?: string;

  @ApiProperty({
    description: '参考图片URL列表',
    required: false,
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  referenceImageUrls?: string[];

  @ApiProperty({
    description: '独立参考音频URL列表(与提交视频同口径,进IR缓存签名)',
    required: false,
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  referenceAudioUrls?: string[];

  @ApiProperty({
    example: 'a1b2c3d4',
    description: '项目ID（前端统一附带；全局管道 forbidNonWhitelisted，DTO 必须声明）',
    required: false,
  })
  @IsOptional()
  @IsString()
  projectId?: string;
}

/**
 * 使用首尾帧生成视频请求 DTO
 */
export class GenerateVideoWithFramesRequest {
  @ApiProperty({
    example: '电影风格，夜景氛围，悬疑紧张...',
    description: '视频生成提示词',
  })
  @IsString()
  videoPrompt: string;

  @ApiProperty({
    example: 'https://example.com/first-frame.jpg',
    description: '首帧图片URL',
  })
  @IsString()
  firstFrameUrl: string;

  @ApiProperty({
    example: 'https://example.com/last-frame.jpg',
    description: '尾帧图片URL',
    required: false,
  })
  @IsOptional()
  @IsString()
  lastFrameUrl?: string;

  @ApiProperty({
    example: 'doubao-seedance-2-0-fast-260128',
    description: '使用的视频模型',
    required: false,
  })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiProperty({ example: true, description: '是否生成音频', required: false })
  @IsOptional()
  @IsBoolean()
  generateAudio?: boolean;

  @ApiProperty({
    example: 'adaptive',
    description: '视频比例',
    required: false,
  })
  @IsOptional()
  @IsString()
  ratio?: string;

  @ApiProperty({ example: 5, description: '视频时长（秒）', required: false })
  @IsOptional()
  @IsNumber()
  duration?: number;

  @ApiProperty({
    example: '720p',
    description: '视频分辨率：480p, 720p, 1080p',
    required: false,
  })
  @IsOptional()
  @IsString()
  resolution?: string;

  @ApiProperty({
    example: 120,
    description: '视频帧数（优先级高于duration）',
    required: false,
  })
  @IsOptional()
  @IsNumber()
  frames?: number;

  @ApiProperty({ example: 42, description: '随机种子', required: false })
  @IsOptional()
  @IsNumber()
  seed?: number;

  @ApiProperty({
    example: false,
    description: '是否固定摄像头',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  cameraFixed?: boolean;

  @ApiProperty({
    example: 'default',
    description: '服务等级：default 或 flex',
    required: false,
  })
  @IsOptional()
  @IsString()
  serviceTier?: string;

  @ApiProperty({
    example: 172800,
    description: '任务超时阈值（秒）',
    required: false,
  })
  @IsOptional()
  @IsNumber()
  executionExpiresAfter?: number;

  @ApiProperty({
    example: false,
    description: '是否返回生成视频的尾帧图像',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  returnLastFrame?: boolean;

  @ApiProperty({
    example: 'https://example.com/callback',
    description: '任务状态变化的回调通知地址',
    required: false,
  })
  @IsOptional()
  @IsString()
  callbackUrl?: string;

  @ApiProperty({
    example: 'user-123',
    description: '终端用户的唯一标识符，用于安全检测',
    required: false,
  })
  @IsOptional()
  @IsString()
  safetyIdentifier?: string;

  @ApiProperty({
    example: false,
    description: '是否开启样片模式（仅 seedance 1.5 pro 支持）',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  draft?: boolean;

  @ApiProperty({
    example: 'task-123',
    description: '样片任务ID（用于基于预览结果生成正式视频）',
    required: false,
  })
  @IsOptional()
  @IsString()
  draftTaskId?: string;

  @ApiProperty({
    example: [{ type: 'web_search' }],
    description: '配置模型调用的工具',
    required: false,
  })
  @IsOptional()
  tools?: Array<{ type: string; [key: string]: any }>;

  @ApiProperty({
    example: ['https://example.com/ref.mp4'],
    description: '参考视频URL列表（仅 seedance 2.0 支持）',
    required: false,
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  referenceVideos?: string[];

  @ApiProperty({
    example: ['https://example.com/ref.mp3'],
    description: '参考音频URL列表（仅 seedance 2.0 支持）',
    required: false,
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  referenceAudios?: string[];

  @ApiProperty({
    example: {
      'https://example.com/ref1.jpg': 'https://example.com/voice1.mp3',
    },
    description:
      '图片URL与音频URL的映射关系（供 Aliyun wan2.7-r2v 绑定 reference_voice 用）',
    required: false,
  })
  @IsOptional()
  referenceAudioMap?: Record<string, string>;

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

  @ApiProperty({ example: 5, description: '1 基分集号（视频资产命名）', required: false })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  episodeNumber?: number;

  @ApiProperty({ example: 1, description: '0 基片段数组下标（视频资产命名）', required: false })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  episodeIndex?: number;
}

/**
 * 使用首尾帧生成视频响应 DTO
 */
export class GenerateVideoWithFramesResponse {
  @ApiProperty({ example: true, description: '请求是否成功' })
  success: boolean;

  @ApiProperty({
    example: {
      videoUrl: 'https://example.com/video/ep-123.mp4',
      taskId: 'cgt-2025...',
    },
    description: '生成的视频URL',
    type: Object,
  })
  data: {
    videoUrl: string;
    taskId?: string;
    tokens?: Record<string, any>;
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

// ========== 使用全能参考生成视频 DTO ==========

/**
 * 使用全能参考生成视频请求 DTO
 */
export class GenerateVideoWithReferencesRequest {
  @ApiProperty({
    example: '电影风格，夜景氛围，悬疑紧张...',
    description: '视频生成提示词',
  })
  @IsString()
  videoPrompt: string;

  @ApiProperty({
    example: ['https://example.com/ref1.jpg', 'https://example.com/ref2.jpg'],
    description: '参考图片URL列表',
    type: [String],
  })
  @IsArray()
  @IsString({ each: true })
  referenceImageUrls: string[];

  @ApiProperty({
    example: 'doubao-seedance-1-0-lite-i2v-250428',
    description: '使用的视频模型',
    required: false,
  })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiProperty({ example: '16:9', description: '视频比例', required: false })
  @IsOptional()
  @IsString()
  ratio?: string;

  @ApiProperty({ example: 5, description: '视频时长（秒）', required: false })
  @IsOptional()
  @IsNumber()
  duration?: number;

  @ApiProperty({
    example: '720p',
    description: '视频分辨率：480p, 720p, 1080p',
    required: false,
  })
  @IsOptional()
  @IsString()
  resolution?: string;

  @ApiProperty({
    example: 120,
    description: '视频帧数（优先级高于duration）',
    required: false,
  })
  @IsOptional()
  @IsNumber()
  frames?: number;

  @ApiProperty({ example: 42, description: '随机种子', required: false })
  @IsOptional()
  @IsNumber()
  seed?: number;

  @ApiProperty({
    example: false,
    description: '是否固定摄像头',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  cameraFixed?: boolean;

  @ApiProperty({
    example: 'default',
    description: '服务等级：default 或 flex',
    required: false,
  })
  @IsOptional()
  @IsString()
  serviceTier?: string;

  @ApiProperty({
    example: 172800,
    description: '任务超时阈值（秒）',
    required: false,
  })
  @IsOptional()
  @IsNumber()
  executionExpiresAfter?: number;

  @ApiProperty({
    example: false,
    description: '是否返回生成视频的尾帧图像',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  returnLastFrame?: boolean;

  @ApiProperty({
    example: 'https://example.com/callback',
    description: '任务状态变化的回调通知地址',
    required: false,
  })
  @IsOptional()
  @IsString()
  callbackUrl?: string;

  @ApiProperty({
    example: 'user-123',
    description: '终端用户的唯一标识符，用于安全检测',
    required: false,
  })
  @IsOptional()
  @IsString()
  safetyIdentifier?: string;

  @ApiProperty({
    example: false,
    description: '是否开启样片模式（仅 seedance 1.5 pro 支持）',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  draft?: boolean;

  @ApiProperty({
    example: 'task-123',
    description: '样片任务ID（用于基于预览结果生成正式视频）',
    required: false,
  })
  @IsOptional()
  @IsString()
  draftTaskId?: string;

  @ApiProperty({
    example: [{ type: 'web_search' }],
    description: '配置模型调用的工具',
    required: false,
  })
  @IsOptional()
  tools?: Array<{ type: string; [key: string]: any }>;

  @ApiProperty({
    example: ['https://example.com/ref.mp4'],
    description: '参考视频URL列表（仅 seedance 2.0 支持）',
    required: false,
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  referenceVideos?: string[];

  @ApiProperty({
    example: ['https://example.com/ref.mp3'],
    description: '参考音频URL列表（仅 seedance 2.0 支持）',
    required: false,
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  referenceAudios?: string[];

  @ApiProperty({
    example: {
      'https://example.com/ref1.jpg': 'https://example.com/voice1.mp3',
    },
    description:
      '图片URL与音频URL的映射关系（供 Aliyun wan2.7-r2v 绑定 reference_voice 用）',
    required: false,
  })
  @IsOptional()
  referenceAudioMap?: Record<string, string>;

  @ApiProperty({
    example: 'https://example.com/shot1.jpg',
    description:
      '第一个分镜的参考图URL（供 VolcEngine 全能参考模式首帧引导语用）',
    required: false,
  })
  @IsOptional()
  @IsString()
  firstFrameUrl?: string;

  @ApiProperty({
    example: 'https://example.com/shotN.jpg',
    description:
      '最后一个分镜的参考图URL（供 VolcEngine 全能参考模式尾帧引导语用）',
    required: false,
  })
  @IsOptional()
  @IsString()
  lastFrameUrl?: string;

  @ApiProperty({
    type: [DerivativeFirstFrameItem],
    description:
      '衍生尾帧后置拼接(H3 Context-IR 新契约):尾帧图不混入 referenceImageUrls、提示词不含首帧引导语(IR 只吃片段基础态);由 ComfyUI 适配器在 IR 返回后追加为参考数组最后一张并按分镜注入引导语',
    required: false,
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DerivativeFirstFrameItem)
  derivativeFirstFrames?: DerivativeFirstFrameItem[];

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

  @ApiProperty({ example: 5, description: '1 基分集号（视频资产命名）', required: false })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  episodeNumber?: number;

  @ApiProperty({ example: 1, description: '0 基片段数组下标（视频资产命名）', required: false })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  episodeIndex?: number;
}

/**
 * 使用全能参考生成视频响应 DTO
 */
export class GenerateVideoWithReferencesResponse {
  @ApiProperty({ example: true, description: '请求是否成功' })
  success: boolean;

  @ApiProperty({
    example: {
      videoUrl: 'https://example.com/video/ep-123.mp4',
      taskId: 'cgt-2025...',
    },
    description: '生成的视频URL',
    type: Object,
  })
  data: {
    videoUrl: string;
    taskId?: string;
    tokens?: Record<string, any>;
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
