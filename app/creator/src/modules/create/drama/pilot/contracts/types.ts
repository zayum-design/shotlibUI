/**
 * 契约层：领域类型定义
 *
 * 字段逐个对照 app/creator/src/shared/types/index.ts 复制（仅保留 pilot 需要的），
 * 不得改名/改类型；ModelInfo 对照
 * app/creator/src/modules/create/drama/workflow/api/modelApi.ts。
 */

/** 来源：app/creator/src/shared/types/index.ts 的 CharacterImage 接口 */
export interface CharacterImage {
  id?: string; // creator_instant_assets 行主键（内部关联使用）
  assetId?: string; // image_asset 行的 UUID（所有模式统一语义，用于 resolveImageAssets 解析显示 URL）
  imageUrl?: string; // 解析后的可访问 URL（运行时缓存，不持久化）
  isGenerating?: boolean;
  prompt?: string; // 生成该图片时使用的提示词
  name?: string; // 图片名称（如"头像"、"校服照"、"正装照"）
  isPortrait?: boolean; // 是否为形象照（区别于多视图）
  viewType?: string; // 多视图类型：front/right/back
  ageVariant?: number; // 年龄变体标记（如 70 表示该图是角色70岁版本），仅头像/形象照使用
  // 生成该图片使用的模型ID（即时创作形象照使用）
  model?: string;
  // 合规状态由 image_asset.data[requires_compliance_key] 管理，运行时通过 getCachedImageData() 读取
  // 素材库关联信息（从 creator_user_materials 选中时填充）
  userAssetId?: number; // 素材库记录ID
  assetType?: string; // 素材类型（如 character）
  groupId?: string; // 素材组ID
  // 形象照所属分集（用于按分集隔离形象照）；多视图/头像不设此字段
  episodeNumber?: number;
}

/** 来源：app/creator/src/shared/types/index.ts 的 Character 接口 */
export interface Character {
  id: string;
  name: string;
  gender?: string; // 角色性别（"男" / "女"），由剧本分解大模型明确返回
  age?: string | number; // 角色年龄，由剧本分解大模型明确返回
  description: string;
  imagePrompt: string;
  avatarPrompt: string;
  voicePrompt?: string; // 角色音色/声音描述提示词 (text_prompt)，用于情感微调
  voiceUrl?: string; // 生成的音色音频URL
  ttsSpeakerId?: string; // 选中的TTS音色ID (speaker_id)
  avatarImages?: CharacterImage[]; // 头像图片数组（仅保存 assetId）
  currentAvatarIndex?: number;
  avatarSource?: 'generated' | 'asset' | 'upload'; // 头像来源：generated=AI生成(虚拟人物)，asset=真人资产库(真人角色)，upload=本地上传
  fullBodyImages?: CharacterImage[]; // 形象照数组（仅保存 assetId，isPortrait=true）
  multiViewImages?: CharacterImage[]; // 人物多视图数组（仅保存 assetId，isPortrait=false）
  model: string;
  isGenerating?: boolean;
  isGeneratingAvatar?: boolean;
  isGeneratingViews?: boolean;
  isNew?: boolean; // 相对于上一集是否为新增角色
  characterAudios?: Array<{ audioType: string; cosUrl?: string }>; // 角色音频引用
}

/** 来源：app/creator/src/shared/types/index.ts 的 Scene 接口 */
export interface Scene {
  id: string;
  name: string; // 场景名称
  description: string; // 场景描述
  location: string; // 地点
  timeOfDay: string; // 时间段（清晨/上午/中午/下午/傍晚/深夜）
  season: string; // 季节
  weather: string; // 天气
  imagePrompt: string; // 图像生成提示词
  imageAssetIds?: string[]; // 场景图片资产ID数组（4个）
  resolvedImageUrls?: string[]; // 解析后的场景图片URL（运行时缓存，不持久化）
  imageUrls?: string[]; // 兼容旧数据：场景图片URLs
  isGenerating?: boolean;
  model: string;
  isNew?: boolean; // 相对于上一集是否为新增场景
  isDerived?: boolean; // 片段衍生场景：入库持久化，但场景管理界面不显示
}

/** 来源：app/creator/src/shared/types/index.ts 的 MAX_PORTRAITS_PER_CHARACTER 常量 */
/** 单角色形象照数量上限（batch 生成/跨集合并/槽位填充统一引用，禁止各处硬编码） */
export const MAX_PORTRAITS_PER_CHARACTER = 9;

/** 来源：app/creator/src/shared/types/index.ts 的 Prop 接口 */
export interface Prop {
  id: string;
  name: string; // 道具名称
  description?: string; // 道具简介（外观及剧中用途）
  imagePrompt?: string; // 道具图片生成提示词
  imageAssetIds?: string[]; // 道具图片资产ID数组
  resolvedImageUrls?: string[]; // 解析后的道具图片URL（运行时缓存，不持久化）
  imageUrls?: string[]; // 兼容旧数据：道具图片URLs
  isGenerating?: boolean;
  model?: string;
  isNew?: boolean; // 相对于上一集是否为新增道具
}

/** 来源：app/creator/src/shared/types/index.ts 的 Era 接口 */
export interface Era {
  id: string;
  name: string; // 时代名称
  description: string; // 时代描述
  year: string; // 年份范围
  location: string; // 地理背景
  socialBackground: string; // 社会背景
  culturalFeatures: string; // 文化特征
  visualStyle: string; // 视觉风格提示词
  globalPrompt: string; // 故事全局提示词（含人物装束，仅用于角色/首尾帧等含人物的图像）
  sceneStylePrompt?: string; // 场景专用全局风格前缀（只含色调/光影/质感，禁人物与剧情元素）；旧项目无此字段时场景不加前缀
  model: string;
}

/** 来源：app/creator/src/shared/types/index.ts 的 RelationshipType */
export type RelationshipType =
  | '恋人' // 恋人关系
  | '夫妻' // 夫妻关系
  | '父母子女' // 父母子女关系
  | '兄弟姐妹' // 兄弟姐妹关系
  | '朋友' // 朋友关系
  | '同事' // 同事关系
  | '上下级' // 上下级关系
  | '恋人未满' // 暧昧关系
  | '对手' // 对手/敌对关系
  | '陌生人'; // 陌生人

/** 来源：app/creator/src/shared/types/index.ts 的 CharacterRelationship 接口 */
export interface CharacterRelationship {
  id: string;
  fromCharacterId: string; // 关系起点角色ID
  fromCharacterName: string; // 关系起点角色名
  toCharacterId: string; // 关系终点角色ID
  toCharacterName: string; // 关系终点角色名
  relationship: RelationshipType; // 关系类型
  description: string; // 关系描述
  intensity: number; // 关系强度 1-10
}

/** 来源：app/creator/src/shared/types/index.ts 的 RelationshipNetwork 接口 */
export interface RelationshipNetwork {
  id: string;
  name: string; // 关系网名称
  description: string; // 关系网描述
  relationships: CharacterRelationship[];
}

/** 来源：app/creator/src/shared/types/index.ts 的 VideoGenerationMode */
export type VideoGenerationMode = 'first_last_frame' | 'reference_image';

/** 来源：app/creator/src/shared/types/index.ts 的 GeneratedVideo 接口 */
export interface GeneratedVideo {
  url: string;
  sequence: number; // 顺序编号
  createdAt: string; // 生成时间 ISO
  timestamp: number; // 加入时间 unix ms
  generationMode?: VideoGenerationMode;
  assetId?: string; // 项目资产库视频资产ID（creator_drama_project_assets.asset_key）
  /** 该历史视频自身的生成参数，优先从新规范 URL 解析；不能用下一次生成设置回填 */
  model?: string;
  resolution?: string;
  version?: number; // 1=基础文件名；2 起对应 _v2、_v3
}

// ---- Shot 依赖的镜头枚举类型（来源：app/creator/src/shared/types/index.ts）----

/** 来源：app/creator/src/shared/types/index.ts 的 CameraMovement */
export type CameraMovement =
  | 'static' // 固定
  | 'push_in' // 推
  | 'pull_out' // 拉
  | 'pan_left' // 左摇
  | 'pan_right' // 右摇
  | 'tilt_up' // 上摇
  | 'tilt_down' // 下摇
  | 'track' // 跟踪
  | 'dolly' // 移动
  | 'crane_up' // 升降-升
  | 'crane_down' // 升降-降
  | 'rotate' // 旋转
  | 'zoom' // 变焦
  | 'handheld' // 手持晃动
  | 'through_legs' // 双腿叉开
  | 'over_waist' // 过腰
  | 'over_shoulder' // 过肩
  | 'reverse_swoop' // 反向包抄
  | 'god_view' // 上帝视角
  | 'bay_orbit' // 迈克尔贝环绕
  | 'rack_focus'; // 虚实焦切换

/** 来源：app/creator/src/shared/types/index.ts 的 ShotType */
export type ShotType =
  | 'extreme_close_up'
  | 'close_up'
  | 'medium_close_up'
  | 'medium'
  | 'medium_long'
  | 'long'
  | 'extreme_long'
  | 'two_shot'
  | 'over_shoulder'
  | 'pov'
  | 'aerial';

/** 来源：app/creator/src/shared/types/index.ts 的 CameraAngle */
export type CameraAngle =
  | 'eye_level'
  | 'low_angle'
  | 'high_angle'
  | 'bird_eye'
  | 'worm_eye'
  | 'dutch_angle';

/** 来源：app/creator/src/shared/types/index.ts 的 LightingType */
export type LightingType =
  | 'natural'
  | 'soft'
  | 'hard'
  | 'rembrandt'
  | 'backlight'
  | 'rim'
  | 'practical'
  | 'cinematic';

/** 来源：app/creator/src/shared/types/index.ts 的 MoodType */
export type MoodType =
  | 'bright'
  | 'dark'
  | 'warm'
  | 'cool'
  | 'moody'
  | 'ethereal'
  | 'noir'
  | 'vibrant';

/** 来源：app/creator/src/shared/types/index.ts 的 ShotReferenceAsset 接口 */
export interface ShotReferenceAsset {
  type: 'image' | 'video' | 'audio';
  assetId: string; // 附件 URL（!<ref> 标签、缩略图展示、按 URL 移除标签均依赖此字段）
  name?: string;
  assetKey?: string; // image_asset 行 UUID（合规检查结果持久化到该行 data；历史数据无此字段）
}

/** 来源：app/creator/src/shared/types/index.ts 的 Shot 接口 */
export interface Shot {
  id: string;
  duration: number; // 秒,上限随项目片段时长配置(15/30)
  cameraMovements: CameraMovement[]; // 运镜方式（可多选）
  shotType: ShotType; // 镜头类型
  cameraAngle: CameraAngle; // 摄像机角度
  lighting: LightingType; // 灯光设定
  mood: MoodType; // 氛围
  prompt: string; // 分镜提示词（已替换标记），对白内容已嵌入其中
  rawPrompt?: string; // 原始分镜提示词（未替换标记）
  referencePrompt?: string; // 分镜参考图提示词（已替换标记，静态画面，无台词/旁白）
  rawReferencePrompt?: string; // 原始分镜参考图提示词（未替换标记）
  dialogue?: string; // 分镜对白（与 prompt 中 {} 内文字一致；无对白时为空字符串）
  referenceImageUrl?: string; // 分镜参考图URL
  referenceImageAssetId?: string; // 分镜参考图资产ID（image_asset UUID，合规模型读取合规状态用）
  isGeneratingReferenceImage?: boolean; // 是否正在生成分镜参考图
  useReferenceAsFirstFrame?: boolean; // 是否将该分镜参考图作为起始帧参照
  referenceAssets?: ShotReferenceAsset[]; // 分镜参考附件（上传的图片/视频/音频）
}

/** 来源：app/creator/src/shared/types/index.ts 的 Episode 接口 */
export interface Episode {
  id: string;
  title: string;
  description: string;
  videoPrompt: string;
  /** videoPrompt 的 HTML 版(带角色/场景标记,convertPromptToHtml 产物;重建分镜时后端原样带回) */
  htmlPrompt?: string;
  model: string;
  isGenerating?: boolean;
  generatedVideoUrl?: string;
  generatedVideoAssetId?: string; // 当前视频的项目资产库资产ID
  generatedVideos?: GeneratedVideo[]; // 历史视频列表
  shots?: Shot[]; // 分镜列表
  // 首帧和尾帧
  firstFramePrompt?: string; // 首帧提示词
  firstFrameImageUrl?: string; // 首帧图片URL
  firstFrameImageAssetId?: string; // 首帧图片资产ID
  lastFramePrompt?: string; // 尾帧提示词
  lastFrameImageUrl?: string; // 尾帧图片URL
  lastFrameImageAssetId?: string; // 尾帧图片资产ID
  isGeneratingFirstFrame?: boolean; // 首帧生成中
  isGeneratingLastFrame?: boolean; // 尾帧生成中
  isExpandingFirstFrame?: boolean; // 首帧扩图中
  isExpandingLastFrame?: boolean; // 尾帧扩图中
  frameModel?: string; // 首帧图片生成模型
  lastFrameModel?: string; // 尾帧图片生成模型
  firstLastFrameVideoPrompt?: string; // 首尾帧生成视频的专用提示词
  firstFrameDialogue?: string; // 首帧对白
  lastFrameDialogue?: string; // 尾帧对白
  // 视频生成方式
  videoGenerationMode: VideoGenerationMode; // 视频生成方式：首尾帧或参考图（必须有值）
  // 参考图列表（用于 reference_image 模式）
  referenceImages?: string[]; // 参考图片URLs
  // 视频生成参数
  videoDuration: number; // 视频时长（秒）（必须有值）
  videoResolution?: string; // 视频分辨率（按模型 model.json supports.resolutions，如 480p/720p/1080p/2K）
  // 视频生成任务
  videoTaskId?: string; // 视频生成任务ID
  videoTaskStatus?: 'pending' | 'processing' | 'completed' | 'failed' | 'timeout'; // 视频生成任务状态
  videoTaskError?: string; // 视频生成错误信息
  videoTaskRetryCount?: number; // 重试次数
  /** 视频任务命名快照：提交时确定，恢复轮询不得随当前页面设置/片段顺序漂移 */
  videoTaskNaming?: {
    episodeNumber: number;
    episodeIndex: number;
    modelId: string;
    resolution?: string;
    referenceMode: boolean;
  };
  videoGenerationProgress?: number; // 视频生成进度 0-100
  // 片段序号（generateEpisodes 生成时为数组位置；新增/衍生片段设为唯一大值 episodes.length，
  // 避免后端 syncScenesFromEpisodeData 用 episode_number 匹配 scene 时与现有片段冲突被覆盖）
  index?: number;
  // 软删除标记：true 时前端不显示/不导出/不参与批量生成，但数据保留在 episodes 数组（后端 scene 行保留，可恢复）
  deleted?: boolean;
  // 衍生片段开关：true 时生成视频必须以上一片段已生成的视频末帧作为分镜1首帧参照图
  isDerivative?: boolean;
  // 衍生适用性四项自检（片段分解 LLM 输出 continuity 透传，与后端三级判定同源）
  continuity?: {
    sameScene: boolean;
    sameCast: boolean;
    timeContinuous: boolean;
    anchorEnding: boolean;
  };
  // 衍生参考方式（isDerivative 开启时生效，缺省 'first_frame'）
  derivativeRefMode?: 'video' | 'first_frame';
  // 衍生首帧的截帧来源视频 URL：上一视频重出后与新 URL 不一致 → 幂等检查判定失效并重截
  firstFrameSourceVideoUrl?: string;
}

// ============ pilot 自有契约类型（非 creator 直接复制）============

/**
 * 统一 API 响应包装（creator controller 的 ControllerResponse 形状；
 * 外层 ResponseInterceptor 的 {code,message,data} 由 client.ts 的 unpack 剥掉）
 */
export interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
  error?: string;
}

/**
 * 模型注册表条目
 * 来源：app/creator/src/modules/create/drama/workflow/api/modelApi.ts 的 ModelInfo 接口
 * （后端 GET /api/creator/models 返回 data:{models: ModelInfo[], sceneImageAspectRatio}）
 */
export interface ModelInfo {
  id: string;
  name: string;
  type: 'text' | 'image' | 'video' | 'voice';
  description?: string;
  enabled?: boolean;
  /** 单次请求最小时长预算（后端 model.json 变体级配置）：慢速模型据此放宽请求超时 */
  requestTimeoutMs?: number;
  /** 视频模型时长配置 */
  duration?: {
    min: number;
    max: number;
    default: number;
    allowAuto: boolean;
  };
  /** 能力位：first_frame/last_frame/reference_image/reference_video/reference_audio/generate_audio/context_ir 等 */
  supports?: {
    text_to_video?: boolean;
    first_frame?: boolean;
    last_frame?: boolean;
    reference_image?: boolean;
    reference_video?: boolean;
    reference_audio?: boolean;
    generate_audio?: boolean;
    resolution?: boolean;
    ratio?: boolean;
    duration?: boolean;
    watermark?: boolean;
    seed?: boolean;
    negative_prompt?: boolean;
    prompt_extend?: boolean;
    requires_compliance?: boolean;
    [key: string]: any;
  };
  priceType?: string;
  price?: number;
  creditPrice?: number;
  creditPrice1080p?: number;
  /** 按输出分辨率区分的积分单价（积分/秒），优先于 creditPrice1080p/creditPrice */
  resolutionPrices?: Record<string, { price?: number; credit_price?: number }>;
  provider?: string;
  rpm?: number;
  concurrentLimit?: number;
  ipm?: number;
  /** 推荐模型标记（后端 model.json variant.recommended 下发） */
  recommended?: boolean;
  /** 深度思考模型标记（后端 model.json variant.reasoning 下发）：剧本生成走流式并展示思考过程 */
  reasoning?: boolean;
  /**
   * 单次调用的「正文」输出预算（后端 model.json variant.maxOutputTokens 扣掉推理缓冲后下发）：
   * 片段分解按此决定每批拍数，避免正文预算被思考吃穿或批次超出上限
   */
  outputTokenBudget?: number;
}

/**
 * 并发队列信息
 * 来源：backend/src/apps/portal/creator/shared/ai/application/variant-concurrency.guard.ts
 * 的 getJobQueueInfo 返回结构（queue-status.controller.ts 再补 etaSeconds）
 */
export interface JobQueueInfo {
  /** running=正在执行；queued=排队中（带 position）；unknown=不在队列 */
  state: 'running' | 'queued' | 'unknown';
  /** 排队位置（1 起；state=queued 时存在） */
  position?: number;
  waitingCount: number;
  runningCount: number;
  max: number;
  avgDurationMs: number;
  /** 预计等待秒数（state=queued 且能算出时存在） */
  etaSeconds?: number;
}

/**
 * 预览文档：本地模拟预览与远端真实预览的对照结构。
 * 结构宽松（各 generate 端点的 preview 响应形态不一），apiDocUrl 指向后端预览 API 文档。
 */
export interface PreviewDoc {
  /** 本地模拟预览（把真实请求体提交给 test-vendor/mock 得到的产物） */
  local: {
    url?: string;
    images?: string[];
    body?: Record<string, unknown>;
    [key: string]: unknown;
  };
  /** 远端真实预览（preview=true 提交后端返回的产物） */
  remote: {
    url?: string;
    images?: string[];
    raw?: unknown;
    [key: string]: unknown;
  };
  /** 后端预览能力 API 文档地址（如有） */
  apiDocUrl?: string;
}
