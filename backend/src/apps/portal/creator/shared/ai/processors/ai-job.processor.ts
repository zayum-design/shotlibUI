import { Processor, Process } from '@nestjs/bull';
import { Logger } from '@nestjs/common';
import type { Job } from 'bull';
import { ProcessorsInMemberEnv } from '@/shared/member-env/processors-in-member-env.decorator';
import { AIModelService } from '../application/ai-model.service';
import { CharactersService } from '@/modules/drama/application/services/characters.service';
import { EpisodesService } from '@/modules/drama/application/services/episodes.service';
import { StylePresetService } from '@/shared/application/services/style-preset.service';
import type { VideoResumeHooks } from '@/modules/drama/application/services/episodes.service';
import { ImageProcessingService } from '@/shared/processing/image/image-processing.service';
import type { ImageProcessingRequest } from '@/shared/processing/dto/image-processing.dto';
import { VideoProcessingService } from '@/shared/processing/video/video-processing.service';
import { TextProcessingService } from '@/shared/processing/text/text-processing.service';
import { MusicProcessingService } from '@/shared/processing/music/music-processing.service';
import { CreatorLlmTaskService } from '@/shared/task-history/creator-llm-task.service';
import { ModelConfigService } from '@/shared/providers/model-config.service';
import {
  MusicGenerationTask,
  MusicGenerationStatus,
} from '@/shared/processing/dto/music-processing.dto';
import { CostPolicy } from '@/shared/billing/cost-policy';
import { VariantConcurrencyGuard } from '../application/variant-concurrency.guard';
import { PollingMode } from '../domain/types/task-status.enum';
import type { AiAssetNamingTemplate } from '@/shared/upload/ai-asset-naming.type';

interface GenerateScriptJobData {
  modelId: string;
  topic: string;
  agentType?: string;
  subStyleHint?: string;
  skills?: string[];
  isEnding?: boolean;
  genre?: string;
  genreGuide?: string;
  genreHooks?: string;
  creationMode?: string;
  /** 视觉风格契约（step1 电影风格/子风格/画风解析文本）：队列链路必须透传 */
  styleGuide?: string;
}

/** 创意模块：短视频创意生成任务（创意模块独立 taskType，不占用 drama-script 计费） */
interface GenerateCreativeIdeaJobData {
  modelId: string;
  topic: string;
  videoType?: string;
  subTypeHint?: string;
  durationGuide?: string;
  platformGuide?: string;
}

interface ParseScriptJobData {
  modelId: string;
  script: string;
  /** 前面分集角色清单（name+age），跨集年龄桶拆分判定依据 */
  previousCharacters?: Array<{ name: string; age?: string }>;
  /** 电影风格/子风格/画风 id（step1 选择），队列链路必须透传：
   *  丢字段会导致异步解析丢失视觉风格契约 styleGuide（processor 内解析） */
  agentType?: string;
  subStyle?: string;
  artStyle?: string;
  /** 创作模式（项目级）：队列链路必须透传，丢字段 → 异步解析丢失剧集结构叠加层 */
  creationMode?: string;
  /** 剧本类型 id（项目级）：队列链路必须透传，丢字段 → 异步解析丢失题材指引块 */
  genre?: string;
}

interface ReviewScriptJobData {
  modelId: string;
  mode: 'review' | 'modify' | 'audience-review';
  script: string;
  summary?: string;
  requirement?: string;
  /** mode=audience-review 时的目标受众群体（构建观众 agent 的画像依据） */
  audiences?: string[];
  /**
   * 创作模式（项目级）：审阅/修改链按本模式口径判（密度红线、节奏标准）。
   * 队列链路必须透传：丢字段 ⇒ 模式叠加层回落 drama ⇒ story/mood 项目被套付费短剧标准。
   * 2026-11-16 补齐（此前 controller 入队与 processor 都没带，是真实缺陷）。
   */
  creationMode?: string;
  /** 角色清单（剧本审阅第 15 项「角色清单覆盖检测」的输入）；队列链路必须透传 */
  characters?: Array<{
    name: string;
    age?: string | number;
    gender?: string;
    description?: string;
  }>;
}

interface ReviewAssetsJobData {
  modelId: string;
  mode: 'review' | 'modify';
  script: string;
  characters: any[];
  scenes: any[];
  requirement?: string;
}

interface ReviewEpisodesJobData {
  modelId: string;
  mode: 'review' | 'modify';
  script: string;
  episodes: any[];
  characters?: any[];
  requirement?: string;
  /** 创作模式（可选）：注入模式叠加层，供审阅核对秒数分配与节奏 */
  creationMode?: string;
}

interface GenerateAvatarJobData {
  characterId: string;
  avatarPrompt: string;
  referenceAvatarUrl?: string;
  model?: string;
  globalPrompt?: string;
  /** 画风提示词（纯风格词）：异步队列载荷必须显式透传，否则出队重建 body 时丢失 */
  styleHint?: string;
  /**
   * 画风素材子分类系统提示词（头像/形象照多视图/场景/道具 各自独立的一段）：
   * 异步队列载荷必须显式透传，否则出队重建 body 时丢失 ⇒ 异步出图缺该素材的着重点约束。
   */
  styleSystemPrompt?: string;
  /** 交付分辨率档位（1k/2k/4k）：异步队列载荷必须显式透传，否则出队重建 body 时丢失 */
  resolution?: string;
  width?: number;
  height?: number;
  memberId?: number;
  projectType?: string;
  projectId?: string;
}

interface GenerateViewsJobData {
  characterId: string;
  model?: string;
  referenceAvatarUrl?: string;
  globalPrompt?: string;
  /** 画风提示词（纯风格词）：异步队列载荷必须显式透传，否则出队重建 body 时丢失 */
  styleHint?: string;
  /**
   * 画风素材子分类系统提示词（头像/形象照多视图/场景/道具 各自独立的一段）：
   * 异步队列载荷必须显式透传，否则出队重建 body 时丢失 ⇒ 异步出图缺该素材的着重点约束。
   */
  styleSystemPrompt?: string;
  imagePrompt?: string;
  aspectRatio?: string;
  /** 交付分辨率档位（业务语义 2k/4k）：异步队列载荷必须显式透传，否则出队重建 body 时丢失 */
  resolution?: string;
  /** 角色设定图版式（avatar_expressions）：异步队列载荷必须显式透传，否则异步出图回落经典版式 */
  sheetLayout?: string;
  memberId?: number;
  projectType?: string;
  projectId?: string;
}

interface GeneratePortraitJobData {
  characterId: string;
  avatarUrl: string;
  portraitPrompt: string;
  model?: string;
  count?: number;
  aspectRatio?: string;
  globalPrompt?: string;
  /** 画风提示词（纯风格词）：异步队列载荷必须显式透传，否则出队重建 body 时丢失 */
  styleHint?: string;
  /**
   * 画风素材子分类系统提示词（头像/形象照多视图/场景/道具 各自独立的一段）：
   * 异步队列载荷必须显式透传，否则出队重建 body 时丢失 ⇒ 异步出图缺该素材的着重点约束。
   */
  styleSystemPrompt?: string;
  /** 交付分辨率档位（1k/2k/4k）：异步队列载荷必须显式透传，否则出队重建 body 时丢失 */
  resolution?: string;
  /** 角色设定图版式（avatar_expressions）：异步队列载荷必须显式透传，否则异步出图回落经典版式 */
  sheetLayout?: string;
  memberId?: number;
  projectType?: string;
  projectId?: string;
}

interface RegenerateViewJobData {
  characterId: string;
  index: string;
  model?: string;
  globalPrompt?: string;
  /** 画风锚（step1 画风）：渲染方式判定 + 提示词置尾都依赖它（2026-11-21 复审 M2） */
  styleHint?: string;
  /**
   * 画风素材子分类系统提示词（形象照多视图段）：
   * 异步队列载荷必须显式透传，否则出队重建 body 时丢失。
   */
  styleSystemPrompt?: string;
  /** 用户描述（槽位 prompt）：重生成链此前完全没传 ⇒ 出图只剩模板+globalPrompt */
  imagePrompt?: string;
  aspectRatio?: string;
  /** 交付分辨率档位（业务语义 2k/4k） */
  resolution?: string;
  /** 参考头像（设定图版式重新生成的左栏头像复现来源）：必须显式透传 */
  referenceAvatarUrl?: string;
  /** 角色设定图版式（avatar_expressions）：必须显式透传，否则异步出图回落经典版式 */
  sheetLayout?: string;
  memberId?: number;
  projectType?: string;
  projectId?: string;
}

/** 单片段按简介重新生成分镜的队列任务数据（字段与 RegenerateEpisodeShotsRequest 平铺对齐） */
interface RegenerateEpisodeShotsJobData {
  title?: string;
  description: string;
  episodeIndex: number;
  characters?: any[];
  scenes?: any[];
  props?: any[];
  model?: string;
  episodeNumber?: number;
  episodeOutline?: string;
  maxEpisodeDuration?: number;
  creationMode?: string;
  /** 剧本类型 id（项目级）：决定片段分解的题材指引块。
   *  队列链路必须透传：丢字段会导致异步重生成丢失题材指引（与整集生成口径不一致） */
  genre?: string;
  agentType?: string;
  subStyle?: string;
  artStyle?: string;
  /** 项目画幅（画幅镜头合同）：必须随任务入队透传，漏传=异步生成丢失画幅规则 */
  aspectRatio?: string;
  anchorPrevious?: string;
  anchorNext?: string;
  memberId?: number;
  projectType?: string;
  projectId?: string;
}

interface ExpandViewJobData {
  characterId: string;
  model?: string;
  referenceImageUrl: string;
  globalPrompt?: string;
  expandPrompt?: string;
  aspectRatio?: string;
  baseUrl?: string;
  memberId?: number;
  projectType?: string;
  projectId?: string;
}

interface GenerateImageJobData {
  /** 完整图片处理请求(含 memberId/assetType/episodeNumber/createAssets),processor 全量透传 */
  request: ImageProcessingRequest;
  credits?: { provider: string; variantId: string; taskType: string };
}

interface GenerateEpisodeJobData {
  script: string;
  characters?: any[];
  scenes?: any[];
  /** 道具列表（分镜提示词通过【道具:名】标记引用） */
  props?: any[];
  model?: string;
  memberId?: number;
  projectType?: string;
  projectId?: string;
  /** 当前分集号（>1 时注入上集结尾状态） */
  episodeNumber?: number;
  /** 本集事件分桶文本（来自剧本分解的分集纲要） */
  episodeOutline?: string;
  /** 片段时长上限（秒）:15 或 30,默认 15 */
  maxEpisodeDuration?: number;
  /** 创作模式（项目级）:drama(默认)/story/mood，决定片段分解的模式叠加层。
   *  队列链路必须透传：丢字段会导致异步生成静默回退 drama 叠加层（同步链路无此问题） */
  creationMode?: string;
  /** 剧本类型 id（项目级）：决定片段分解的题材指引块。
   *  队列链路必须透传：丢字段会导致异步生成丢失题材指引（不同题材分镜无差异） */
  genre?: string;
  /** 电影风格/子风格/画风 id（step1 选择），队列链路必须透传：
   *  丢字段会导致异步生成丢失视觉风格契约 styleGuide（episodes.service 内解析） */
  agentType?: string;
  subStyle?: string;
  artStyle?: string;
  /** 项目画幅（画幅镜头合同），队列链路必须透传：
   *  丢字段会导致异步生成拿不到画幅规则（2026-11-06 实测：请求带了 21:9，
   *  异步链路丢失 → 提示词里没有画幅合同 → 分镜全是近景+固定镜头） */
  aspectRatio?: string;
  /** 分批生成（2026-11-15）：本批是第几批（0 起）。
   *  队列链路必须透传：丢字段 ⇒ 异步分批每批都去接「上集结尾」⇒ 批次边界画面断裂 */
  batchIndex?: number;
  /** 上一批最后一个片段的收尾画面（lastFramePrompt）：batchIndex > 0 时注入 */
  prevBatchEnding?: string;
}

interface GenerateVideoJobData {
  episodeId: string;
  videoPrompt: string;
  model?: string;
  duration?: number;
  resolution?: string;
  memberId?: number;
  projectType?: string;
  projectId?: string;
  episodeNumber?: number;
  episodeIndex?: number;
}

interface GenerateVideoWithFramesJobData {
  episodeId: string;
  videoPrompt: string;
  firstFrameUrl: string;
  lastFrameUrl?: string;
  model?: string;
  generateAudio?: boolean;
  ratio?: string;
  duration?: number;
  resolution?: string;
  memberId?: number;
  projectType?: string;
  projectId?: string;
  episodeNumber?: number;
  episodeIndex?: number;
}

interface GenerateVideoWithReferencesJobData {
  episodeId: string;
  videoPrompt: string;
  referenceImageUrls: string[];
  referenceVideos?: string[];
  referenceAudios?: string[];
  referenceAudioMap?: Record<string, string>;
  firstFrameUrl?: string;
  lastFrameUrl?: string;
  /** 衍生尾帧后置拼接(H3 Context-IR 新契约):缺省=旧格式 */
  derivativeFirstFrames?: Array<{ shotIndex: number; imageUrl: string }>;
  model?: string;
  ratio?: string;
  duration?: number;
  resolution?: string;
  memberId?: number;
  projectType?: string;
  projectId?: string;
  episodeNumber?: number;
  episodeIndex?: number;
}

interface GenerateFirstFrameJobData {
  episodeId: string;
  prompt: string;
  model?: string;
  globalPrompt?: string;
  referenceImageUrls?: string[];
  referenceImageUrl?: string;
  aspectRatio?: string;
  memberId?: number;
  projectType?: string;
  projectId?: string;
  episodeNumber?: number;
}

interface GenerateLastFrameJobData {
  episodeId: string;
  prompt: string;
  model?: string;
  globalPrompt?: string;
  referenceImageUrls?: string[];
  referenceImageUrl?: string;
  aspectRatio?: string;
  memberId?: number;
  projectType?: string;
  projectId?: string;
  episodeNumber?: number;
}

interface GenerateSceneShotsJobData {
  modelId: string;
  type: string;
  input: string;
  parameters?: Record<string, any>;
  systemPrompt?: string;
  promptType?: string;
  /** 通用文本处理（text-processing 端点）入队时携带，供失败退款 */
  memberId?: number;
  credits?: {
    provider: string;
    variantId: string;
    taskType: string;
  };
}

interface GenerateMusicJobData {
  memberId?: number;
  projectId?: string;
  prompt: string;
  style?: string;
  mood?: string;
  model?: string;
  instrumental?: boolean;
  duration?: number;
  /// 随机种子：同一提示词换 seed = 换一版音乐。
  /// ⚠️ 必须一路透传到厂商适配器 —— 漏掉时 worker 用随机种子,
  /// 「换 seed 重试换一版」在队列路径(Redis 开启)下完全失效(2026-11-23 复审发现)
  seed?: number;
  lyrics?: string;
  customMode?: boolean;
  title?: string;
  negativeTags?: string;
  vocalGender?: string;
  styleWeight?: number;
  weirdnessConstraint?: number;
  audioWeight?: number;
  personaId?: string;
  personaModel?: string;
  /// 音乐参数（调性/速度/语言）：来自提示词生成阶段的建议值，与 tags 同源
  bpm?: number;
  keyscale?: string;
  language?: string;
  /// 目标音乐模型 id（提示词体检按模型族分派）
  targetModel?: string;
  /// Suno 真实任务 ID（submit 后由 processor 写入，供前端轮询进度时使用）
  sunoTaskId?: string;
  /// 远端任务 ID（ComfyUI prompt_id / Suno taskId）——processor 提交后写入，
  /// 供前端 /api/creator/queue/job/:id 轮询时读取并显示在历史任务条目上
  remoteTaskId?: string;
  /// 远端任务 ID 的来源：comfyui = ComfyUI prompt_id；suno = Suno taskId
  remoteTaskKind?: string;
}

interface GenerateLyricsJobData {
  model: string;
  prompt: string;
  style?: string;
  mood?: string;
  /** music lyrics 端点入队时携带，供失败退款 */
  memberId?: number;
  credits?: {
    provider: string;
    variantId: string;
    taskType: string;
  };
}

/**
 * 视频延迟自轮询唤醒上限：与旧 SERVER_SIDE 轮询预算(VIDEO_POLLING_CONFIG:
 * 720 次×10s=2 小时)对齐——真实 GPU 服务器/参考图多的任务常超 10 分钟,
 * 2026-10-30 stable 实测 9:16/10s/7 参考图任务 11 分钟才完成。
 * 入队 attempts 须 ≥ 本值 + 提交重试预算(见 episodes.controller)。
 */
export const VIDEO_JOB_MAX_POLL_WAKES = 720;

/**
 * 视频提交拍硬超时预算(2026-11-03 双任务修复):
 * 旧值 300s,实测 IR 优化(20~95s)+串行取料/传参考图(OSS 抖动时单张可达 60s)
 * +POST /prompt 在 ComfyUI 队列积压(实测 queueNumber=83)时轻松超限——
 * 超时会触发 Bull 重试重新提交,而底层提交链路无法被取消、迟到成功变孤儿任务
 * (ComfyUI 双任务、白耗 GPU,结果无人认领)。放宽到 600s 并配宽限窗(见下)。
 */
export const VIDEO_SUBMIT_HARD_TIMEOUT_MS = 600_000;

/**
 * 提交硬超时后的宽限窗:超时≠失败——底层提交 promise 无法取消,
 * 在宽限窗内继续等迟到的提交结果,拿到 taskId 即落盘转轮询拍(不重复提交);
 * 宽限耗尽仍无 taskId 才判提交失败、计入 _submitAttempts 上限。
 */
export const VIDEO_SUBMIT_GRACE_MS = 120_000;

// 会员配置上下文(SaaS 模式,2026-11-26):全部 @Process handler 按 job.data.memberId
// 重建会员覆盖表上下文,handler 内经 getMemberEnvValue() 读到该会员自备的
// Key/OSS/ComfyUI/IR 配置(严格自备);非 SaaS / 无 memberId 的 job 直通零开销。
// 必须加在类上(类定义时包装方法并复制 bull 元数据,运行时包装来不及)。
@ProcessorsInMemberEnv()
@Processor('creator-ai-generation')
export class AiJobProcessor {
  private readonly logger = new Logger(AiJobProcessor.name);

  constructor(
    private readonly aiModelService: AIModelService,
    private readonly stylePreset: StylePresetService,
    private readonly charactersService: CharactersService,
    private readonly episodesService: EpisodesService,
    private readonly imageProcessingService: ImageProcessingService,
    private readonly videoProcessingService: VideoProcessingService,
    private readonly textProcessingService: TextProcessingService,
    private readonly musicProcessingService: MusicProcessingService,
    private readonly costPolicy: CostPolicy,
    private readonly concurrencyGuard: VariantConcurrencyGuard,
    private readonly creatorLlmTaskService: CreatorLlmTaskService,
    private readonly modelConfigService: ModelConfigService,
  ) {}

  /**
   * 把音乐任务的终态回写到任务历史行
   *
   * 为什么必须回写（2026-11-21）：产物此前只存在 Bull job 的返回值里，
   * Bull job 被清理（removeOnComplete / Redis 抖动）后前端轮询 /queue/job/:id
   * 拿到 404 → 音乐弹窗永远停在 loading、刷新后任务判"中断"。
   * 任务行是可靠数据源：worker 完成即回写，前端 404 兜底 / 刷新恢复都能取到产物。
   *
   * 关联键：前端提交后已把队列 jobId 回写进 request_data（attachJobId）。
   * 回写失败不抛（不影响主流程），前端侧的 PUT 更新是幂等兜底。
   */
  private async syncMusicTaskRow(
    jobId: string,
    payload: {
      responseData?: Record<string, unknown>;
      resourceUrls?: string[];
      durationMs?: number;
      errorMessage?: string;
      remoteTaskId?: string;
    },
  ): Promise<void> {
    try {
      const ok = await this.creatorLlmTaskService.completeByJobId(jobId, payload);
      if (ok) {
        this.logger.log(`[Job ${jobId}] 音乐任务行已回写终态(${payload.errorMessage ? 'failed' : 'completed'})`);
      }
    } catch (e: any) {
      this.logger.warn(
        `[Job ${jobId}] 音乐任务行回写失败(忽略): ${e?.message || e}`,
      );
    }
  }

  /**
   * 任务失败时尝试返还积分
   */
  private async refundOnJobFailure(job: Job<any>): Promise<void> {
    if (job.data?.memberId && job.data?.credits) {
      try {
        await this.costPolicy.refund(
          job.data.memberId,
          job.id as string,
          `${job.data.credits.taskType || 'AI任务'} 异步任务失败，返还积分`,
        );
      } catch (refundError: any) {
        this.logger.warn(
          `[Job ${job.id}] 积分返还失败: ${refundError.message}`,
        );
      }
    }
  }

  @Process('generate-script')
  async handleGenerateScript(job: Job<GenerateScriptJobData>) {
    const {
      modelId,
      topic,
      agentType,
      subStyleHint,
      skills,
      isEnding,
      genre,
      genreGuide,
      genreHooks,
      creationMode,
      styleGuide,
    } = job.data;
    this.logger.log(
      `[Job ${job.id}] Starting script generation, model: ${modelId}, isEnding: ${isEnding ? 'yes' : 'no'}, topic: ${topic.substring(0, 50)}...`,
    );
    const startTime = Date.now();
    try {
      const { script, summary } = await this.aiModelService.generateScript(
        modelId,
        {
          topic,
          agentType,
          subStyleHint,
          skills,
          isEnding,
          genre,
          genreGuide,
          genreHooks,
          creationMode,
          styleGuide,
        },
      );
      const duration = Date.now() - startTime;
      this.logger.log(
        `[Job ${job.id}] Script generation completed in ${duration}ms, script length: ${script.length}, summary length: ${summary.length}`,
      );
      return { success: true, data: { script, summary }, duration };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] Script generation failed: ${error.message}`,
      );
      throw error;
    }
  }

  @Process('generate-creative-idea')
  async handleGenerateCreativeIdea(job: Job<GenerateCreativeIdeaJobData>) {
    const { modelId, topic, videoType, subTypeHint, durationGuide, platformGuide } =
      job.data;
    this.logger.log(
      `[Job ${job.id}] Starting creative-idea generation, model: ${modelId}, type: ${videoType || 'koubo'}, topic: ${topic.substring(0, 50)}...`,
    );
    const startTime = Date.now();
    try {
      const { script, summary } =
        await this.aiModelService.generateCreativeIdea(modelId, {
          topic,
          videoType,
          subTypeHint,
          durationGuide,
          platformGuide,
        });
      const duration = Date.now() - startTime;
      this.logger.log(
        `[Job ${job.id}] creative-idea generation completed in ${duration}ms, script length: ${script.length}, summary length: ${summary.length}`,
      );
      return { success: true, data: { script, summary }, duration };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] creative-idea generation failed: ${error.message}`,
      );
      throw error;
    }
  }

  @Process('parse-script')
  async handleParseScript(job: Job<ParseScriptJobData>) {
    const { modelId, script, previousCharacters, agentType, subStyle, artStyle, creationMode, genre } = job.data;
    this.logger.log(`[Job ${job.id}] Starting parse-script`);
    const startTime = Date.now();
    try {
      const result = await this.aiModelService.parseScript(modelId, {
        script,
        previousCharacters,
        // 视觉风格契约（队列透传三字段 → styleGuide），漏传=异步解析产出无风格角色提示词
        styleGuide:
          this.stylePreset.resolveStyleGuide(agentType, subStyle, artStyle) ||
          undefined,
        // 画风素材要求（5 份 md 正向）：注入解析提示词，大模型把画风写入返回的提示词字段
        styleAssets: this.stylePreset.resolveStyleAssetTexts(artStyle),
        // 创作模式 + 剧本类型（队列透传），漏传=异步解析丢失剧集结构叠加层与题材指引块
        creationMode,
        genre,
      });
      // 画风确定性兜底：缺画风要求（无原文且无渲染态锚词）的字段追加 md 原文 + 附带 styleNegatives
      const withStyle = this.stylePreset.applyStyleAssetFallback(
        result as Record<string, any>,
        artStyle,
      );
      const duration = Date.now() - startTime;
      this.logger.log(
        `[Job ${job.id}] parse-script completed in ${duration}ms`,
      );
      return { success: true, data: withStyle, duration };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] parse-script failed: ${error.message}`,
      );
      throw error;
    }
  }

  @Process('review-script')
  async handleReviewScript(job: Job<ReviewScriptJobData>) {
    const { modelId, mode, script, summary, requirement, audiences, creationMode, characters } =
      job.data;
    this.logger.log(`[Job ${job.id}] Starting review-script, mode: ${mode}`);
    const startTime = Date.now();
    try {
      if (mode === 'modify') {
        const modified = await this.aiModelService.modifyScript(modelId, {
          script,
          summary,
          requirement: requirement || '',
          // 修改链按本模式口径改：漏传 ⇒ story/mood 剧本被套付费短剧规则改写
          creationMode,
        });
        const duration = Date.now() - startTime;
        this.logger.log(
          `[Job ${job.id}] review-script(modify) completed in ${duration}ms`,
        );
        // 剧本与故事梗概同步修改：summary 一并返回
        return {
          success: true,
          data: { mode, script: modified.script, summary: modified.summary },
          duration,
        };
      }
      // audience-review：观众审阅（构建观众 agent 审阅，不提取角色清单建议）
      const isAudienceReview = mode === 'audience-review';
      const { report, characterSuggestions } =
        await this.aiModelService.reviewScript(modelId, {
          mode: isAudienceReview ? 'audience-review' : 'review',
          script,
          summary,
          audiences,
          // 模式叠加层 + 角色清单（第 15 项覆盖检测）：漏传 ⇒ 审阅标准回落 drama / 覆盖检测失效
          creationMode,
          characters: isAudienceReview ? undefined : characters,
        });
      const duration = Date.now() - startTime;
      this.logger.log(
        `[Job ${job.id}] review-script(${mode}) completed in ${duration}ms`,
      );
      return {
        success: true,
        data: {
          mode,
          report,
          characterSuggestions: isAudienceReview ? undefined : characterSuggestions,
        },
        duration,
      };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] review-script failed: ${error.message}`,
      );
      await this.refundOnJobFailure(job);
      throw error;
    }
  }

  @Process('review-assets')
  async handleReviewAssets(job: Job<ReviewAssetsJobData>) {
    const { modelId, mode, script, characters, scenes, requirement } = job.data;
    this.logger.log(`[Job ${job.id}] Starting review-assets, mode: ${mode}`);
    const startTime = Date.now();
    try {
      if (mode === 'modify') {
        const changes = await this.aiModelService.modifyAssetPrompts(modelId, {
          script,
          characters: characters || [],
          scenes: scenes || [],
          requirement: requirement || '',
        });
        const duration = Date.now() - startTime;
        this.logger.log(
          `[Job ${job.id}] review-assets(modify) completed in ${duration}ms`,
        );
        return { success: true, data: { mode, changes }, duration };
      }
      const report = await this.aiModelService.reviewAssetPrompts(modelId, {
        script,
        characters: characters || [],
        scenes: scenes || [],
      });
      const duration = Date.now() - startTime;
      this.logger.log(
        `[Job ${job.id}] review-assets(review) completed in ${duration}ms`,
      );
      return { success: true, data: { mode, report }, duration };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] review-assets failed: ${error.message}`,
      );
      await this.refundOnJobFailure(job);
      throw error;
    }
  }

  @Process('review-episodes')
  async handleReviewEpisodes(job: Job<ReviewEpisodesJobData>) {
    const { modelId, mode, script, episodes, characters, requirement, creationMode } =
      job.data;
    this.logger.log(`[Job ${job.id}] Starting review-episodes, mode: ${mode}`);
    const startTime = Date.now();
    try {
      if (mode === 'modify') {
        const changes = await this.aiModelService.modifyEpisodePrompts(
          modelId,
          {
            script,
            episodes: episodes || [],
            characters,
            requirement: requirement || '',
            creationMode,
          },
        );
        const duration = Date.now() - startTime;
        this.logger.log(
          `[Job ${job.id}] review-episodes(modify) completed in ${duration}ms`,
        );
        return { success: true, data: { mode, changes }, duration };
      }
      const report = await this.aiModelService.reviewEpisodePrompts(modelId, {
        script,
        episodes: episodes || [],
        characters,
        creationMode,
      });
      const duration = Date.now() - startTime;
      this.logger.log(
        `[Job ${job.id}] review-episodes(review) completed in ${duration}ms`,
      );
      return { success: true, data: { mode, report }, duration };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] review-episodes failed: ${error.message}`,
      );
      await this.refundOnJobFailure(job);
      throw error;
    }
  }

  @Process('generate-avatar')
  async handleGenerateAvatar(job: Job<GenerateAvatarJobData>) {
    const {
      characterId,
      avatarPrompt,
      referenceAvatarUrl,
      model,
      globalPrompt,
      styleHint,
      styleSystemPrompt,
      resolution,
      width,
      height,
      memberId,
      projectId,
    } = job.data;
    this.logger.log(
      `[Job ${job.id}] Starting generate-avatar for ${characterId}`,
    );
    const startTime = Date.now();
    try {
      const result = await this.charactersService.generateAvatar(
        characterId,
        {
          avatarPrompt,
          referenceAvatarUrl,
          model,
          globalPrompt,
          styleHint,
          styleSystemPrompt,
          resolution,
          width,
          height,
        },
        memberId,
        projectId,
      );
      const duration = Date.now() - startTime;
      this.logger.log(
        `[Job ${job.id}] generate-avatar completed in ${duration}ms`,
      );
      return { success: true, data: result.data, duration };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] generate-avatar failed: ${error.message}`,
      );
      throw error;
    }
  }

  @Process('generate-views')
  async handleGenerateViews(job: Job<GenerateViewsJobData>) {
    const {
      characterId,
      model,
      referenceAvatarUrl,
      globalPrompt,
      styleHint,
      styleSystemPrompt,
      imagePrompt,
      aspectRatio,
      resolution,
      sheetLayout,
      memberId,
      projectId,
    } = job.data;
    this.logger.log(
      `[Job ${job.id}] Starting generate-views for ${characterId}`,
    );
    const startTime = Date.now();
    try {
      const result = await this.charactersService.generateViews(
        characterId,
        {
          model,
          referenceAvatarUrl,
          globalPrompt,
          styleHint,
          styleSystemPrompt,
          imagePrompt,
          aspectRatio,
          resolution,
          sheetLayout,
        },
        memberId,
        projectId,
      );
      const duration = Date.now() - startTime;
      this.logger.log(
        `[Job ${job.id}] generate-views completed in ${duration}ms`,
      );
      return { success: true, data: result.data, duration };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] generate-views failed: ${error.message}`,
      );
      throw error;
    }
  }

  @Process('generate-portrait')
  async handleGeneratePortrait(job: Job<GeneratePortraitJobData>) {
    const {
      characterId,
      avatarUrl,
      portraitPrompt,
      model,
      count,
      aspectRatio,
      globalPrompt,
      styleHint,
      styleSystemPrompt,
      resolution,
      sheetLayout,
      memberId,
      projectId,
    } = job.data;
    this.logger.log(
      `[Job ${job.id}] Starting generate-portrait for ${characterId}`,
    );
    const startTime = Date.now();
    try {
      const result = await this.charactersService.generatePortrait(
        characterId,
        {
          avatarUrl,
          portraitPrompt,
          model,
          count,
          aspectRatio,
          globalPrompt,
          styleHint,
          styleSystemPrompt,
          resolution,
          sheetLayout,
        },
        memberId,
        projectId,
      );
      const duration = Date.now() - startTime;
      this.logger.log(
        `[Job ${job.id}] generate-portrait completed in ${duration}ms`,
      );
      return { success: true, data: result.data, duration };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] generate-portrait failed: ${error.message}`,
      );
      throw error;
    }
  }

  @Process('regenerate-episode-shots')
  async handleRegenerateEpisodeShots(job: Job<RegenerateEpisodeShotsJobData>) {
    const {
      title,
      description,
      episodeIndex,
      characters,
      scenes,
      props,
      model,
      episodeOutline,
      maxEpisodeDuration,
      creationMode,
      genre,
      agentType,
      subStyle,
      artStyle,
      aspectRatio,
      anchorPrevious,
      anchorNext,
      memberId,
    } = job.data;
    this.logger.log(
      `[Job ${job.id}] Starting regenerate-episode-shots: 「${title || ''}」 index=${episodeIndex}`,
    );
    const startTime = Date.now();
    try {
      const result = await this.episodesService.regenerateEpisodeShots(
        {
          title,
          description,
          episodeIndex,
          characters,
          scenes,
          props,
          model,
          episodeOutline,
          maxEpisodeDuration,
          creationMode,
          // 剧本类型透传（题材指引块），漏传=异步重生成丢失题材指引
          genre,
          agentType,
          subStyle,
          artStyle,
          // 画幅透传（画幅镜头合同），漏传=异步重生成丢失画幅规则
          aspectRatio,
          anchorPrevious,
          anchorNext,
        } as any,
        memberId,
      );
      const duration = Date.now() - startTime;
      this.logger.log(
        `[Job ${job.id}] regenerate-episode-shots completed in ${duration}ms`,
      );
      // pollJobStatus 取 result.data：episode/truncated/repairStrategy 透传前端应用
      return { success: true, data: result.data, duration };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] regenerate-episode-shots failed: ${error.message}`,
      );
      throw error;
    }
  }

  @Process('regenerate-view')
  async handleRegenerateView(job: Job<RegenerateViewJobData>) {
    const {
      characterId,
      index,
      model,
      globalPrompt,
      styleHint,
      styleSystemPrompt,
      imagePrompt,
      aspectRatio,
      resolution,
      referenceAvatarUrl,
      sheetLayout,
      memberId,
      projectId,
    } = job.data;
    this.logger.log(
      `[Job ${job.id}] Starting regenerate-view for ${characterId} index ${index}`,
    );
    const startTime = Date.now();
    try {
      const result = await this.charactersService.regenerateView(
        characterId,
        index,
        {
          model,
          globalPrompt,
          // ⚠️ 出队重建 body 时必须带上 styleHint/imagePrompt（2026-11-21 复审 M2）：
          //   漏掉 ⇒ 异步路径判定回落写实模板 + 用户描述丢失。
          styleHint,
          styleSystemPrompt,
          imagePrompt,
          aspectRatio,
          resolution,
          referenceAvatarUrl,
          sheetLayout,
        },
        memberId,
        projectId,
      );
      const duration = Date.now() - startTime;
      this.logger.log(
        `[Job ${job.id}] regenerate-view completed in ${duration}ms`,
      );
      return { success: true, data: result.data, duration };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] regenerate-view failed: ${error.message}`,
      );
      throw error;
    }
  }

  @Process('expand-view')
  async handleExpandView(job: Job<ExpandViewJobData>) {
    const {
      characterId,
      model,
      referenceImageUrl,
      globalPrompt,
      expandPrompt,
      aspectRatio,
      baseUrl,
      memberId,
      projectId,
    } = job.data;
    this.logger.log(`[Job ${job.id}] Starting expand-view for ${characterId}`);
    const startTime = Date.now();
    try {
      const mockReq = this.createMockRequest(baseUrl);
      const result = await this.charactersService.expandView(
        characterId,
        {
          model,
          referenceImageUrl,
          globalPrompt,
          expandPrompt,
          aspectRatio,
        },
        mockReq,
      );
      const duration = Date.now() - startTime;
      this.logger.log(`[Job ${job.id}] expand-view completed in ${duration}ms`);
      return { success: true, data: result.data, duration };
    } catch (error: any) {
      this.logger.error(`[Job ${job.id}] expand-view failed: ${error.message}`);
      throw error;
    }
  }

  private createMockRequest(baseUrl?: string): any {
    const protocol = 'https';
    const host = baseUrl || 'localhost';
    return {
      protocol,
      headers: {
        'x-forwarded-proto': protocol,
        'x-forwarded-host': host,
      },
      get: (header: string) => {
        if (header === 'host') return host;
        return undefined;
      },
    };
  }

  @Process('generate-image')
  async handleGenerateImage(job: Job<GenerateImageJobData>) {
    // request 全量透传(含 assetType/episodeNumber/createAssets/projectId/memberId):
    // 场景/道具资产行落库依赖这些字段(image-processing.service 判据),
    // 旧结构逐字段解构会丢 assetType 导致异步模式不建资产
    const request = job.data.request;
    this.logger.log(
      `[Job ${job.id}] Starting generate-image model=${request.modelId} assetType=${request.assetType ?? '无'}`,
    );
    const startTime = Date.now();
    try {
      const result = await this.imageProcessingService.generate(request);
      const duration = Date.now() - startTime;
      this.logger.log(
        `[Job ${job.id}] generate-image completed in ${duration}ms`,
      );
      return { success: true, data: result, duration };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] generate-image failed: ${error.message}`,
      );
      throw error;
    }
  }

  @Process('generate-episode')
  async handleGenerateEpisode(job: Job<GenerateEpisodeJobData>) {
    const {
      script,
      characters,
      scenes,
      props,
      model,
      memberId,
      projectId,
      episodeNumber,
      episodeOutline,
      maxEpisodeDuration,
      creationMode,
      genre,
      agentType,
      subStyle,
      artStyle,
      aspectRatio,
      batchIndex,
      prevBatchEnding,
    } = job.data;
    this.logger.log(`[Job ${job.id}] Starting generate-episode`);
    const startTime = Date.now();
    try {
      const result = await this.episodesService.generateEpisode(
        {
          script,
          characters,
          scenes,
          props,
          model,
          projectId,
          episodeNumber,
          episodeOutline,
          maxEpisodeDuration,
          creationMode,
          // 剧本类型透传（题材指引块），漏传=异步生成丢失题材指引
          genre,
          // 风格三字段透传（episodes.service 内解析 styleGuide），漏传=异步生成丢失视觉风格契约
          agentType,
          subStyle,
          artStyle,
          // 画幅透传（画幅镜头合同），漏传=异步生成丢失画幅规则
          aspectRatio,
          // 分批锚点透传，漏传=异步分批每批都接「上集结尾」⇒ 批次边界画面断裂
          batchIndex,
          prevBatchEnding,
        },
        memberId,
      );
      const duration = Date.now() - startTime;
      this.logger.log(
        `[Job ${job.id}] generate-episode completed in ${duration}ms`,
      );

      // 【升级数据保护】后端兜底:片段生成完成即直接落库该集 episode_data,
      // 不依赖前端保存(前端保存失败+页面刷新曾连续丢失三集片段 ep4/5/6)。
      // 失败仅告警不阻塞任务返回(前端正常保存路径仍在)。
      try {
        const episodes = (result.data as any)?.episodes;
        if (Array.isArray(episodes) && episodes.length > 0 && projectId && episodeNumber) {
          const persisted = await this.episodesService.persistGeneratedEpisodesFallback(
            projectId,
            episodeNumber!,
            memberId,
            episodes,
          );
          this.logger.log(
            `[Job ${job.id}] 片段后端兜底落库: ${persisted ? '成功' : '跳过/失败'}(${episodes.length} 片段)`,
          );
        }
      } catch (persistErr: any) {
        this.logger.warn(
          `[Job ${job.id}] 片段后端兜底落库异常: ${persistErr?.message}`,
        );
      }

      return { success: true, data: result.data, duration };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] generate-episode failed: ${error.message}`,
      );
      throw error;
    }
  }

  @Process({ name: 'generate-video', concurrency: 50 })
  async handleGenerateVideo(job: Job<GenerateVideoJobData>) {
    const { episodeId, videoPrompt, model, duration, resolution, memberId, projectId, episodeNumber, episodeIndex } =
      job.data;
    const release = await this.concurrencyGuard.acquire(
      model || 'default-video',
      'video',
      { jobId: job.id as string, memberId: job.data.memberId },
    );
    // 取消检查点：job 在守卫排队期间被用户取消时，立即释放并中止（不提交模型、不计费）
    if (this.concurrencyGuard.consumeCancellation(job.id as string)) {
      release();
      // discard() 标记 job 不再重试：全局 defaultJobOptions.attempts=3 会把
      // 「任务已被用户取消」判定为失败并重试——已取消的任务会复活、重新提交模型、
      // 重新占用并发许可（实测根因：取消成功 30s 后任务又跑起来，队列被僵尸任务堵死）
      await job.discard();
      throw new Error('任务已被用户取消');
    }
    this.logger.log(`[Job ${job.id}] Starting generate-video for ${episodeId}`);
    const startTime = Date.now();
    // 重启恢复钩子提到 try 外:catch 需据 resumeTaskId 判定「恢复失败」并 discard 终止重试
    const videoResumeHooks = await this.buildVideoResumeHooks(job);
    try {
      const result = await this.episodesService.generateVideo(
        episodeId,
        {
          videoPrompt,
          model,
          duration,
          resolution,
          episodeNumber,
          episodeIndex,
        },
        memberId,
        projectId,
        videoResumeHooks,
      );

      // SERVER_SIDE 轮询已完成，记录 tokens
      if (result.data?.videoUrl) {
        await this.recordTokenUsage(
          job.id as string,
          model,
          result.data.tokens,
        );
      }

      const durationMs = Date.now() - startTime;
      this.logger.log(
        `[Job ${job.id}] generate-video completed in ${durationMs}ms`,
      );
      return { success: true, data: result.data, duration: durationMs };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] generate-video failed: ${error.message}`,
      );
      await this.refundOnJobFailure(job);
      // IR 优化失败(service 层已自动重试满次):Bull 全局 attempts=3 若再重试会把
      // IR 失败放大成 3(Bull)×3(service) 次云端调用——discard 终止,「重新优化」
      // 交给前端任务条目的重试按钮(2026-10-20 批量排障:IR失败队列卡死治理)
      // fixes-20261022-1: 「IR 已中止」同列——中止是永久性错误(队列已清空/片段已取消),
      // Bull 重试只会空转一轮(守卫取消标记兜底之前),直接 discard。
      if (/Context-IR|IR 已中止/i.test(error?.message || '')) {
        // fixes-20261020-12: Bull discard() 是同步方法返回 undefined,不能 .catch——
        // 否则会抛 TypeError 遮蔽原始错误(实测把「系统繁忙」吞成 unread 'catch')
        try {
          await job.discard();
        } catch {
          /* discard 失败不遮蔽原始错误 */
        }
        this.logger.warn(
          `[Job ${job.id}] IR 优化已重试满次仍失败, discard 终止 Bull 重试(重试交给前端重试按钮)`,
        );
      }
      // 恢复路径失败(resumeTaskId 指向的远端任务已不存在,如 ComfyUI history 被清/
      // mock 重启):Bull 重试只会反复恢复同一死 taskId,白占并发槽——discard 终止
      if (videoResumeHooks?.resumeTaskId) {
        try {
          await job.discard();
        } catch {
          /* discard 失败不遮蔽原始错误 */
        }
        this.logger.warn(
          `[Job ${job.id}] 恢复失败(resumeTaskId=${videoResumeHooks.resumeTaskId.slice(0, 8)}…远端任务不存在),已 discard 终止重试`,
        );
      }
      throw error;
    } finally {
      release();
    }
  }

  @Process('generate-first-frame')
  async handleGenerateFirstFrame(job: Job<GenerateFirstFrameJobData>) {
    const {
      episodeId,
      prompt,
      model,
      globalPrompt,
      referenceImageUrls,
      referenceImageUrl,
      aspectRatio,
      memberId,
      projectId,
      episodeNumber,
    } = job.data;
    this.logger.log(
      `[Job ${job.id}] Starting generate-first-frame for ${episodeId}`,
    );
    const startTime = Date.now();
    try {
      const result = await this.episodesService.generateFirstFrame(
        episodeId,
        {
          prompt,
          model,
          globalPrompt,
          referenceImageUrls,
          referenceImageUrl,
          aspectRatio,
          episodeNumber,
        },
        memberId,
        projectId,
      );
      const duration = Date.now() - startTime;
      if (!result.success) {
        throw new Error(result.message || '首帧图片生成失败');
      }
      this.logger.log(
        `[Job ${job.id}] generate-first-frame completed in ${duration}ms`,
      );
      return { success: true, data: result.data, duration };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] generate-first-frame failed: ${error.message}`,
      );
      throw error;
    }
  }

  @Process('generate-last-frame')
  async handleGenerateLastFrame(job: Job<GenerateLastFrameJobData>) {
    const {
      episodeId,
      prompt,
      model,
      globalPrompt,
      referenceImageUrls,
      referenceImageUrl,
      aspectRatio,
      memberId,
      projectId,
      episodeNumber,
    } = job.data;
    this.logger.log(
      `[Job ${job.id}] Starting generate-last-frame for ${episodeId}`,
    );
    const startTime = Date.now();
    try {
      const result = await this.episodesService.generateLastFrame(
        episodeId,
        {
          prompt,
          model,
          globalPrompt,
          referenceImageUrls,
          referenceImageUrl,
          aspectRatio,
          episodeNumber,
        },
        memberId,
        projectId,
      );
      const duration = Date.now() - startTime;
      if (!result.success) {
        throw new Error(result.message || '尾帧图片生成失败');
      }
      this.logger.log(
        `[Job ${job.id}] generate-last-frame completed in ${duration}ms`,
      );
      return { success: true, data: result.data, duration };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] generate-last-frame failed: ${error.message}`,
      );
      throw error;
    }
  }

  @Process({ name: 'generate-video-with-frames', concurrency: 50 })
  async handleGenerateVideoWithFrames(
    job: Job<GenerateVideoWithFramesJobData>,
  ) {
    const {
      episodeId,
      videoPrompt,
      firstFrameUrl,
      lastFrameUrl,
      model,
      generateAudio,
      ratio,
      duration,
      resolution,
      memberId,
      projectId,
      episodeNumber,
      episodeIndex,
    } = job.data;
    this.logger.log(
      `[Job ${job.id}] Starting generate-video-with-frames for ${episodeId}`,
    );
    try {
      const outcome = await this.runRemoteVideoJob(
        job,
        model || 'default-video',
        memberId,
        ({ onTaskId }) =>
          this.episodesService.generateVideoWithFrames(
            episodeId,
            {
              videoPrompt,
              firstFrameUrl,
              lastFrameUrl,
              model,
              generateAudio,
              ratio,
              duration,
              resolution,
              episodeNumber,
              episodeIndex,
            } as any,
            memberId,
            projectId,
            // CLIENT_SIDE：提交后立即返回 taskId，不在 handler 里阻塞轮询——
            // 轮询由哨兵错误驱动 Bull 转 delayed 自唤醒，不占 worker 槽位
            PollingMode.CLIENT_SIDE,
            { onTaskId },
          ),
        episodeNumber === undefined && episodeIndex === undefined
          ? undefined
          : this.episodesService.buildVideoAssetNaming({
              model,
              resolution,
              episodeNumber,
              episodeIndex,
            }),
      );
      this.logger.log(
        `[Job ${job.id}] generate-video-with-frames completed in ${outcome.duration}ms`,
      );
      return outcome;
    } catch (error: any) {
      if (this.isVideoPendingError(error)) {
        // 哨兵：远端任务在途，Bull 已转 delayed 等待下一拍，不是失败
        throw error;
      }
      this.logger.error(
        `[Job ${job.id}] generate-video-with-frames failed: ${error.message}`,
      );
      // __userCancelled(守卫排队期间被用户取消)沿用旧行为:不退款
      if (!error?.__userCancelled) {
        await this.refundOnJobFailure(job);
      }
      // IR 优化失败(service 层已自动重试满次):Bull 不再重试,
      // 避免 3×3 放大;重试交给前端任务条目的重试按钮
      // fixes-20261022-1: 「IR 已中止」同列——永久性错误,Bull 重试只会空转,直接 discard。
      if (/Context-IR|IR 已中止/i.test(error?.message || '')) {
        // discard 前必须释放并发租约:Bull 不再重跑 handler,租约不释放会
        // 永久占用名额、同 variant 全队列假死(2026-10-31 实测)
        this.concurrencyGuard.releaseByJobId(String(job.id));
        // fixes-20261020-12: Bull discard() 同步返回 undefined,不能 .catch
        try {
          await job.discard();
        } catch {
          /* discard 失败不遮蔽原始错误 */
        }
        this.logger.warn(
          `[Job ${job.id}] IR 优化已重试满次仍失败, discard 终止 Bull 重试(重试交给前端重试按钮)`,
        );
      }
      throw error;
    }
  }

  @Process({ name: 'generate-video-with-references', concurrency: 50 })
  async handleGenerateVideoWithReferences(
    job: Job<GenerateVideoWithReferencesJobData>,
  ) {
    const {
      episodeId,
      videoPrompt,
      referenceImageUrls,
      referenceVideos,
      referenceAudios,
      referenceAudioMap,
      firstFrameUrl,
      lastFrameUrl,
      derivativeFirstFrames,
      model,
      ratio,
      duration,
      resolution,
      memberId,
      projectId,
      episodeNumber,
      episodeIndex,
    } = job.data;
    console.log(
      `[AiJobProcessor] generate-video-with-references START jobId=${job.id} episodeId=${episodeId} model=${model} ratio=${ratio} duration=${duration} refImages=${referenceImageUrls?.length ?? 0} refAudios=${referenceAudios?.length ?? 0}`,
    );
    console.log(
      `[AiJobProcessor] jobId=${job.id} videoPrompt(first 200):`,
      (videoPrompt || '').substring(0, 200),
    );
    if (referenceImageUrls && referenceImageUrls.length > 0) {
      console.log(
        `[AiJobProcessor] jobId=${job.id} referenceImageUrls:`,
        referenceImageUrls,
      );
    }
    try {
      const outcome = await this.runRemoteVideoJob(
        job,
        model || 'default-video',
        memberId,
        ({ onTaskId }) =>
          this.episodesService.generateVideoWithReferences(
            episodeId,
            {
              videoPrompt,
              referenceImageUrls,
              referenceVideos,
              referenceAudios,
              referenceAudioMap,
              firstFrameUrl,
              lastFrameUrl,
              derivativeFirstFrames,
              model,
              ratio,
              duration,
              resolution,
              episodeNumber,
              episodeIndex,
            },
            memberId,
            projectId,
            // CLIENT_SIDE：提交后立即返回 taskId，不在 handler 里阻塞轮询——
            // 轮询由哨兵错误驱动 Bull 转 delayed 自唤醒，不占 worker 槽位
            PollingMode.CLIENT_SIDE,
            { onTaskId },
          ),
        episodeNumber === undefined && episodeIndex === undefined
          ? undefined
          : this.episodesService.buildVideoAssetNaming(
              {
                model,
                resolution,
                episodeNumber,
                episodeIndex,
              },
              true,
            ),
      );
      this.logger.log(
        `[Job ${job.id}] generate-video-with-references completed in ${outcome.duration}ms`,
      );
      return outcome;
    } catch (error: any) {
      if (this.isVideoPendingError(error)) {
        // 哨兵：远端任务在途，Bull 已转 delayed 等待下一拍，不是失败
        throw error;
      }
      console.error(
        `[AiJobProcessor] generate-video-with-references FAILED jobId=${job.id} episodeId=${episodeId} model=${model}`,
      );
      console.error(`[AiJobProcessor] error message:`, error?.message);
      console.error(`[AiJobProcessor] error stack:`, error?.stack);
      console.error(
        `[AiJobProcessor] error response (if any):`,
        error?.response?.data || error?.response || '(no response)',
      );
      this.logger.error(
        `[Job ${job.id}] generate-video-with-references failed: ${error.message}`,
      );
      // __userCancelled(守卫排队期间被用户取消)沿用旧行为:不退款
      if (!error?.__userCancelled) {
        await this.refundOnJobFailure(job);
      }
      // IR 优化失败(service 层已自动重试满次):同 generate-video,Bull 不再重试,
      // 避免 3×3 放大;重试交给前端任务条目的重试按钮。
      // 新 direct 校验终态只读通用 details.unrecoverable,公共层不识别厂商错误码。
      // fixes-20261022-1: 「IR 已中止」同列——永久性错误,Bull 重试只会空转,直接 discard。
      if (
        error?.details?.unrecoverable === true ||
        /Context-IR|IR 已中止/i.test(error?.message || '')
      ) {
        // discard 前必须释放并发租约:同 with-frames,防名额永久泄漏
        this.concurrencyGuard.releaseByJobId(String(job.id));
        // fixes-20261020-12: 同 generate-video,Bull discard() 同步返回 undefined,不能 .catch
        try {
          await job.discard();
        } catch {
          /* discard 失败不遮蔽原始错误 */
        }
        this.logger.warn(
          `[Job ${job.id}] IR 优化已重试满次仍失败, discard 终止 Bull 重试(重试交给前端重试按钮)`,
        );
      }
      throw error;
    }
  }

  /**
   * 服务端重启防重（视频任务共用）：
   * Bull 会把中断的 active job 在原实例崩溃/重启后重新投递（attemptsMade+1）。
   * 若上一轮已成功提交模型，taskId 已持久化在 job.progress（Redis，跨重启存活）——
   * 返回 { resumeTaskId } 让下游跳过提交、直接续轮询同一远端任务；
   * 否则返回 onTaskId 回调，下游提交成功后立即把 taskId 写回 job.progress。
   * 杜绝「正在生成第 1 集，重启服务端后又提交一次」的重复计费/双任务问题。
   */
  private async buildVideoResumeHooks(job: Job<unknown>): Promise<VideoResumeHooks> {
    let resumeTaskId: string | undefined;
    try {
      const prev = await job.progress();
      if (prev && typeof prev === 'object') {
        resumeTaskId = (prev as { taskId?: string }).taskId;
      }
    } catch {
      resumeTaskId = undefined;
    }
    if (resumeTaskId) {
      this.logger.log(
        `[Job ${job.id}] 重启恢复: 凭既有 taskId=${resumeTaskId} 续轮询，不重复提交模型`,
      );
      return { resumeTaskId };
    }
    return {
      onTaskId: (taskId: string) => {
        // 持久化到 Redis（job hash），服务端重启后 job 被重新投递时凭此续跑。
        // 注意 bull v4 的写 API 是重载的 progress(value)，bullmq 的 updateProgress 不存在
        void job.progress({ taskId }).catch(() => {});
      },
    };
  }

  /**
   * 远端视频任务统一执行器（frames/references 两个 handler 共用）：
   * - 提交拍：acquireKeyed 占并发守卫（跨唤醒幂等），CLIENT_SIDE 提交拿到 taskId
   *   后立即同步落盘 job.progress 并抛哨兵错误——Bull 按 per-job fixed backoff 转
   *   delayed 自动重试，worker 槽位随即释放；
   * - 轮询拍：凭落盘的 taskId 单拍查询远端，完成/失败/超时才终结。
   * 全程只有提交拍（含 adapter 内 IR 优化）占 Bull worker 槽位，
   * 轮询窗口（最长 120 拍×5s=10 分钟）任务处于 delayed 态，不持 Redis 锁。
   *
   * 重启恢复：delayed 任务跨重启天然存活；重启后唤醒拍读到 taskId 只续查、绝不重复提交
   * （取代旧 buildVideoResumeHooks 钩子，语义更强且无需 service 层 resumeTaskId 特判）。
   */
  private async runRemoteVideoJob(
    job: Job<any>,
    model: string,
    memberId: number | undefined,
    submitFn: (hooks: { onTaskId: (taskId: string) => void }) => Promise<{
      success: boolean;
      message?: string;
      data?: any;
    }>,
    assetNaming?: AiAssetNamingTemplate,
  ): Promise<{ success: true; data: any; duration: number }> {
    const jobId = String(job.id);
    const startTime = Date.now();

    // 1) 轮询拍：taskId 已落盘（job.progress），单拍查询，绝不重复提交
    let persistedTaskId: string | undefined;
    try {
      // bull v4 的 progress() 无参为同步取值（非 Promise），不可 .catch
      const prev = job.progress() as { taskId?: string } | null;
      if (prev && typeof prev === 'object') persistedTaskId = prev.taskId;
    } catch {
      persistedTaskId = undefined;
    }

    if (persistedTaskId) {
      const wakes = (job.data?._pollWakes ?? 0) as number;
      this.logger.log(
        `[Job ${jobId}] 视频延迟自轮询 第${wakes + 1}/${VIDEO_JOB_MAX_POLL_WAKES} 拍 taskId=${persistedTaskId.slice(0, 8)}…`,
      );
      let status;
      try {
        // 硬超时兜底:fetchWithTimeout 只覆盖到响应头,响应体流中途停滞
        // (ComfyUI/中间盒静默断流)会让 resp.json() 永久挂起——实测 handler 卡死
        // 50+ 分钟、并发租约泄漏、同 variant 全队列排队假死(2026-10-31 build)。
        // 超时不终结,按瞬态失败下一拍重试。
        status = await this.withTimeout(
          this.videoProcessingService.queryTaskStatus(
            persistedTaskId,
            model,
            memberId,
            job.data?.projectType,
            job.data?.projectId,
            assetNaming,
          ),
          40_000,
          `queryTaskStatus 40s 硬超时 taskId=${persistedTaskId.slice(0, 8)}…`,
        );
      } catch (queryError: any) {
        // 查询瞬态失败（网络抖动/厂商 5xx）：不终结，下一拍重试
        this.logger.warn(
          `[Job ${jobId}] 轮询拍查询失败(下拍重试): ${queryError?.message}`,
        );
        throw this.createVideoPendingError();
      }
      if (status.videoUrl) {
        await this.recordTokenUsage(jobId, model, status.tokens);
        this.concurrencyGuard.releaseByJobId(jobId);
        const totalMs = Date.now() - startTime;
        this.logger.log(
          `[Job ${jobId}] 远端视频完成(第${wakes + 1}拍),本轮单拍查询,总耗时 ${totalMs}ms`,
        );
        return {
          success: true,
          data: { videoUrl: status.videoUrl, taskId: persistedTaskId },
          duration: totalMs,
        };
      }
      if (status.status === 'failed' || status.error) {
        this.concurrencyGuard.releaseByJobId(jobId);
        // 终态失败必须 discard:Bull 全局/入队 attempts 预算(730)会把同一终态错误
        // 重放 730 次——实测「任务已在 ComfyUI 侧被取消或删除」每 10s 重试一轮,
        // 前端永远看到「排队中」(fixes-20261030-1)
        try {
          await job.discard();
        } catch {
          /* discard 失败不遮蔽原始错误 */
        }
        const errorMessage =
          typeof status.error === 'string'
            ? status.error
            : status.error?.message;
        throw new Error(errorMessage || '视频生成失败');
      }
      if (wakes + 1 >= VIDEO_JOB_MAX_POLL_WAKES) {
        this.concurrencyGuard.releaseByJobId(jobId);
        try {
          await job.discard();
        } catch {
          /* discard 失败不遮蔽原始错误 */
        }
        throw new Error('视频生成轮询超时');
      }
      // 未完成：计拍后抛哨兵，Bull 转 delayed 等下一拍
      await job.update({ ...job.data, _pollWakes: wakes + 1 });
      throw this.createVideoPendingError();
    }

    // 2) 提交拍
    await this.concurrencyGuard.acquireKeyed(jobId, model, 'video', memberId);
    // 取消检查点：job 在守卫排队期间被用户取消时，立即释放并中止（不提交模型、不计费）
    if (this.concurrencyGuard.consumeCancellation(jobId)) {
      this.concurrencyGuard.releaseByJobId(jobId);
      // discard() 标记 job 不再重试——已取消的任务若重试会复活、重新提交模型、
      // 重新占用并发许可（实测根因：取消成功 30s 后任务又跑起来，队列被僵尸任务堵死）
      await job.discard();
      // __userCancelled 标记：沿用旧行为——检查点在 try 之外时不退款；
      // 现在检查点移入 runRemoteVideoJob 内部，靠该标记让 handler catch 跳过退款
      const cancelledErr: any = new Error('任务已被用户取消');
      cancelledErr.__userCancelled = true;
      throw cancelledErr;
    }
    const submitAttempts = (job.data?._submitAttempts ?? 0) as number;
    let capturedTaskId: string | undefined;
    try {
      // 硬超时兜底:提交链路含 IR 优化(20~95s)+OSS 取料/传图(串行,单张预算 60s+120s)
      // +POST /prompt,响应体流中途停滞会让 submit 永久挂起——实测 handler 卡死
      // 50+ 分钟、并发租约泄漏、同 variant 全队列排队假死(2026-10-31 build)。
      // 超时(600s)后不死判失败:进宽限窗等迟到的提交结果(2026-11-03 ComfyUI 双任务修复),
      // 拿到 taskId 落盘转轮询拍,绝不在底层提交未取消的情况下重复提交模型。
      const result = await this.raceSubmitWithGrace(
        jobId,
        VIDEO_SUBMIT_HARD_TIMEOUT_MS,
        VIDEO_SUBMIT_GRACE_MS,
        () =>
          submitFn({
            onTaskId: (taskId: string) => {
              capturedTaskId = taskId;
            },
          }),
        async (lateTaskId: string) => {
          // 迟到的提交成功:与正常提交成功完全同构的落盘,转延迟自轮询拍续查
          try {
            await job.progress({ taskId: lateTaskId });
          } catch {
            /* 落盘失败由后续 onTaskId 回调/重试兜底 */
          }
          try {
            await job.update({
              ...job.data,
              _submitAttempts: submitAttempts + 1,
              _pollWakes: 0,
            });
          } catch {
            /* 计数失败不遮蔽哨兵 */
          }
          this.logger.log(
            `[Job ${jobId}] 提交迟回但已受理 taskId=${lateTaskId.slice(0, 8)}…,转延迟自轮询(不重复提交)`,
          );
        },
        () => capturedTaskId,
      );
      if (!result.success) {
        throw new Error(result.message || '视频生成服务调用失败');
      }
      if (!capturedTaskId && result.data?.taskId) {
        capturedTaskId = result.data.taskId;
      }
      if (capturedTaskId && !result.data?.videoUrl) {
        // taskId 同步落盘：不等 onTaskId 异步回调（重启窗口内回调可能未写入），
        // 消「提交成功但 taskId 未持久化→重试重复提交」竞态
        try {
          await job.progress({ taskId: capturedTaskId });
        } catch {
          /* 落盘失败由 onTaskId 回调兜底 */
        }
        await job.update({
          ...job.data,
          _submitAttempts: submitAttempts + 1,
          _pollWakes: 0,
        });
        this.logger.log(
          `[Job ${jobId}] 已提交远端 taskId=${capturedTaskId.slice(0, 8)}…,转延迟自轮询(释放 worker 槽位)`,
        );
        throw this.createVideoPendingError();
      }
      // 个别厂商 SERVER_SIDE 即完成（videoUrl 已带）：直接终结
      if (result.data?.videoUrl) {
        await this.recordTokenUsage(jobId, model, result.data.tokens);
      }
      this.concurrencyGuard.releaseByJobId(jobId);
      return {
        success: true,
        data: result.data,
        duration: Date.now() - startTime,
      };
    } catch (error: any) {
      if (this.isVideoPendingError(error)) {
        throw error;
      }
      // 提交响应体停滞但远端可能已受理(onTaskId 先于响应拿到 taskId):落盘转
      // 轮询拍,下轮凭 taskId 续查——绝不重复提交模型(防重复计费/双任务)
      if (capturedTaskId) {
        try {
          await job.progress({ taskId: capturedTaskId });
        } catch {
          /* 落盘失败由 onTaskId 回调兜底 */
        }
        this.logger.warn(
          `[Job ${jobId}] 提交响应异常但已拿到 taskId=${capturedTaskId.slice(0, 8)}…,转轮询拍续查(不重复提交)`,
        );
        throw this.createVideoPendingError();
      }
      // 提交期失败：Bull 会按 attempts 重试，但每次都重复提交模型有实际代价
      // （重复计费/远端僵尸任务）——提交最多 3 次，超出即 discard 终止
      const nextAttempts = submitAttempts + 1;
      try {
        await job.update({ ...job.data, _submitAttempts: nextAttempts });
      } catch {
        /* 计数失败不遮蔽原始错误 */
      }
      if (nextAttempts >= 3) {
        // discard 前必须释放并发租约:Bull 不再重跑 handler,finally 兜底不到,
        // 否则名额永久泄漏、同 variant 全队列假死(2026-10-31 实测)
        this.concurrencyGuard.releaseByJobId(jobId);
        try {
          await job.discard();
        } catch {
          /* discard 失败不遮蔽原始错误 */
        }
        this.logger.warn(
          `[Job ${jobId}] 视频提交失败已达 3 次, discard 终止 Bull 重试(防重复提交放大)`,
        );
      }
      throw error;
    }
  }

  /** 哨兵错误标记：远端视频在途， Bull 转 delayed 等下一拍——不是失败 */
  private static readonly VIDEO_POLLING_PENDING =
    '__VIDEO_POLLING_PENDING__';

  private createVideoPendingError(): Error {
    const err: any = new Error(AiJobProcessor.VIDEO_POLLING_PENDING);
    err.__videoPending = true;
    return err;
  }

  private isVideoPendingError(err: any): boolean {
    return (
      !!err?.__videoPending ||
      err?.message === AiJobProcessor.VIDEO_POLLING_PENDING
    );
  }

  /** Promise 硬超时封装:超时以 Error 拒绝(调用方按瞬态失败处理) */
  private withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(label));
        // race 已拒绝,迟到(超时后)的原始拒绝需被消费,防 unhandledRejection
        promise.catch(() => {});
      }, ms);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  /**
   * 提交拍 race(2026-11-03 ComfyUI 双任务修复):
   * 硬超时后不死判失败重试——底层提交链路(IR/取料/传图/POST)无法被取消,
   * 旧实现超时即抛错、Bull 重试重新提交,迟到成功的旧提交变孤儿远端任务
   * (实测同场景 ComfyUI 出现 2 个同参任务,一个无人认领白耗 GPU)。
   * 新语义:硬超时后进入宽限窗继续等迟到的提交结果——
   * - 宽限内拿到 taskId:onLateCapture 落盘(job.progress),抛哨兵转轮询拍续查;
   * - 宽限耗尽仍无 taskId:远端大概率未受理,抛超时错误按提交失败计次重试。
   * 全程对 start() 的迟到 settle 消费,防 unhandledRejection。
   */
  private async raceSubmitWithGrace<T>(
    jobId: string,
    hardTimeoutMs: number,
    graceMs: number,
    start: () => Promise<T>,
    onLateCapture: (taskId: string) => Promise<void>,
    getCapturedTaskId: () => string | undefined,
  ): Promise<T> {
    let settled = false;
    let ok: T | undefined;
    let err: any;
    const done = start()
      .then((value) => {
        settled = true;
        ok = value;
      })
      .catch((e) => {
        settled = true;
        err = e;
      });
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms));

    await Promise.race([done, sleep(hardTimeoutMs)]);
    if (!settled) {
      this.logger.warn(
        `[Job ${jobId}] 提交 ${hardTimeoutMs / 1000}s 未回(底层链路无法取消),进入 ${graceMs / 1000}s 宽限窗等迟到结果,宽限内不重复提交`,
      );
      await Promise.race([done, sleep(graceMs)]);
    }
    if (settled) {
      if (err) throw err;
      return ok as T;
    }
    const lateTaskId = getCapturedTaskId();
    if (lateTaskId) {
      await onLateCapture(lateTaskId);
      throw this.createVideoPendingError();
    }
    throw new Error(
      `视频提交硬超时(>${(hardTimeoutMs + graceMs) / 1000}s 无响应,远端未确认受理)`,
    );
  }

  /**
   * 记录任务实际消耗的 tokens
   * 通过 CreditProcessorFactory 获取厂商处理器，由厂商决定是否记录
   */
  private async recordTokenUsage(
    jobId: string,
    modelId: string | undefined,
    tokens: any,
  ): Promise<void> {
    if (!modelId || !tokens) {
      return;
    }

    try {
      await this.costPolicy.recordTokenUsage(jobId, modelId, tokens);
    } catch (error: any) {
      this.logger.warn(`[Job ${jobId}] 记录 tokens 失败: ${error.message}`);
    }
  }

  @Process('generate-scene-shots')
  async handleGenerateSceneShots(job: Job<GenerateSceneShotsJobData>) {
    const { modelId, type, input, parameters, systemPrompt, promptType } =
      job.data;
    this.logger.log(`[Job ${job.id}] Starting generate-scene-shots`);
    const startTime = Date.now();
    try {
      const result = await this.textProcessingService.process({
        modelId,
        type: type as any,
        input,
        parameters,
        systemPrompt,
        promptType,
      });
      const duration = Date.now() - startTime;
      this.logger.log(
        `[Job ${job.id}] generate-scene-shots completed in ${duration}ms`,
      );
      return { success: true, data: result, duration };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] generate-scene-shots failed: ${error.message}`,
      );
      // text-processing 入队时已预扣积分（jobId 幂等），失败自动退还
      await this.refundOnJobFailure(job);
      throw error;
    }
  }

  @Process({ name: 'generate-music', concurrency: 50 })
  async handleGenerateMusic(job: Job<GenerateMusicJobData>) {
    const {
      prompt,
      style,
      mood,
      model,
      instrumental,
      duration,
      // seed 必须透传:漏掉则队列路径用随机种子 → 换 seed 重试失效
      seed,
      lyrics,
      customMode,
      title,
      negativeTags,
      vocalGender,
      styleWeight,
      weirdnessConstraint,
      audioWeight,
      personaId,
      personaModel,
      // 音乐参数（调性/速度/语言）：来自提示词生成阶段的建议值，
      // 与 tags 同源 → 避免模型同时收到两套调性/速度（刺耳的来源）
      bpm,
      keyscale,
      language,
      targetModel,
    } = job.data;
    const release = await this.concurrencyGuard.acquire(
      model || 'V4_5',
      'music',
      { jobId: job.id as string },
    );
    // 取消检查点：job 在守卫排队期间被用户取消时，立即释放并中止（不提交模型、不计费）
    if (this.concurrencyGuard.consumeCancellation(job.id as string)) {
      release();
      // discard() 标记 job 不再重试：全局 defaultJobOptions.attempts=3 会把
      // 「任务已被用户取消」判定为失败并重试——已取消的任务会复活、重新提交模型、
      // 重新占用并发许可（实测根因：取消成功 30s 后任务又跑起来，队列被僵尸任务堵死）
      await job.discard();
      throw new Error('任务已被用户取消');
    }
    this.logger.log(`[Job ${job.id}] Starting generate-music`);
    const startTime = Date.now();
    try {
      const result = await this.musicProcessingService.generate({
        prompt,
        style: style as any,
        mood: mood as any,
        model: model as any,
        instrumental,
        duration,
        seed: seed as any,
        lyrics,
        customMode,
        title,
        negativeTags,
        vocalGender: vocalGender as any,
        styleWeight,
        weirdnessConstraint,
        audioWeight,
        personaId,
        personaModel: personaModel as any,
        bpm: bpm as any,
        keyscale: keyscale as any,
        language: language as any,
        targetModel: targetModel as any,
      });

      // ★远端任务 ID（ComfyUI prompt_id / Suno taskId）写进 Bull job data：
      //   前端轮询 /api/creator/queue/job/:id 时能读到 → 历史任务条目显示「任务」chip，
      //   与视频任务同款（拿到远端 ID 才算"已提交执行"，否则一直显示"提交中…"）。
      //   ComfyUI 音乐是单队列串行（前面有视频任务时可能排队十几分钟），
      //   早点把 prompt_id 亮出来，用户才能看出"已进队列、在等"。
      if (result.id) {
        // 远端 ID 的来源判定：查模型变体所属厂商（ComfyUI 变体 id 里没有 "comfyui" 字样，
        // 如 ace-step-1.5-xl-sft / minimax-music3-t2m，靠字符串匹配会误判成 suno）
        const provider = this.modelConfigService.findProviderByVariantId(
          String(targetModel || model || ''),
        );
        const remoteKind = /comfyui/i.test(String(provider || ''))
          ? 'comfyui'
          : 'suno';
        // Bull 0.x 的 job.update 要求完整对象，用展开合并
        await job.update({
          ...job.data,
          sunoTaskId: result.id,
          remoteTaskId: result.id,
          remoteTaskKind: remoteKind,
        });
        this.logger.log(
          `[Job ${job.id}] 音乐远端任务ID已绑定 remoteTaskId=${result.id} kind=${remoteKind}`,
        );
      }

      // Suno 采用 CLIENT_SIDE 轮询模式：submit 只返回 taskId，需要轮询等待实际完成
      if ((!result.result || result.result.length === 0) && result.id) {
        this.logger.log(
          `[Job ${job.id}] 音乐已提交远端，taskId=${result.id}，开始轮询等待完成...`,
        );
        // 初始进度：已提交 Suno 但还没拉到状态
        await job.progress(10);

        const completedTask = await this.pollMusicTask(
          job,
          job.id as string,
          result.id,
        );
        // 完成时强制 100
        await job.progress(100);
        const durationMs = Date.now() - startTime;
        this.logger.log(
          `[Job ${job.id}] generate-music 轮询完成后共耗时 ${durationMs}ms`,
        );
        // 持久化音频与封面到本地/OSS，替换 Suno 原始临时地址
        const persistedResult =
          await this.musicProcessingService.persistMusicArray(
            completedTask.result || [],
            job.data.memberId,
            job.data.projectId,
          );
        // 回写任务历史行（Bull job 被清理后前端仍能取到产物）
        await this.syncMusicTaskRow(String(job.id), {
          remoteTaskId: result.id,
          responseData: {
            id: completedTask.id || result.id,
            result: persistedResult,
            status: 'completed',
          },
          resourceUrls: (persistedResult as any[])
            .map((a) => a?.audioUrl)
            .filter(Boolean),
          durationMs,
        });
        return {
          success: true,
          data: { ...completedTask, result: persistedResult },
          duration: durationMs,
        };
      }

      // 同步路径（已有 result）：直接完成，progress=100
      await job.progress(100);
      const durationMs = Date.now() - startTime;
      this.logger.log(
        `[Job ${job.id}] generate-music completed in ${durationMs}ms`,
      );
      const persistedResult =
        await this.musicProcessingService.persistMusicArray(
          result.result || [],
          job.data.memberId,
          job.data.projectId,
        );
      // 回写任务历史行（Bull job 被清理后前端仍能取到产物）
      await this.syncMusicTaskRow(String(job.id), {
        remoteTaskId: result.id,
        responseData: {
          id: result.id,
          result: persistedResult,
          status: 'completed',
        },
        resourceUrls: (persistedResult as any[])
          .map((a) => a?.audioUrl)
          .filter(Boolean),
        durationMs,
      });
      return {
        success: true,
        data: { ...result, result: persistedResult },
        duration: durationMs,
      };
    } catch (error: any) {
      await this.refundOnJobFailure(job);
      this.logger.error(
        `[Job ${job.id}] generate-music failed: ${error.message}`,
      );
      // ★只在**最后一次尝试**才回写失败终态（2026-11-23 修复）：
      //   Bull 全局 defaultJobOptions.attempts=3 → 本次失败后还会自动重试，
      //   每次尝试都写 'failed' 会让「重试成功」的任务行永远停在 failed，
      //   与真实产物矛盾（前端也会显示成失败）。
      //
      //   Bull 语义（bull/lib/job.js）：
      //   - attemptsMade 只在 moveToFailed → _saveAttempt() 里自增，
      //     而 moveToFailed 是**处理函数抛错之后**才被 queue 调用的；
      //     所以在 catch 里读到的 attemptsMade 仍是**本次失败前**的值。
      //   - 第 k 次尝试（k 从 1 起）时 attemptsMade === k - 1；
      //     末次尝试 ⟺ attemptsMade === (opts.attempts ?? 1) - 1。
      const maxAttempts = Number(job.opts?.attempts) || 1;
      const isLastAttempt = job.attemptsMade >= maxAttempts - 1;
      if (isLastAttempt) {
        // 末次尝试：回写任务历史行的失败终态（Bull job 被清理后前端仍能知道失败原因，
        // 不再无限轮询）
        await this.syncMusicTaskRow(String(job.id), {
          errorMessage: error.message || '音乐生成失败',
        });
      } else {
        // 非末次尝试：保留任务行原状态（running/polling），等 Bull 重试成功后回写产物
        this.logger.warn(
          `[Job ${job.id}] generate-music 第 ${job.attemptsMade + 1}/${maxAttempts} 次尝试失败,` +
            '保留任务行状态等待 Bull 自动重试（不在本次写失败终态）',
        );
      }
      throw error;
    } finally {
      release();
    }
  }

  /**
   * 轮询音乐生成任务状态，直到音乐完成或失败
   * 同步更新 Bull job 的 progress 字段，让前端能看到 10/40/70/100 真实进度
   */
  private async pollMusicTask(
    job: Job<GenerateMusicJobData>,
    jobId: string,
    taskId: string,
  ): Promise<MusicGenerationTask> {
    // ComfyUI 是**单队列串行**（一次只执行一个 prompt）：音乐任务要排在其它任务之后，
    // 前面若是视频任务（十几分钟）就会把我们挤到队尾 → 轮询上限必须覆盖"排队 + 生成"，
    // 否则我方先判超时、而 ComfyUI 侧其实还在正常排队。
    const maxAttempts = 800; // 最多轮询 800 次（40 分钟，每 3 秒一次）
    const interval = 3000;
    // 查询用**同一个音乐模型变体**(Suno / ComfyUI 等厂商的查询协议不同,由变体路由)
    const queryModelId = job.data.model || 'suno';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let task: MusicGenerationTask | null;
      try {
        task = await this.musicProcessingService.getTaskStatus(
          taskId,
          queryModelId,
        );
      } catch (error: any) {
        this.logger.warn(
          `[Job ${jobId}] pollMusicTask attempt ${attempt} query error: ${error.message}`,
        );
        await new Promise((resolve) => setTimeout(resolve, interval));
        continue;
      }

      if (task) {
        this.logger.log(
          `[Job ${jobId}] pollMusicTask attempt ${attempt}/${maxAttempts}: status=${task.status}`,
        );

        // 同步更新 Bull job 进度
        // Suno 状态机：PENDING→TEXT_SUCCESS(歌词完成)→FIRST_SUCCESS(第一首完成)→SUCCESS(全部完成)
        // 映射到前端 0-100：GENERATING=10, COMPLETED 但未满 2 首=70, 满 2 首=100
        try {
          let progressValue: number | null = null;
          if (task.status === MusicGenerationStatus.GENERATING) {
            progressValue = 10;
          } else if (
            task.status === MusicGenerationStatus.COMPLETED &&
            task.result &&
            task.result.length > 0
          ) {
            progressValue = task.result.length >= 2 ? 100 : 70;
          }
          if (progressValue !== null) {
            // 递增更新（取较大值）—— 防止 Suno 状态回退时进度倒退
            const current = job.progress();
            if (progressValue > current) {
              await job.progress(progressValue);
            }
          }
        } catch (progressErr: any) {
          this.logger.warn(
            `[Job ${jobId}] 更新 progress 失败: ${progressErr.message}`,
          );
        }

        if (task.status === MusicGenerationStatus.COMPLETED) {
          if (task.result && task.result.length > 0) {
            return task;
          }
          // 状态为 completed 但暂无 result，可能是 Suno 回调尚未写入，继续等待
        }

        if (task.status === MusicGenerationStatus.FAILED) {
          throw new Error(task.error || '音乐生成失败');
        }
      }

      // 除第一次外，每次检查完后等待间隔
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, interval));
      }
    }

    throw new Error('音乐生成轮询超时');
  }

  @Process('generate-lyrics')
  async handleGenerateLyrics(job: Job<GenerateLyricsJobData>) {
    const { model, prompt, style, mood } = job.data;
    this.logger.log(
      `[Job ${job.id}] Starting generate-lyrics (model=${model})`,
    );
    const startTime = Date.now();
    try {
      // model 已由 controller 经 ModelConfigService.resolveVariantId 解析为有效变体 ID
      const lyrics = await this.aiModelService.generateLyrics(model || '', {
        prompt,
        style,
        mood,
      });
      const durationMs = Date.now() - startTime;
      this.logger.log(
        `[Job ${job.id}] generate-lyrics completed in ${durationMs}ms`,
      );
      return { success: true, data: { lyrics }, duration: durationMs };
    } catch (error: any) {
      this.logger.error(
        `[Job ${job.id}] generate-lyrics failed: ${error.message}`,
      );
      // music lyrics 入队时已预扣积分（jobId 幂等），失败自动退还
      await this.refundOnJobFailure(job);
      throw error;
    }
  }
}
