import { ApiProperty } from '@nestjs/swagger';
import {
  IsString,
  IsNumber,
  IsArray,
  IsOptional,
  IsBoolean,
  IsIn,
  IsInt,
  Min,
  IsNotEmpty,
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
  MinimaxH3IrCacheCheckRequest,
  MinimaxH3IrCacheCheckItem,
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

  @ApiProperty({
    example: 1,
    description:
      '分批生成标识：0 = 本集第一批（后端注入「上一集结尾状态」作承接锚点）；>0 = 本集第 N+1 批' +
      '（后端改为注入 prevBatchEnding —— 上一批末片段的收尾画面），避免每个批次都去接「上集结尾」' +
      '导致批次边界画面断裂。缺省视为 0。',
    required: false,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  batchIndex?: number;

  @ApiProperty({
    example: '镜头1：中近景固定，苏杰站在门口，暖黄灯光从门缝泄入。',
    description:
      '上一批最后一个片段的收尾画面（lastFramePrompt）：batchIndex > 0 时注入，' +
      '作为本批第一个片段的承接锚点',
    required: false,
  })
  @IsOptional()
  @IsString()
  prevBatchEnding?: string;

  @ApiProperty({
    example: 'urban-sweet',
    description:
      '剧本类型 id（项目级，step1 选择）：后端解析 genres.json 的题材指引，注入片段分解系统提示词的' +
      '「剧本类型指引」块（爽点/必备元素/节奏悬念/禁忌），使不同题材生成的分镜提示词有差异',
    required: false,
  })
  @IsOptional()
  @IsString()
  genre?: string;

  @ApiProperty({
    example: 'realism',
    description:
      '电影风格 id（step1 选择，注入片段分解提示词的视觉风格契约 styleGuide）',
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
    example: '9:16',
    description:
      '项目画幅（9:16 / 16:9 / 1:1 / 21:9）：注入画幅镜头合同，让分镜的构图/运镜符合该画幅；' +
      '必须与视频提交用的 ratio 同源，否则分镜与成片画幅不一致。缺省则不注入（行为同改动前）',
    required: false,
  })
  @IsOptional()
  @IsString()
  aspectRatio?: string;
}

export class RegenerateEpisodeShotsRequest {
  @ApiProperty({ example: 'deepseek', description: '文本模型', required: false })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiProperty({ example: '片段3：赌场对峙', description: '目标片段原标题', required: false })
  @IsOptional()
  @IsString()
  title?: string;

  @ApiProperty({
    example: '深夜，赌场VIP厅，林宸与对手隔桌对峙……',
    description: '用户修改后的片段简介（重新生成分镜的唯一剧情来源）',
  })
  @IsString()
  @IsNotEmpty()
  description: string;

  @ApiProperty({
    example: 2,
    description: '片段在整集中的真实下标（衍生判定/默认标题回退用，前端按 index 升序过滤 deleted 后计算）',
  })
  @IsNumber()
  episodeIndex: number;

  @ApiProperty({
    example: true,
    description: '是否异步执行（返回 jobId，进 AI 队列）',
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  async?: boolean;

  @ApiProperty({
    description: '角色列表（前端已按当前分集 activeCharacterIds 过滤+形象照按分集过滤+精简）',
    required: false,
    type: () => CharacterInfoDto,
    isArray: true,
  })
  @IsOptional()
  @IsArray()
  characters?: CharacterInfoDto[];

  @ApiProperty({
    description: '场景列表（前端已按当前分集 activeSceneIds 过滤）',
    required: false,
    type: () => SceneInfoDto,
    isArray: true,
  })
  @IsOptional()
  @IsArray()
  scenes?: SceneInfoDto[];

  @ApiProperty({
    description: '道具列表（前端已按当前分集 activePropIds 过滤）',
    required: false,
    type: () => PropInfoDto,
    isArray: true,
  })
  @IsOptional()
  @IsArray()
  props?: PropInfoDto[];

  @ApiProperty({
    example: 1,
    description: '当前分集序号（仅作上下文记录，清单已按分集过滤）',
    required: false,
  })
  @IsOptional()
  @IsNumber()
  episodeNumber?: number;

  @ApiProperty({
    description: '本集事件分桶文本（事件密度防火墙，可选）',
    required: false,
  })
  @IsOptional()
  @IsString()
  episodeOutline?: string;

  @ApiProperty({
    example: 15,
    description: '片段时长上限（秒）:15 或 30',
    required: false,
  })
  @IsOptional()
  @IsIn([15, 30])
  maxEpisodeDuration?: number;

  @ApiProperty({ example: 'drama', description: '创作模式', required: false })
  @IsOptional()
  @IsString()
  creationMode?: string;

  @ApiProperty({
    example: 'urban-sweet',
    description:
      '剧本类型 id（项目级）：注入单片段重生成系统提示词的「剧本类型指引」块，与整集生成同源',
    required: false,
  })
  @IsOptional()
  @IsString()
  genre?: string;

  @ApiProperty({ example: 'realism', description: '电影风格 id', required: false })
  @IsOptional()
  @IsString()
  agentType?: string;

  @ApiProperty({ example: 'realism_urban', description: '子风格 id', required: false })
  @IsOptional()
  @IsString()
  subStyle?: string;

  @ApiProperty({ example: 'cinematic', description: '画风 id', required: false })
  @IsOptional()
  @IsString()
  artStyle?: string;

  @ApiProperty({
    example: '9:16',
    description:
      '项目画幅（9:16 / 16:9 / 1:1 / 21:9）：注入画幅镜头合同，让分镜的构图/运镜符合该画幅；' +
      '必须与视频提交用的 ratio 同源。缺省则不注入（行为同改动前）',
    required: false,
  })
  @IsOptional()
  @IsString()
  aspectRatio?: string;

  @ApiProperty({
    example: 'a1b2c3d4',
    description: '项目ID（用于AI资产目录隔离）',
    required: false,
  })
  @IsOptional()
  @IsString()
  projectId?: string;

  @ApiProperty({
    example: '林宸坐在赌桌旁，手中筹码散落……',
    description: '上一片段结尾定格（首镜承接锚点，可选）',
    required: false,
  })
  @IsOptional()
  @IsString()
  anchorPrevious?: string;

  @ApiProperty({
    example: '对手推来一张支票……',
    description: '下一片段首帧定格（末镜衔接锚点，可选）',
    required: false,
  })
  @IsOptional()
  @IsString()
  anchorNext?: string;
}

/** 一句话故事描述 → 片段简介（Step4 片段卡片「生成简介」按钮，同步轻量任务） */
export class GenerateEpisodeSynopsisRequest {
  @ApiProperty({ example: 'deepseek', description: '文本模型', required: false })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiProperty({
    example: '林宸在赌场用灌铅骰子反杀王管事，赢回苏家老宅',
    description: '一句话故事描述（唯一剧情来源）',
  })
  @IsString()
  @IsNotEmpty()
  idea: string;

  @ApiProperty({
    description: '角色清单（前端已按当前分集 activeCharacterIds 过滤，仅名称+年龄+描述）',
    required: false,
    type: () => CharacterInfoDto,
    isArray: true,
  })
  @IsOptional()
  @IsArray()
  characters?: CharacterInfoDto[];

  @ApiProperty({
    description: '场景清单（前端已按当前分集 activeSceneIds 过滤，仅名称+描述）',
    required: false,
    type: () => SceneInfoDto,
    isArray: true,
  })
  @IsOptional()
  @IsArray()
  scenes?: SceneInfoDto[];

  @ApiProperty({
    example: 'a1b2c3d4',
    description: '项目ID（用于AI资产目录隔离）',
    required: false,
  })
  @IsOptional()
  @IsString()
  projectId?: string;

  @ApiProperty({
    example: 'story',
    description: '创作模式（drama/story/mood，缺省 drama）：决定渲染哪个模式的片段简介模板',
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
      truncated: false,
      repairStrategy: 'last-complete-element',
    },
    description:
      '生成的片段列表；truncated=true 表示模型输出被截断、修复管线已裁到最后一个完整片段，前端需告警',
    type: Object,
  })
  data: {
    episodes: EpisodeDto[];
    /** JSON 半截被修复管线丢弃性截断时为 true（模型输出超预算等），前端据此弹告警 */
    truncated?: boolean;
    /** 触发截断修复的策略名（json-tail-drop/balance-cut/last-complete-element 等），仅排障用 */
    repairStrategy?: string;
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
