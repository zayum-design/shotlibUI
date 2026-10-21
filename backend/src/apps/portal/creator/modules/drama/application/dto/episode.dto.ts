import { ApiProperty } from '@nestjs/swagger';
import {
  IsString,
  IsNumber,
  IsArray,
  IsOptional,
  IsBoolean,
  IsIn,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

// 从子模块导入（供当前文件内部使用）
import { SceneInfoDto } from './scene.dto';
import { ShotDto } from './shot.dto';

// 重新导出（保持向后兼容）
export { SceneInfoDto } from './scene.dto';
export { ShotDto } from './shot.dto';
export {
  GenerateFrameImageRequest,
  GenerateFrameImageResponse,
} from './frame-image.dto';
export {
  GenerateVideoRequest,
  GenerateVideoResponse,
  GenerateVideoWithFramesRequest,
  GenerateVideoWithFramesResponse,
  GenerateVideoWithReferencesRequest,
  GenerateVideoWithReferencesResponse,
  MinimaxH3IrPreprocessRequest,
} from './episode-video.dto';

// 角色信息 DTO（包含头像）
export class CharacterInfoDto {
  @ApiProperty({ example: 'char-123', description: '角色ID' })
  @IsString()
  id: string;

  @ApiProperty({ example: '林小雨', description: '角色姓名' })
  @IsString()
  name: string;

  @ApiProperty({
    example: '25岁，年轻女记者',
    description: '角色描述',
    required: false,
  })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({
    example: '25岁',
    description: '角色年龄（年龄阶段拆分角色用于区分童年/成年等）',
    required: false,
  })
  @IsOptional()
  @IsString()
  age?: string;

  @ApiProperty({
    example: 'https://example.com/avatar.jpg',
    description: '角色头像URL',
    required: false,
  })
  @IsOptional()
  @IsString()
  avatarUrl?: string;

  @ApiProperty({
    example: 'https://example.com/fullbody.jpg',
    description: '角色三视图URL',
    required: false,
  })
  @IsOptional()
  @IsString()
  fullBodyUrl?: string;
}

// 片段 DTO
export class EpisodeDto {
  @ApiProperty({ example: 'ep-123', description: '片段ID' })
  @IsString()
  id: string;

  @ApiProperty({ example: '片段1：意外相遇', description: '片段标题' })
  @IsString()
  title: string;

  @ApiProperty({
    example: '主角在街头偶遇神秘人物...',
    description: '片段描述',
  })
  @IsString()
  description: string;

  @ApiProperty({
    example: '【分镜1 | 5s】远景，固定运镜...',
    description: '视频生成提示词（已替换标记）',
  })
  @IsString()
  videoPrompt: string;

  @ApiProperty({
    example: '【分镜1 | 5s】远景，固定运镜...',
    description: '视频生成提示词（未替换标记）',
    required: false,
  })
  @IsOptional()
  @IsString()
  rawVideoPrompt?: string;

  @ApiProperty({ example: 'SVD', description: '使用的视频模型' })
  @IsString()
  model: string;

  @ApiProperty({ description: '分镜列表', type: () => ShotDto, isArray: true })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ShotDto)
  shots: ShotDto[];

  @ApiProperty({ example: false, description: '是否正在生成', required: false })
  @IsOptional()
  @IsBoolean()
  isGenerating?: boolean;

  @ApiProperty({
    example: 'https://example.com/video.mp4',
    description: '生成的视频URL',
    required: false,
  })
  @IsOptional()
  @IsString()
  generatedVideoUrl?: string;

  @ApiProperty({
    example:
      '@<role character-id="char-123">林薇</role>走进#<scene scene-id="scene-123">场景</scene>...',
    description: '首帧图片生成提示词（已替换标记）',
    required: false,
  })
  @IsOptional()
  @IsString()
  firstFramePrompt?: string;

  @ApiProperty({
    example: '林薇走进场景...',
    description: '首帧图片生成提示词（未替换标记）',
    required: false,
  })
  @IsOptional()
  @IsString()
  rawFirstFramePrompt?: string;

  @ApiProperty({
    example: '@<role character-id="char-123">林薇</role>微笑...',
    description: '尾帧图片生成提示词（已替换标记）',
    required: false,
  })
  @IsOptional()
  @IsString()
  lastFramePrompt?: string;

  @ApiProperty({
    example: '林薇微笑...',
    description: '尾帧图片生成提示词（未替换标记）',
    required: false,
  })
  @IsOptional()
  @IsString()
  rawLastFramePrompt?: string;

  @ApiProperty({
    example: '电影风格，夜景氛围，悬疑紧张...',
    description: '首尾帧视频生成提示词（已替换标记）',
    required: false,
  })
  @IsOptional()
  @IsString()
  firstLastFrameVideoPrompt?: string;

  @ApiProperty({
    example: '电影风格，夜景氛围，悬疑紧张...',
    description: '首尾帧视频生成提示词（未替换标记）',
    required: false,
  })
  @IsOptional()
  @IsString()
  rawFirstLastFrameVideoPrompt?: string;

  @ApiProperty({
    example: '林薇："这一切终于要结束了。"',
    description: '首帧对白（已替换标记）',
    required: false,
  })
  @IsOptional()
  @IsString()
  firstFrameDialogue?: string;

  @ApiProperty({
    example: '林薇："这一切终于要结束了。"',
    description: '原始首帧对白（未替换标记）',
    required: false,
  })
  @IsOptional()
  @IsString()
  rawFirstFrameDialogue?: string;

  @ApiProperty({
    example: '陈明远："我会永远记住这一天。"',
    description: '尾帧对白（已替换标记）',
    required: false,
  })
  @IsOptional()
  @IsString()
  lastFrameDialogue?: string;

  @ApiProperty({
    example: '陈明远："我会永远记住这一天。"',
    description: '原始尾帧对白（未替换标记）',
    required: false,
  })
  @IsOptional()
  @IsString()
  rawLastFrameDialogue?: string;
}

/** 道具信息（分镜提示词通过【道具:名】标记引用，imageUrl 供参考图关联） */
export class PropInfoDto {
  @ApiProperty({ example: 'prop-123', description: '道具ID' })
  @IsString()
  id: string;

  @ApiProperty({ example: '老式怀表', description: '道具名称' })
  @IsString()
  name: string;

  @ApiProperty({
    example: '父亲遗留的黄铜怀表，表盖刻着缠枝纹',
    description: '道具简介（外观及剧中用途）',
    required: false,
  })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({
    example: 'https://example.com/prop.jpg',
    description: '道具图片URL',
    required: false,
  })
  @IsOptional()
  @IsString()
  imageUrl?: string;
}

export class GenerateEpisodeRequest {
  @ApiProperty({
    example: '第一幕\n场景：繁华都市的街道...',
    description: '剧本内容',
  })
  @IsString()
  script: string;

  @ApiProperty({
    example: [
      {
        id: 'char-123',
        name: '林小雨',
        description: '年轻女记者',
        avatarUrl: 'https://...',
      },
    ],
    description: '角色列表（包含头像URL）',
    required: false,
    type: () => CharacterInfoDto,
    isArray: true,
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CharacterInfoDto)
  characters?: CharacterInfoDto[];

  @ApiProperty({
    example: [
      {
        id: 'scene-123',
        name: '咖啡馆',
        description: '繁华都市的咖啡馆',
        imageUrl: 'https://...',
      },
    ],
    description: '场景列表（包含图片URL）',
    required: false,
    type: () => SceneInfoDto,
    isArray: true,
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SceneInfoDto)
  scenes?: SceneInfoDto[];

  @ApiProperty({
    example: [
      {
        id: 'prop-123',
        name: '老式怀表',
        description: '父亲遗留的黄铜怀表',
        imageUrl: 'https://...',
      },
    ],
    description: '道具列表（分镜提示词通过【道具:名】标记引用）',
    required: false,
    type: () => PropInfoDto,
    isArray: true,
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PropInfoDto)
  props?: PropInfoDto[];

  @ApiProperty({
    example: 'deepseek',
    description: '使用的文本模型',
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
    example: 'a1b2c3d4',
    description: '项目ID（用于AI资产目录隔离）',
    required: false,
  })
  @IsOptional()
  @IsString()
  projectId?: string;

  @ApiProperty({
    example: 2,
    description: '当前分集号（>1 时后端自动注入上集结尾状态以保证连续性）',
    required: false,
  })
  @IsOptional()
  @IsNumber()
  episodeNumber?: number;

  @ApiProperty({
    example: 'thisEpisode: 事件A、事件B\nreservedForLater: 伏笔C',
    description:
      '本集事件分桶文本（来自剧本分解的分集纲要 episodeOutlines，事件密度防火墙）',
    required: false,
  })
  @IsOptional()
  @IsString()
  episodeOutline?: string;

  @ApiProperty({
    example: 30,
    description:
      '片段时长上限（秒）:15 或 30,30s 仅长片段模型（如 seedance2.5）支持。默认 15',
    required: false,
  })
  @IsOptional()
  @IsNumber()
  @IsIn([15, 30])
  maxEpisodeDuration?: number;

  @ApiProperty({
    example: 'story',
    description:
      '创作模式（项目级，决定片段分解的结构规则叠加层）:drama(付费短剧，默认) / story(故事短片) / mood(氛围情绪短片)',
    required: false,
  })
  @IsOptional()
  @IsString()
  creationMode?: string;
}

export class GenerateEpisodeResponse {
  @ApiProperty({ example: true, description: '请求是否成功' })
  @IsBoolean()
  success: boolean;

  @ApiProperty({
    example: {
      episodes: [
        {
          id: 'ep-123',
          title: '片段1：意外相遇',
          description: '林小雨在街头偶遇陈明远',
          shots: [],
        },
      ],
    },
    description: '生成的片段列表',
    type: Object,
  })
  data: {
    episodes: EpisodeDto[];
  };

  @ApiProperty({
    example: '错误信息',
    description: '错误信息',
    required: false,
  })
  @IsOptional()
  @IsString()
  error?: string;
}

// [Step5] 视频合并请求片段
export class ComposeSegmentDto {
  @ApiProperty({
    example: 'https://example.com/segment_0.mp4',
    description: '片段视频 URL',
    required: false,
  })
  @IsOptional()
  @IsString()
  videoUrl?: string;
}

// [Step5] 合并当前分集片段视频请求
export class ComposeEpisodeVideosRequest {
  @ApiProperty({
    type: [ComposeSegmentDto],
    description: '待合并的片段视频列表（按播放顺序）',
  })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ComposeSegmentDto)
  segments: ComposeSegmentDto[];

  @ApiProperty({
    example: 'proj-123',
    description: '项目ID（用于资产目录隔离）',
    required: false,
  })
  @IsOptional()
  @IsString()
  projectId?: string;
}
