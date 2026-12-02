// 角色图片对象（头像/全身照/形象照统一结构）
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
  // 合规状态由 image_asset.data[requires_compliance_key] 管理，运行时通过 projectSyncApi.getCachedImageData() 读取
  // 素材库关联信息（从 creator_user_materials 选中时填充）
  userAssetId?: number; // 素材库记录ID
  assetType?: string; // 素材类型（如 character）
  groupId?: string; // 素材组ID
  // 形象照所属分集（用于按分集隔离形象照）；多视图/头像不设此字段
  episodeNumber?: number;
  /**
   * 该图由「头像+四格表情+三视图」设定图版式（avatar_expressions）生成时记录的资产 ID。
   * 判定（见 workflow/utils/characterSheet.ts 的 isCharacterSheet）：开关开启且
   * `sheetAssetId === assetId` 才视为设定图 —— 绑定资产 ID 而非布尔标记，
   * 上传/拖拽替换后 assetId 变化 ⇒ 标记自动失效，不会把普通图误判成设定图。
   */
  sheetAssetId?: string;
  // 生成历史条目专用：快照时间（进入历史数组的时刻）
  snapshotAt?: string;
  // 生成历史条目专用（形象照）：来源槽位在 fullBodyImages 中的下标，恢复时优先原位替换
  historySlotIndex?: number;
}

// 多视图标签（历史命名，现对应 multiViewImages）
export const FULL_BODY_LABELS = ['人物多视图'];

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
  fullBodyImages?: CharacterImage[];  // 形象照数组（仅保存 assetId，isPortrait=true）
  multiViewImages?: CharacterImage[]; // 人物多视图数组（仅保存 assetId，isPortrait=false）
  // 生成历史（新图替换前快照；条目仅存 assetId+元数据，imageUrl 运行时解析）。
  // 覆盖式重生成（后端同名覆盖旧文件）会在替换前异步复制旧图为独立新资产，回写条目 assetId。
  avatarHistory?: CharacterImage[];   // 头像生成历史（新的在前）
  viewsHistory?: CharacterImage[];    // 人物多视图生成历史（新的在前）
  portraitHistory?: CharacterImage[]; // 形象照生成历史（跨槽位共享，条目带 historySlotIndex）
  model: string;
  /** 头像生成模型（文生图口径）：纯提示词出图，不消费参考图 */
  avatarModel?: string;
  /** 形象照生成模型（图生图编辑口径）：以头像为参考图出图，保证人物一致性 */
  portraitModel?: string;
  /** 全身照/多视图生成模型（图生图编辑口径）：以头像为参考图出图，保证人物一致性 */
  viewsModel?: string;
  isGenerating?: boolean;
  isGeneratingAvatar?: boolean;
  isGeneratingViews?: boolean;
  isNew?: boolean; // 相对于上一集是否为新增角色
  characterAudios?: Array<{ audioType: string; cosUrl?: string }>; // 角色音频引用
}

// 场景类型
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
  /**
   * 哪些槽位是**多视角生成**产出的（槽位下标 = 视角下标：0 正面/1 左侧/2 右侧/3 背面）。
   * 只有这里记录的槽位才显示视角标签 —— 上传/素材库追加的图片落在数组末尾，
   * 与视角语义无关，若也按槽位下标标"左侧视角"就是误导。
   */
  imageViewSlots?: number[];
  /** 视角图（左侧/右侧/背面）生成模型：图生图口径，参照正面图生成（类比 character.portraitModel） */
  viewModel?: string;
  isGenerating?: boolean;
  model: string;
  isNew?: boolean; // 相对于上一集是否为新增场景
  isDerived?: boolean; // 片段衍生场景：入库持久化，但场景管理界面不显示
}

/** 单角色形象照数量上限（batch 生成/跨集合并/槽位填充统一引用，禁止各处硬编码） */
export const MAX_PORTRAITS_PER_CHARACTER = 9;

// 道具类型（剧本分解产出的关键道具，如信物/武器等有视觉意义的物品）
export interface Prop {  id: string;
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

// 故事背景类型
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

// ============ 人物关系网 ============

export type RelationshipType =
  | '恋人'      // 恋人关系
  | '夫妻'      // 夫妻关系
  | '父母子女'  // 父母子女关系
  | '兄弟姐妹'  // 兄弟姐妹关系
  | '朋友'      // 朋友关系
  | '同事'      // 同事关系
  | '上下级'    // 上下级关系
  | '恋人未满'  // 暧昧关系
  | '对手'      // 对手/敌对关系
  | '陌生人';   // 陌生人

export interface CharacterRelationship {
  id: string;
  fromCharacterId: string;  // 关系起点角色ID
  fromCharacterName: string; // 关系起点角色名
  toCharacterId: string;    // 关系终点角色ID
  toCharacterName: string;  // 关系终点角色名
  relationship: RelationshipType; // 关系类型
  description: string;     // 关系描述
  intensity: number;        // 关系强度 1-10
}

export interface RelationshipNetwork {
  id: string;
  name: string;             // 关系网名称
  description: string;      // 关系网描述
  relationships: CharacterRelationship[];
}

// 视频生成方式
type VideoGenerationMode = 'first_last_frame' | 'reference_image';

export interface GeneratedVideo {
  url: string;
  sequence: number;       // 顺序编号
  createdAt: string;      // 生成时间 ISO
  timestamp: number;      // 加入时间 unix ms
  generationMode?: VideoGenerationMode;
  assetId?: string;       // 项目资产库视频资产ID（creator_drama_project_assets.asset_key）
  /** 该历史视频自身的生成参数，优先从新规范 URL 解析；不能用下一次生成设置回填 */
  model?: string;
  resolution?: string;
  version?: number;       // 1=基础文件名；2 起对应 _v2、_v3
}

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
  // （生成时自动截上一视频末帧注入分镜1；片段分解时同场景相邻片段由后端标记自动开启；
  // 第1个片段无此开关；任一片段开启时禁止批量生成，必须串行）
  isDerivative?: boolean;
  // 衍生适用性四项自检（片段分解 LLM 输出 continuity 透传，与后端三级判定同源）：
  // 同场景只是必要条件——同场景但换人物组（串脸）/时间跳跃（硬接旧光线）/上段结尾已收束
  // （无动作可承接）均不可衍生；四项全 true 才适合衍生生成
  continuity?: {
    sameScene: boolean;
    sameCast: boolean;
    timeContinuous: boolean;
    anchorEnding: boolean;
  };
  // 衍生参考方式（isDerivative 开启时生效，缺省 'first_frame'）：
  // - 'video' 参考视频：上一片段视频作为 reference_video（视频1）提交，视频延长接续
  // - 'first_frame' 首帧参考（默认）：不提交上一视频，改将已截取的上一视频尾帧作图1首帧参照（静态软锚点）
  derivativeRefMode?: 'video' | 'first_frame';
  /**
   * 「首帧进 IR」开关（2026-11-23）：IR 提示词优化详情弹窗里的 checkbox，默认关（缺省=基础态）。
   *
   * 打开后该片段的 IR 优化会把**首帧图**并入 IR 的参考图输入（衍生片段 = 上一片段视频尾帧，
   * 作图1 并在提示词注入「首帧严格参考 [图1]」），IR 转写提示词时即可看见首帧并据此写衔接描述；
   * 关闭时维持既有契约——首帧不进 IR，由 ComfyUI 适配器在 IR 返回后机械拼接引导语。
   *
   * 作用域：仅手动「重新 IR 优化」+ 单片段生成视频 + 单片段预热；
   * **批量 IR 预热与批量生成视频不支持**（批量场景首帧是运行时产物，预热时还不存在，带上必失配 → IR 双跑计费）。
   */
  irIncludeFirstFrame?: boolean;
  // 衍生首帧的截帧来源视频 URL：上一视频重出后与新 URL 不一致 → 幂等检查判定失效并重截，
  // 防止拿旧视频尾帧锚定新视频画面（批量「包含已生成」前序重出场景）
  firstFrameSourceVideoUrl?: string;
  /**
   * 前置提示词（可编辑，2026-11-11）：承载「主体描述 + 参考图绑定」，位于分镜正文之前。
   * 内部用 `{{ref:key}}` 占位符记录参考图身份，渲染时才换成 `[图N]`/`[音频N]` ——
   * 资产增删导致的编号漂移由渲染期重编号吸收，用户改文本不会错位。
   * 缺省时由系统按当前资产自动生成（用户未编辑过）。
   */
  subjectPrefix?: string;
  /**
   * 片段主体清单（2026-11-11）：IR 产出时确定，随片段数据下发并落库。
   * 缺省（存量片段）时前端按分镜文本兜底反解，新片段一律以本字段为准。
   */
  subjects?: EpisodeSubjectSpec[];
  /**
   * 角色形象照覆盖（2026-11-13）：用户在「全能参考生成 → 主体清单 → 角色 → 形象照 →
   * 修改」里手动指定的**本片段**形象照。key = 角色 id，value = 形象照身份（名字 + 所属分集）。
   *
   * 优先级高于：① IR 主体清单的 portraitName ② 分镜提示词里的
   * `@<portrait portrait-index>` 标记 ③「本集第一张形象照」默认值
   * （三条都在 buildUniversalReferenceRequest 里落地，解析逻辑见 utils/portraitOverride.ts）。
   *
   * 存「名 + 分集」不存「下标」：增删形象照后下标会漂移，名字才是稳定身份；
   * 单靠名字在「同名多槽」时会选错图（见 PortraitOverrideSpec 的说明）。
   */
  portraitOverrides?: Record<string, PortraitOverrideSpec>;
}

/**
 * 角色形象照覆盖项（2026-11-13）
 *
 * 用户在「全能参考生成 → 主体清单 → 角色 → 形象照 → 修改」里为本片段手动指定的形象照。
 *
 * **为什么带 episodeNumber**：同一角色可能出现**同名多槽** ——
 * 「剧本分解 → 角色 → 复用历史形象照」会把历史照复制一份**同名**条目到本集，
 * 于是「正装照」既指第 1 集那张、也指本集重新生成的那张。
 * 只按名字取第一个匹配会选错图 ⇒ 名字 + 所属分集才是完整身份。
 */
export interface PortraitOverrideSpec {
  /** 形象照名（提交侧的身份标识：IR 清单 portraitName / 提示词 @<portrait> 都按名字引用） */
  name: string;
  /** 所属分集；undefined = 未标记分集的旧数据 */
  episodeNumber?: number;
}

/**
 * 片段主体规格（2026-11-11）
 *
 * **由片段生成（IR）产出时确定**，随片段数据一起下发并落库：
 * 本片段用到哪些角色/场景/道具，角色在本片段用的是哪张形象照。
 *
 * 前端据此生成「前置提示词」（主体描述 + 参考图绑定）——
 * 主体是谁、用哪张图，由 IR 的解析结果说了算，不再从分镜文本里反向解析。
 *
 * 与后端 `backend/src/apps/portal/creator/shared/ai/utils/episode-subject.util.ts`
 * 的 `EpisodeSubjectSpec` 一一对应（改一处必须同步另一处）。
 */
export interface EpisodeSubjectSpec {
  /** 主体类型（同时是主体 key 的前缀：char:{id} / scene:{id} / prop:{id}） */
  kind: 'char' | 'scene' | 'prop';
  /** 角色/场景/道具 id；临时角色（清单外自造）为空串 */
  id: string;
  /** 主体名（逐字取自清单） */
  name: string;
  /** 角色年龄（如「29岁」「年龄未知」）；场景/道具无此字段 */
  age?: string;
  /** 该角色在本片段使用的形象照名（逐字取自清单）；无则空 */
  portraitName?: string;
}

// 分镜参考附件（图片/视频/音频，与 generate 模块 ReferenceAsset 结构一致）
export interface ShotReferenceAsset {
  type: 'image' | 'video' | 'audio';
  assetId: string; // 附件 URL（!<ref> 标签、缩略图展示、按 URL 移除标签均依赖此字段）
  name?: string;
  assetKey?: string; // image_asset 行 UUID（合规检查结果持久化到该行 data；历史数据无此字段）
  /**
   * 是否是**道具伪资产**（2026-11-21）
   *
   * 道具与用户上传的附件在提示词里的身份规则不同：
   * - 道具是**有名有姓的主体** → 标签里写道具名（模型要认出「结婚证」是什么）
   * - 上传附件是**匿名的参考图** → 标签里写编号（图片2），模型按编号引用即可
   *   （把文件名写进提示词会把「张三.jpg」这类内容带进模型上下文,既噪声又有合规风险）
   *
   * 仅前端使用（随分集 JSON 落库,后端无 DTO 校验该字段）。
   */
  isProp?: boolean;
}

// 分镜类型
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

// 运镜方式
export type CameraMovement =
  | 'static'      // 固定
  | 'push_in'      // 推
  | 'pull_out'     // 拉
  | 'pan_left'     // 左摇
  | 'pan_right'    // 右摇
  | 'tilt_up'      // 上摇
  | 'tilt_down'    // 下摇
  | 'track'        // 跟踪
  | 'dolly'        // 移动
  | 'crane_up'     // 升降-升
  | 'crane_down'   // 升降-降
  | 'rotate'       // 旋转
  | 'zoom'         // 变焦
  | 'handheld'    // 手持晃动
  | 'through_legs'   // 双腿叉开
  | 'over_waist'     // 过腰
  | 'over_shoulder'  // 过肩
  | 'reverse_swoop'  // 反向包抄
  | 'god_view'       // 上帝视角
  | 'bay_orbit'      // 迈克尔贝环绕
  | 'rack_focus';    // 虚实焦切换

export const CAMERA_MOVEMENTS: { id: CameraMovement; name: string; description: string }[] = [
  { id: 'static', name: '固定', description: '镜头固定不动' },
  { id: 'push_in', name: '推', description: '镜头向前推进' },
  { id: 'pull_out', name: '拉', description: '镜头向后拉远' },
  { id: 'pan_left', name: '左摇', description: '镜头向左横扫' },
  { id: 'pan_right', name: '右摇', description: '镜头向右横扫' },
  { id: 'tilt_up', name: '上摇', description: '镜头向上倾斜' },
  { id: 'tilt_down', name: '下摇', description: '镜头向下倾斜' },
  { id: 'track', name: '跟踪', description: '跟随主体移动' },
  { id: 'dolly', name: '移动', description: '水平移动拍摄' },
  { id: 'crane_up', name: '升降-升', description: '镜头向上升起' },
  { id: 'crane_down', name: '升降-降', description: '镜头向下降落' },
  { id: 'rotate', name: '旋转', description: '镜头旋转' },
  { id: 'zoom', name: '变焦', description: '镜头焦距变化' },
  { id: 'handheld', name: '手持晃动', description: '模拟手持拍摄' },
  { id: 'through_legs', name: '双腿叉开', description: '镜头从人物双腿间低角度穿过，透视纵深感强' },
  { id: 'over_waist', name: '过腰', description: '镜头自人物腰际高度越过，中低机位横移环视' },
  { id: 'over_shoulder', name: '过肩', description: '越过人物肩头注视前方主体，代入式视角' },
  { id: 'reverse_swoop', name: '反向包抄', description: '镜头绕主体反向弧线包抄，制造动势与悬念' },
  { id: 'god_view', name: '上帝视角', description: '高空垂直俯瞰，统揽全局人物关系' },
  { id: 'bay_orbit', name: '迈克尔贝环绕', description: '围绕主体高速环绕旋转的英雄镜头' },
  { id: 'rack_focus', name: '虚实焦切换', description: '焦点在前景与背景间转移，交替虚实' },
];

// 镜头类型
export type ShotType = 'extreme_close_up' | 'close_up' | 'medium_close_up' | 'medium' | 'medium_long' | 'long' | 'extreme_long' | 'two_shot' | 'over_shoulder' | 'pov' | 'aerial';

export const SHOT_TYPES: { id: ShotType; name: string; description: string }[] = [
  { id: 'extreme_close_up', name: '特写', description: '面部或细节极致特写' },
  { id: 'close_up', name: '近景', description: '头部和肩部' },
  { id: 'medium_close_up', name: '中近景', description: '胸口以上' },
  { id: 'medium', name: '中景', description: '腰部以上' },
  { id: 'medium_long', name: '中远景', description: '膝盖以上' },
  { id: 'long', name: '远景', description: '全身镜头' },
  { id: 'extreme_long', name: '极远景', description: '广阔环境镜头' },
  { id: 'two_shot', name: '双人镜头', description: '两人同框' },
  { id: 'over_shoulder', name: '过肩镜头', description: '越过肩部的视角' },
  { id: 'pov', name: '主观镜头', description: '第一人称视角' },
  { id: 'aerial', name: '航拍镜头', description: '无人机俯视' },
];

// 摄像机角度
export type CameraAngle = 'eye_level' | 'low_angle' | 'high_angle' | 'bird_eye' | 'worm_eye' | 'dutch_angle';

export const CAMERA_ANGLES: { id: CameraAngle; name: string; description: string }[] = [
  { id: 'eye_level', name: '平视', description: '与主体视线齐平' },
  { id: 'low_angle', name: '仰视', description: '从低处向上看' },
  { id: 'high_angle', name: '俯视', description: '从高处向下看' },
  { id: 'bird_eye', name: '鸟瞰', description: '正上方垂直俯视' },
  { id: 'worm_eye', name: '虫视', description: '极低角度仰视' },
  { id: 'dutch_angle', name: '倾斜', description: '镜头倾斜制造紧张感' },
];

// 灯光类型
export type LightingType = 'natural' | 'soft' | 'hard' | 'rembrandt' | 'backlight' | 'rim' | 'practical' | 'cinematic';

export const LIGHTING_TYPES: { id: LightingType; name: string; description: string }[] = [
  { id: 'natural', name: '自然光', description: '模拟自然日光' },
  { id: 'soft', name: '柔光', description: '柔和均匀的光线' },
  { id: 'hard', name: '硬光', description: '强烈对比的硬调光线' },
  { id: 'rembrandt', name: '伦勃朗光', description: '三角形布光' },
  { id: 'backlight', name: '逆光', description: '主体背后的光线' },
  { id: 'rim', name: '轮廓光', description: '边缘勾勒光线' },
  { id: 'practical', name: '实景光', description: '场景内实际光源' },
  { id: 'cinematic', name: '电影光', description: '戏剧性电影布光' },
];

// 氛围类型
export type MoodType = 'bright' | 'dark' | 'warm' | 'cool' | 'moody' | 'ethereal' | 'noir' | 'vibrant';

export const MOOD_TYPES: { id: MoodType; name: string; description: string }[] = [
  { id: 'bright', name: '明亮', description: '整体光线明亮' },
  { id: 'dark', name: '昏暗', description: '低光暗黑氛围' },
  { id: 'warm', name: '暖色调', description: '橙黄色温暖调' },
  { id: 'cool', name: '冷色调', description: '蓝青色冷调' },
  { id: 'moody', name: '忧郁', description: '低沉情绪氛围' },
  { id: 'ethereal', name: '空灵', description: '梦幻飘渺感' },
  { id: 'noir', name: '黑色电影', description: '黑白电影风格' },
  { id: 'vibrant', name: '活泼', description: '色彩鲜艳生动' },
];

export type WorkflowStepStatus = 'pending' | 'active' | 'completed' | 'error';

export interface WorkflowStep {
  id: number;
  title: string;
  description: string;
  status: WorkflowStepStatus;
}

// ============ 模型分类 ============

// 剧本生成模型
export type ScriptModel = 'deepseek-chat';

// 图片生成模型
export type ImageModel = 'doubao-seedream-4-0-250828';

// 视频生成模型
export type VideoModel = 'doubao-seedance-1-5-pro-251215';

// 视频模型时长配置
export interface DurationConfig {
  min: number;
  max: number;
  default: number;
  allowAuto: boolean;
}

// 模型能力支持配置
export interface ModelSupports {
  reference_image?: boolean;
  reference_video?: boolean;
  reference_audio?: boolean;
  /** 文生图能力（纯提示词出图，不消费参考图）——图片模型下拉框按此分流 */
  text_to_image?: boolean;
  /** 图生图编辑能力（可消费参考图）——形象照/多视图下拉框按此分流 */
  image_to_image?: boolean;
  /** 可消费参考图数量上限 */
  reference_image_max_count?: number;
  /** 首尾帧生视频(fl2v)能力位——IR 输入族判定用(前端 irModelClassOf) */
  first_last_frame?: boolean;
  /** H3 Context-IR 提示词优化能力位——前端所有 IR 入口按此判定(与后端 isH3IrModel 同口径) */
  context_ir?: boolean;
  requires_compliance?: boolean; // 是否需要资产合规检查（私域素材库）
  [key: string]: any;
}

// 模型配置
export interface ModelConfig {
  id: string;
  name: string;
  type: 'script' | 'image' | 'video' | 'voice';
  description?: string;
  disabled?: boolean; // 可选：标记为禁用（如占位符模型）
  duration?: DurationConfig; // 仅视频模型有时长配置
  supports?: ModelSupports;
  priceType?: string; // 计费类型
  price?: number; // 单价（分）
  creditPrice?: number; // 积分单价
  creditPrice1080p?: number; // 1080p 视频积分单价
  resolutionPrices?: Record<string, { price?: number; credit_price?: number }>; // 按输出分辨率区分的单价（元/秒、积分/秒），优先于 creditPrice
  provider?: string; // 供应商标识
  rpm?: number; // 每分钟请求数限制（文档/展示用途）
  concurrentLimit?: number; // 同一模型最大并发任务数（视频/音乐模型）
  ipm?: number; // 每分钟图片数限制（图片模型）
  recommended?: boolean; // 推荐模型（默认选中优先级：之前选中的 → 推荐的 → 列表第一个）
  reasoning?: boolean; // 深度思考模型（剧本生成走流式并展示思考过程）
  requestTimeoutMs?: number; // 单次请求最小时长预算（后端 model.json 变体级配置，慢速模型据此放宽前端超时）
  outputTokenBudget?: number; // 单次调用的正文输出预算（后端 = maxOutputTokens - 推理缓冲）：片段生成据此决定每批拍数
}

// 无可用模型占位符
export const NO_TEXT_MODEL: ModelConfig = {
  id: 'no-text-model',
  name: '无可用剧本模型',
  type: 'script',
  description: '当前没有可用的剧本生成模型，请检查后端配置',
  disabled: true,
};

export const NO_IMAGE_MODEL: ModelConfig = {
  id: 'no-image-model',
  name: '无可用图片模型',
  type: 'image',
  description: '当前没有可用的图片生成模型，请检查后端配置',
  disabled: true,
};

export const NO_VIDEO_MODEL: ModelConfig = {
  id: 'no-video-model',
  name: '无可用视频模型',
  type: 'video',
  description: '当前没有可用的视频生成模型，请检查后端配置',
  disabled: true,
};

export const NO_VOICE_MODEL: ModelConfig = {
  id: 'no-voice-model',
  name: '无可用音色模型',
  type: 'voice',
  description: '当前没有可用的音色设计模型，请检查后端配置',
  disabled: true,
};

// 模型列表
export const TEXT_MODELS: ModelConfig[] = [NO_TEXT_MODEL];

export const IMAGE_MODELS: ModelConfig[] = [NO_IMAGE_MODEL];

export const VIDEO_MODELS: ModelConfig[] = [NO_VIDEO_MODEL];

export const VOICE_MODELS: ModelConfig[] = [NO_VOICE_MODEL];

// 获取所有模型
export const ALL_MODELS = [...TEXT_MODELS, ...IMAGE_MODELS, ...VIDEO_MODELS, ...VOICE_MODELS];

// 根据类型获取模型
export const getModelsByType = (type: 'script' | 'image' | 'video' | 'voice'): ModelConfig[] => {
  switch (type) {
    case 'script':
      return TEXT_MODELS;
    case 'image':
      return IMAGE_MODELS;
    case 'video':
      return VIDEO_MODELS;
    case 'voice':
      return VOICE_MODELS;
    default:
      return [];
  }
};

// ============ 智能体类型（电影风格）============

export type AgentType =
  | 'realism'       // 写实主义
  | 'naturalism'     // 自然主义
  | 'romanticism'    // 浪漫主义
  | 'surrealism'     // 超现实主义
  | 'expressionism'  // 表现主义
  | 'noir'           // 黑色电影
  | 'documentary'    // 纪录片风格
  | 'anime';         // 动漫风格

export interface AgentTypeConfig {
  id: AgentType;
  name: string;
  icon: string;
  description: string;
  promptHint: string; // 生成剧本时的提示词补充
}

export const AGENT_TYPES: AgentTypeConfig[] = [
  { id: 'realism', name: '写实主义', icon: '📷', description: '贴近现实生活，真实细腻的叙事风格', promptHint: '写实风格，真实感强，细腻描写日常生活细节' },
  { id: 'naturalism', name: '自然主义', icon: '🌿', description: '强调自然环境和客观呈现', promptHint: '自然主义风格，注重环境描写，客观呈现现实' },
  { id: 'romanticism', name: '浪漫主义', icon: '🌹', description: '情感丰富，理想化的视觉风格', promptHint: '浪漫主义风格，情感充沛，理想化的画面感' },
  { id: 'surrealism', name: '超现实主义', icon: '🌙', description: '梦幻、扭曲现实的视觉表现', promptHint: '超现实风格，梦幻扭曲，潜意识意象' },
  { id: 'expressionism', name: '表现主义', icon: '🎨', description: '夸张变形，表达内心情感', promptHint: '表现主义风格，夸张变形，强烈情感表达' },
  { id: 'noir', name: '黑色电影', icon: '🌑', description: '阴暗、冷峻的氛围，营造悬疑感', promptHint: '黑色电影风格，阴暗冷峻，高对比度光影' },
  { id: 'documentary', name: '纪录片风格', icon: '🎥', description: '真实记录风格，客观叙事', promptHint: '纪录片风格，真实记录，客观冷静的叙事' },
  { id: 'anime', name: '动漫风格', icon: '✨', description: '动漫/卡通风格，明亮鲜艳', promptHint: '动漫风格，明亮色彩，卡通化视觉表现' },
];

// ============ AI 技能配置 ============

export type Skill =
  | 'character'      // 人物描写
  | 'scene'          // 场景渲染
  | 'dialogue'       // 对白创作
  | 'plot'           // 剧情编排
  | 'emotion'        // 情感刻画
  | 'suspense'       // 悬念制造
  | 'rhythm'         // 节奏把控
  | 'worldbuilding'; // 世界观构建

export interface SkillConfig {
  id: Skill;
  name: string;
  icon: string;
  description: string;
}

export const SKILLS: SkillConfig[] = [
  { id: 'character', name: '人物描写', icon: '👤', description: '深入刻画人物性格、外貌和内心世界' },
  { id: 'scene', name: '场景渲染', icon: '🎬', description: '营造氛围、描写环境和布景' },
  { id: 'dialogue', name: '对白创作', icon: '💬', description: '创作自然流畅、性格鲜明的对话' },
  { id: 'plot', name: '剧情编排', icon: '📖', description: '设计合理有趣的情节发展' },
  { id: 'emotion', name: '情感刻画', icon: '❤️', description: '细腻描写人物情感变化' },
  { id: 'suspense', name: '悬念制造', icon: '🎭', description: '制造紧张感和悬念' },
  { id: 'rhythm', name: '节奏把控', icon: '🎵', description: '控制故事节奏和叙事张力' },
  { id: 'worldbuilding', name: '世界观构建', icon: '🌍', description: '创建完整可信的世界观设定' },
];

// 音频资产
export interface AudioAsset {
  id: string;
  title: string;
  audioUrl: string;
  coverUrl?: string;
  duration?: number;
  source: 'library' | 'upload';
}

/**
 * 单条配乐提示词记录（项目级持久化）
 *
 * 用途：让「音乐配乐」弹窗在刷新/切项目后仍能看到之前生成的提示词与已生成的配乐，
 * 不再只活在弹窗的临时 state 里。
 */
export interface MusicPromptItemRecord {
  /** 配乐类型 id（对应后端类型目录） */
  id: string;
  /** 类型中文名 */
  name?: string;
  /** 基调提示词：该类型在本剧中的基调定位（配器/调性/速度/音色/空间），可编辑 */
  basis?: string;
  /** 音乐提示词：在基调之上的具体化，可编辑 */
  prompt: string;
  /** 已生成的音频地址 */
  audioUrl?: string;
  /** 音频标题 */
  title?: string;
  /** 音频封面 */
  coverUrl?: string;
  /** 音频时长（秒） */
  duration?: number;
  /** 最后更新时间（unix ms） */
  updatedAt?: number;
}

/** 项目级音乐提示词数据（随项目落库/导出/导入） */
export interface MusicPromptProjectState {
  /** 本剧音乐基调（时代/国别/题材对齐后的总纲，可编辑后重新生成） */
  styleAxis?: string;
  /** 本剧音乐参数建议（调性/速度/语言）——与提示词同源，避免模型收到两套调性导致刺耳 */
  music?: {
    bpm?: number;
    keyscale?: string;
    language?: string;
  };
  /** 逐类提示词与已生成的音频 */
  items: MusicPromptItemRecord[];
  /**
   * 用户改写过的「用户提示词」（弹窗顶部文本框内容）
   *
   * 项目级持久化：刷新/切项目后恢复用户改写；
   * 生成音乐提示词时作为 customPrompt 提交（不传则用后端模板渲染的默认内容）。
   */
  customPrompt?: string;
  /**
   * 归属项目 id
   *
   * 用于防串台：新建项目时若误沿用了上一个项目的本地残留，
   * 弹窗恢复前校验项目 id，不匹配就不恢复。
   */
  projectId?: string;
}
