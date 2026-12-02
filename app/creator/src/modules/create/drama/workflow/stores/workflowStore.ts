/**
 * workflowStore.ts — 短剧工作流主 Store
 *
 * 通过 Zustand slice 模式组合各功能模块：
 * - script：剧本生成/解析
 * - character：角色管理/头像/形象照
 * - scene：场景管理
 * - episode：片段生成与编辑
 * - frame：首尾帧生成
 * - batch：批量生成
 * - model：模型加载
 *
 * 存储同步相关逻辑已拆分到 workflowStore.storage.ts / workflowStore.sync.ts。
 */
import { create } from 'zustand';
import { TEXT_MODELS, IMAGE_MODELS, VIDEO_MODELS } from '@/shared/types/index';
import type { Character, CharacterImage, Episode, Scene, Prop, Era, RelationshipNetwork, ModelConfig, AudioAsset, MusicPromptProjectState, MusicPromptItemRecord } from '@/shared/types/index';
import { setApiPreviewEnabled, getApiPreviewEnabled } from '@/shared/stores/apiPreviewStore';
import { persistWorkflowState } from './workflowStore.sync';
import { isForeignMusicPrompts, resolveMusicPromptsWrite } from './workflowStore.ownership';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import type { PreviewRequestData } from '@/shared/hooks/usePreviewRequest';
import { isPreviewCancelled } from '@/shared/hooks/usePreviewRequest';
import { saveGuard } from '../utils/workflowSaveGuard';
import { getEpisodeVideoUrl, buildDuplicateName, saveWorkflowStateToLocal } from '../utils/workflowUtils';
import { message } from '@/shared/utils/message';
import { createScriptSlice } from './workflowStore.script';
import type { AssetPromptChanges, AssetPromptChangeItem, EpisodePromptChanges, EpisodePromptChangeItem, CharacterRevisionSuggestions, MissingCharacterInput } from '../api/scriptApi';
import { createCharacterSlice } from './workflowStore.character';
import { createSceneSlice } from './workflowStore.scene';
import { createPropSlice } from './workflowStore.prop';
import { createEpisodeSlice } from './workflowStore.episode';
import { createFrameSlice } from './workflowStore.frame';
import { createBatchSlice } from './workflowStore.batch';
import { createModelSlice } from './workflowStore.model';
import { createBatchVideoQueueSlice, type BatchVideoQueue } from './workflowStore.batchVideoQueue';

// ========== 全局 Preview 回调 ==========
// Preview 请求回调注册（用于在 zustand store 中触发 React preview modal）
// 返回 Promise 以便调用方可以等待用户确认并获取 action 执行结果
let previewRequestRef: ((requestData: PreviewRequestData | PreviewRequestData[], action: () => Promise<any> | any) => Promise<any>) | null = null;

// 批量上下文标记：批量函数执行子任务时设为 true，子任务跳过自己的 preview，避免重复弹窗
let skipPreviewRef = false;

export function setWorkflowPreviewRequestCallback(
  callback: ((requestData: PreviewRequestData | PreviewRequestData[], action: () => Promise<any> | any) => Promise<any>) | null
) {
  previewRequestRef = callback;
}

// 批量函数在执行子任务前调用 setSkipPreview(true)，结束后调用 setSkipPreview(false)
export function setSkipPreview(value: boolean) {
  skipPreviewRef = value;
}

export function shouldPreview(): boolean {
  if (skipPreviewRef) return false;
  return getApiPreviewEnabled() && !!previewRequestRef;
}

// ========== 全局剧本生成完成回调 ==========
// 用于在 store 中通知 UI 剧本已生成成功，需要跳转到 step2
let scriptGeneratedCallbackRef: (() => void) | null = null;

export function setScriptGeneratedCallback(callback: (() => void) | null) {
  scriptGeneratedCallbackRef = callback;
}

export function notifyScriptGenerated() {
  scriptGeneratedCallbackRef?.();
}

export async function triggerPreview(
  requestData: PreviewRequestData | PreviewRequestData[],
  action: () => Promise<any> | void
): Promise<any> {
  if (previewRequestRef) {
    const result = await previewRequestRef(requestData, action as () => Promise<any> | any);
    // 用户取消预览时返回 undefined，避免调用方把取消标记当成 action 结果继续消费
    return isPreviewCancelled(result) ? undefined : result;
  }
  return action();
}

// ========== 状态接口 ==========
export interface WorkflowState {
  // 当前项目/分集标识（唯一状态源，不再使用 window 全局变量）
  currentProjectId: string;
  currentEpisodeNumber: number;

  // 当前步骤
  currentStep: number;

  // 剧本相关
  topic: string;
  script: string;
  textModel: string;
  agentType: string;  // 智能体类型（小说类型）
  artStyle: string;   // 画风选择
  artStylePromptHint: string; // 画风的提示词
  /** 视频画风描述（video.md 正向；仅生成视频时提交；项目级可编辑） */
  artStyleVideoPrompt: string;
  /** 创作者是否手动编辑过视频画风描述（编辑后 refresh 不覆盖） */
  artStyleVideoPromptEdited: boolean;
  /**
   * 画风按**素材子分类**派生的系统提示词（4 组互不干扰的独立提示词）。
   *
   * 键为子分类 id：avatar（头像）/ portrait（形象照多视图）/ scene（场景）/ prop（道具）。
   * - avatar   着重点：画风相关的头饰、耳饰、帽冠
   * - portrait 着重点：符合年代的服饰、鞋履、手上的饰物
   * - scene    着重点：符合年代的建筑、室内装饰、家具
   * - prop     着重点：符合年代的产物
   *
   * 与 artStylePromptHint 的分工：artStylePromptHint 是画风**通用**风格词
   * （单画风语义，参与后端渲染方式判定与前端视频锚定句选择，语义不可变）；
   * 本字段承载各子分类的着重点与硬约束，**不参与渲染方式判定**。
   *
   * 数据源：后端 GET /api/creator/script/art-style-hints（派生逻辑单源在后端）。
   * 未就绪/拉取失败时为空对象 ⇒ 各链路退化为旧行为（不传该段，提示词逐字节不变）。
   */
  /**
   * 图片交付分辨率档位（业务语义 1k/2k/4k）
   *
   * 统一口径：批量生成与**下面的单张生成**都用这一个值——
   * 用户在批量按钮前选定档位后，单张重新生成也按同档位出图。
   * 厂商侧按各自 model.json 的能力声明决定实际尺寸（支持 4K 的出 4K，
   * 不支持的自动降级到自身最高档）。
   */
  imageResolutionTier: '1k' | '2k' | '4k';
  subStyle: string;   // 子风格选择（step1，电影风格下的二级分类 id）
  subStyleHint: string; // 子风格的提示词（promptHint，供视频/首末帧后缀与片段分解透传）
  skills: string[];       // 技能选择
  genre: string;          // 剧本类型（对应后端 genres 预设）
  creationMode: string;   // 创作模式：drama(付费短剧，默认) / story(电影叙事) / mood(氛围影像)，项目级；三模式系统提示词完全隔离

  // 角色相关
  characters: Character[];
  imageModel: string;

  // 场景相关
  scenes: Scene[];
  sceneModel: string;

  // 道具相关（剧本分解产出的关键道具，项目级资产）
  props: Prop[];

  // 故事背景相关
  era: Era | null;
  eraModel: string;

  // 人物关系网
  relationshipNetwork: RelationshipNetwork | null;

  // 分集叙事纲要（剧本分解产出：戏剧功能/情绪弧线/事件分桶/结尾状态）
  // 用于分镜生成时注入事件密度防火墙；旧项目数据无此字段时为空数组
  episodeOutlines: Array<{
    episodeNumber?: number;
    dramaticFunction?: string;
    emotionalArc?: string[];
    eventBuckets?: {
      thisEpisode?: string[];
      reservedForLater?: string[];
      doNotShowYet?: string[];
    };
    cliffhanger?: string;
    endingState?: string;
  }>;

  // 上一集剧本（用于新建分集时生成下一集剧本参考）
  previousEpisodeScript: string;
  /** 上一集逐片段概述（新建分集时从上一集片段列表提取，续写提示词的跨集剧情上下文） */
  previousEpisodeFragments: Array<{ title: string; description: string }>;

  // 故事梗概（当前分集）与上一集故事梗概（续集生成用）
  summary: string;
  previousEpisodeSummary: string;

  // 片段相关
  episodes: Episode[];
  /**
   * 「主动清空片段」请求标记（2026-11-15）
   *
   * 背景：后端把「保存时 episodes 为空数组」解释为**物理删除该集全部片段**，
   * 而前端在「加载未完成 / 载荷写错分集行」等异常态下也会短暂持有空数组 ——
   * 一次这样的保存即可让整集片段永久消失（生产事故：第1集 12 个片段被删）。
   *
   * 语义：只有「用户明确重新生成/重置」造成的空数组才允许清空服务端片段。
   * · resetAfterStep1（重新生成剧本）/ parseScript({replace:true})（重新分解剧本）→ 置 true
   * · 片段重新生成成功 / 载入分集数据 / **重新分解失败** → 复位 false
   * 存量为 true 且 episodes 为空数组时，保存会带 `episodesIntent: 'clear'`；
   * 否则后端按 'keep' 处理（空数组不再删片段）。
   */
  episodesClearRequest: boolean;
  /**
   * 「当前 store 里的分集数据属于第几集」（2026-11-15）
   *
   * 为什么需要它：`currentEpisodeNumber` 只是「当前指向哪一集」的指针，它与
   * 「store 里装的是哪一集的数据」是**两件事**，且历史上会被独立改写
   * （WorkflowPage 的 setStoreEpisodeNumber 只改指针、不换数据）。
   * 一旦指针与数据错位（指针=1、数据=第2集），保存路径就会把第2集的载荷
   * 写进第1集的行 —— 而后端把「空 episodes 数组」解释为**物理删除整集片段**，
   * 于是第1集的 12 个片段被一次错位保存永久删除（生产事故）。
   *
   * 约定：
   * · 所有「装载某集数据」的路径都必须同时写入 episodeDataOwner = 该集号
   * · 保存路径必须校验 episodeDataOwner === 目标分集号，不一致一律拒绝
   * · 0 表示「当前没有归属任何分集的数据」（清库/未加载）→ 任何分集保存都被拒绝
   */
  episodeDataOwner: number;
  videoModel: string;
  // 片段时长上限（秒）:15 或 30,30s 仅 seedance2.5 等长片段模型支持
  episodeMaxDuration: number;
  /** 片段生成深度思考开关（开启且模型为 reasoning 变体时走流式深度思考生成） */
  episodeDeepThinking: boolean;
  /** 剧本生成深度思考开关（开启且模型为 reasoning 变体时走流式深度思考生成） */
  scriptDeepThinking: boolean;

  // 视频合成（Step5）：当前分集片段合并后的成片 URL
  composedVideoUrl: string;
  isComposing: boolean;

  // 批量生成视频任务队列（持久化到 localStorage，刷新后自动恢复）
  batchVideoQueue: BatchVideoQueue | null;

  // 加载状态
  isGeneratingScript: boolean;
  isParsingScript: boolean;
  isReviewingScript: boolean;
  isReviewingAssets: boolean;
  isReviewingEpisodes: boolean;
  isGeneratingEpisodes: boolean;

  // 导入锁：防止导入进行中切换项目导致数据写错
  isImporting: boolean;

  // 模型列表
  textModels: ModelConfig[];
  imageModels: ModelConfig[];
  videoModels: ModelConfig[];

  // Preview 模式
  previewEnabled: boolean;

  // 简化模式（第2集+）
  isSimplifiedMode: boolean;

  // 本集是否为大结局（选择结局方向时标记）
  isEnding: boolean;

  // 当前分集活跃的角色/场景ID（用于按分集过滤显示）
  activeCharacterIds: string[];
  activeSceneIds: string[];
  // 当前分集活跃的道具ID（与角色/场景同机制：道具为项目级资产，按分集过滤显示）
  activePropIds: string[];

  // 音频资产
  audioAssets: AudioAsset[];

  /**
   * 音乐配乐提示词（项目级持久化）
   * 让「音乐配乐」弹窗刷新/切项目后仍能恢复提示词与已生成的配乐
   */
  musicPrompts: MusicPromptProjectState;

  // 合规缓存版本：+1 触发订阅组件重渲染，从 projectSyncApi.getCachedImageData 读取最新合规状态
  imageComplianceVersion: number;

  // 音色模型
  voiceModel: string;
  voiceModels: ModelConfig[];

  // 场景图画面比例（后端 env CREATOR_SCENE_IMAGE_ASPECT_RATIO 下发，null 表示回退到项目比例）
  sceneImageAspectRatio: string | null;

  // TTS 音色列表
  ttsVoices: { speaker_id: string; name: string; category: string; language: string; dialect: string; features: string; gender: string }[];
  isLoadingTTSVoices: boolean;

  // Actions
  setCurrentProjectId: (projectId: string) => void;
  setCurrentEpisodeNumber: (episodeNumber: number) => void;
  setTopic: (topic: string) => void;
  setPreviewEnabled: (enabled: boolean) => void;
  setScript: (script: string) => void;
  setTextModel: (model: string) => void;
  setAgentType: (type: string) => void;
  setArtStyle: (artStyle: string, promptHint?: string) => void;
  /**
   * 拉取并写入画风素材子分类系统提示词（头像/形象照多视图/场景/道具 4 组）。
   *
   * 派生逻辑单源在后端（GET /api/creator/script/art-style-hints）——
   * 前端与 pilot-auto-run skill 共用同一端点，避免两端各写一份拼装规则而漂移。
   *
   * 失败或未选画风时写入空对象 ⇒ 各链路退化为旧行为（不传该段，提示词逐字节不变）。
   */
  /** 视频画风描述加载（art-styles/<id>/video.md 正向；仅视频生成提交，项目级可编辑） */
  refreshArtStyleVideoPrompt: () => Promise<void>;
  /** 编辑视频画风描述（三层可编辑架构第③层；传空串=恢复默认后重拉） */
  setArtStyleVideoPrompt: (text: string) => void;
  /** 设置图片交付分辨率档位（1k/2k/4k）：批量与单张生成统一遵循 */
  setImageResolutionTier: (tier: '1k' | '2k' | '4k') => void;
  setSubStyle: (subStyle: string, promptHint?: string) => void;
  setSkills: (skills: string[]) => void;
  setGenre: (genre: string) => void;
  setCreationMode: (mode: string) => void;
  setImageModel: (model: string) => void;
  setVideoModel: (model: string) => void;
  setEpisodeMaxDuration: (seconds: number) => void;
  setEpisodeDeepThinking: (enabled: boolean) => void;
  setScriptDeepThinking: (enabled: boolean) => void;
  setVoiceModel: (model: string) => void;
  loadTTSVoices: () => Promise<void>;
  setCharacterTTSSpeaker: (characterId: string, speakerId: string) => void;
  setPreviousEpisodeScript: (script: string) => void;
  setPreviousEpisodeSummary: (summary: string) => void;
  setSummary: (summary: string) => void;
  setSimplifiedMode: (enabled: boolean) => void;
  setIsEnding: (isEnding: boolean) => void;
  setIsImporting: (isImporting: boolean) => void;

  generateScript: (subStyle?: string, artStyle?: string, regenerateSummary?: boolean) => Promise<boolean>;
  parseScript: (options?: { replace?: boolean; deepThinking?: boolean }) => Promise<void>;
  /** 校验审阅剧本（mode=review 返回审阅报告与角色清单修订建议）或按修改要求修改剧本（mode=modify 返回修改后的新剧本，不直接应用，需确认后调用 applyModifiedScript），或观众审阅（mode=audience-review 按 audiences 构建观众 agent 审阅，返回观众审阅报告） */
  reviewScript: (
    mode: 'review' | 'modify' | 'audience-review',
    requirement?: string,
    audiences?: string[],
  ) => Promise<
    | string
    | { report: string; characterSuggestions?: CharacterRevisionSuggestions }
    | { script: string; summary?: string }
    | null
  >;
  applyModifiedScript: (newScript: string, newSummary?: string) => Promise<void>;
  /** 按校验审阅产出的缺失角色清单补充生成角色条目并追加到角色清单（含持久化），返回补充数量 */
  completeMissingCharacters: (missing: MissingCharacterInput[]) => Promise<number>;
  /** 应用校验审阅产出的角色改名建议（角色名 + 形象照名前缀 + 分集文本同步替换，含持久化） */
  applyCharacterRenames: (renames: Array<{ from: string; to: string; reason?: string }>) => Promise<number>;
  /** 确认应用修改后的剧本（差异对比确认后调用），更新剧本并持久化 */
  /** 校验审阅角色/场景提示词（mode=review 返回审阅报告）或按修改要求修改提示词（mode=modify 返回修改结果，不直接应用，需勾选确认后调用 applyAssetPromptChanges） */
  reviewAssetPrompts: (mode: 'review' | 'modify', requirement?: string) => Promise<string | AssetPromptChanges | null>;
  /** 应用勾选的资产提示词修改项，更新角色/场景并持久化 */
  applyAssetPromptChanges: (items: AssetPromptChangeItem[]) => Promise<void>;
  /** 校验审阅片段/分镜提示词（mode=review 返回审阅报告）或按修改要求修改提示词（mode=modify 返回修改结果，不直接应用，需勾选确认后调用 applyEpisodePromptChanges） */
  reviewEpisodePrompts: (mode: 'review' | 'modify', requirement?: string) => Promise<string | EpisodePromptChanges | null>;
  /** 应用勾选的片段提示词修改项，更新片段/分镜并持久化 */
  applyEpisodePromptChanges: (items: EpisodePromptChangeItem[]) => Promise<void>;
  updateCharacter: (id: string, updates: Partial<Character>) => void;
  updateCharacterFullBody: (
    characterId: string,
    index: number,
    updates: Partial<NonNullable<Character['fullBodyImages']>[number]>,
    isMultiView?: boolean,
  ) => void;
  generateAvatar: (characterId: string, model?: string) => Promise<void>;
  generateAgeVariantAvatar: (characterId: string, targetAge: number, model?: string) => Promise<{ imageUrl: string; assetId?: string } | null>;
  generateCharacterViews: (characterId: string, avatarIndex?: number, model?: string) => Promise<void>;
  regenerateFullBody: (characterId: string, index: number, isMultiView?: boolean) => Promise<void>;
  generatePortrait: (characterId: string, portraitPrompt: string, model?: string, name?: string, overwriteAssetId?: string) => Promise<{ imageUrl: string; assetId?: string; sheetAssetId?: string } | null>;
  addPortraitImages: (characterId: string, images: { imageUrl: string; assetId?: string; prompt?: string; name?: string; episodeNumber?: number; sheetAssetId?: string }[]) => void;
  removePortraitImage: (characterId: string, index: number) => void;
  /**
   * 从生成历史恢复图片为当前使用（头像/多视图/形象照）。
   * avatar 支持 clearDerived：同步清空多视图与形象照（与新头像不匹配时）。
   */
  restoreCharacterHistoryImage: (
    characterId: string,
    kind: 'avatar' | 'views' | 'portrait',
    img: CharacterImage,
    opts?: { clearDerived?: boolean },
  ) => void;
  removeCharacter: (id: string) => void;
  /** 复制角色：只复制文字字段（不带图片/音频），名称自动加序号（丽丽→丽丽-1→丽丽-2）；返回新 id，源不存在返回 null */
  duplicateCharacter: (id: string) => string | null;
  updateScene: (id: string, updates: Partial<Scene>) => void;
  addScene: (scene: Scene) => void;
  removeScene: (id: string) => void;
  /** 复制场景：只复制文字字段（不带图片），名称自动加序号；返回新 id，源不存在返回 null */
  duplicateScene: (id: string) => string | null;
  regenerateSceneImage: (sceneId: string, index: number) => Promise<void>;
  generateSceneImages: (sceneId: string, model?: string, selectedViews?: number[]) => Promise<void>;
  /**
   * 生成单个视角场景图的**预览**（两段式第一步）：只生成并返回结果，不写回场景槽位，
   * 由 SceneViewDialog 展示，用户确认后调 applySceneViewImage 写回。
   * viewIndex=0（正面）走文生图口径无参考图；viewIndex>0 参照正面图（图生图口径）。
   */
  generateSceneViewPreview: (
    sceneId: string,
    viewIndex: number,
    model?: string,
    promptOverride?: string,
  ) => Promise<{ imageUrl: string; assetId: string } | null>;
  /** 确认写回：把预览/上传的图落到指定视角槽位（记录视角槽位 + 同步片段代表图 + 持久化） */
  applySceneViewImage: (
    sceneId: string,
    viewIndex: number,
    image: { imageUrl: string; assetId?: string },
  ) => void;
  updateProp: (id: string, updates: Partial<Prop>) => void;
  addProp: (prop: Prop) => void;
  removeProp: (id: string) => void;
  /** 复制道具：只复制文字字段（不带图片），名称自动加序号；返回新 id，源不存在返回 null */
  duplicateProp: (id: string) => string | null;
  regeneratePropImage: (propId: string, index: number) => Promise<void>;
  generatePropImages: (propId: string, model?: string) => Promise<void>;
  updateEra: (updates: Partial<Era>) => void;
  generateEpisodes: () => Promise<void>;
  updateEpisode: (id: string, updates: Partial<Episode>) => void;
  /**
   * 按修改后的片段简介重新生成本片段全部分镜提示词(Step4 片段卡片按钮)。
   * deepThinking 且模型为推理变体走 SSE 流式;否则进 AI 队列(任务面板可见进度,
   * 完成后自动应用)。返回提交是否成功(队列模式不代表生成完成)。
   */
  regenerateEpisodeShotsByDescription: (
    episodeId: string,
    opts?: { model?: string; deepThinking?: boolean },
  ) => Promise<boolean>;
  // 把一个片段选定的视频设置（分辨率/模型等）同步到本集所有未删除片段并一次性持久化
  syncVideoSettingsToAllEpisodes: (computeUpdates: (ep: Episode) => Partial<Episode>) => void;
  /**
   * 统一视频模型变更入口(批量档/PC单卡/移动端单卡三端共用):
   * 写全局 videoModel + 把 model/时长校正/生成方式回退同步到全部片段。
   * 批量提交逐片段读 episode.model,只写全局不同步片段会导致批量档位静默失效
   * (2026-10-29 实证:build 库 69 条任务全部落 minimax-h3-r2v,与用户所选档位无关)。
   */
  applyVideoModelToAllEpisodes: (model: string) => void;
  addEpisode: () => string;
  reorderEpisodes: (activeId: string, overId: string) => void;
  insertEpisodeAfter: (afterEpisodeId: string, episode: Episode) => string;
  removeEpisode: (episodeId: string) => void;
  deriveEpisodeFromVideo: (episodeId: string) => Promise<{ newEpisodeId: string } | null>;
  prepareDerivativeFirstFrame: (episodeId: string) => Promise<boolean>;
  /** disableIrFirstFrame=true 时强制走基础态 IR（批量生成视频用：批量不支持「首帧进 IR」） */
  generateEpisodeVideo: (episodeId: string, assetIdMap?: Map<string, string>, opts?: { disableIrFirstFrame?: boolean }) => Promise<void>;
  /** 取消片段的视频生成：二次确认后调用——未提交的移出批量队列并取消任务条目，已提交的停止轮询并清除任务状态 */
  cancelEpisodeVideo: (episodeId: string) => void;
  getEpisodeVideoPreviewData: (episodeId: string) => { endpoint: string; body: any } | null;
  pollVideoTaskStatus: (episodeId: string, taskId: string, taskQueueTaskId?: string) => Promise<void>;
  /**
   * 按既有 videoTaskId 恢复轮询（任务历史「重试」优先路径）——
   * 轮询超时/失败的条目远端任务往往仍在跑或已完成，续轮询取结果而不重新提交（不新计费）。
   * 返回 false 表示恢复被拒（片段缺失/已有视频/正在生成），调用方不得回退重新提交。
   */
  resumeVideoTaskByTaskId: (episodeId: string, videoTaskId: string, taskQueueTaskId: string) => Promise<boolean>;
  // 批量生成视频任务队列（见 workflowStore.batchVideoQueue.ts）
  // options.forceIncludeGenerated：批量包含已生成视频的片段（重新生成，见「包含已生成」开关）
  startBatchVideoQueue: (episodes: Episode[], options?: { forceIncludeGenerated?: boolean }) => Promise<void>;
  stopBatchVideoQueue: () => void;
  /** 把片段标记为批量队列已取消：未提交的条目 runQueue 将跳过 */
  cancelBatchVideoItem: (episodeId: string) => void;
  resumeBatchVideoQueueIfNeeded: () => void;
  /** 手动重试某片段的 H3 Context-IR 提示词优化（任务抽屉 IR 失败条目「重试」按钮） */
  /** 「首帧进 IR」开关（2026-11-23）：includeFirstFrameInIr=true 时本次 IR 的参考图输入并入首帧图 */
  retryIrTask: (episodeId: string, opts?: { includeFirstFrameInIr?: boolean }) => Promise<string | null>;
  /** [Step5] 合并当前分集已生成的片段视频为完整短片 */
  composeEpisodeVideos: () => Promise<void>;
  checkPendingVideoTasks: () => void;
  resumeBullVideoPolling: (taskQueueTaskId: string, jobId: string, episodeId: string) => void;
  generateFirstFrame: (episodeId: string, model?: string) => Promise<void>;
  generateLastFrame: (episodeId: string, model?: string) => Promise<void>;
  generateShotReferenceImage: (episodeId: string, shotIndex: number, model?: string) => Promise<void>;
  batchGenerateReferenceImages: (model?: string) => Promise<void>;
  batchGenerateEpisodeShotReferences: (episodeId: string, model?: string) => Promise<void>;
  batchGenerateEpisodeFrames: (episodeId: string, model?: string) => Promise<void>;
  batchGenerateAvatars: (model?: string, options?: { force?: boolean; clearDerived?: boolean }) => Promise<void>;
  batchGeneratePortraits: (model?: string, force?: boolean) => Promise<void>;
  batchGenerateScenes: (model?: string, selectedViews?: number[], options?: { force?: boolean }) => Promise<void>;
  batchGenerateProps: (model?: string, options?: { force?: boolean }) => Promise<void>;
  setCurrentStep: (step: number) => void;
  loadModels: () => Promise<void>;
  /** 清空 store 数据（项目切换/退出时调用，只清除分集级和显示字段，保留项目级配置） */
  clearStore: () => void;
  resetLoadingStates: () => void;
  resetAfterStep1: () => void;

  // 音频资产
  addAudioAsset: (asset: AudioAsset) => void;
  removeAudioAsset: (id: string) => void;
  setAudioAssets: (assets: AudioAsset[]) => void;

  /** 音乐提示词：整体覆盖（生成提示词后写回） */
  setMusicPrompts: (data: MusicPromptProjectState) => void;
  /** 音乐提示词：单条更新（编辑提示词 / 生成音乐后写回） */
  updateMusicPrompt: (id: string, patch: Partial<MusicPromptItemRecord>) => void;

  /** 合规缓存版本 +1，触发订阅组件重渲染 */
  bumpImageComplianceVersion: () => void;
}

/**
 * 从当前分集片段的主体清单（episode.subjects）里移除指定主体
 *
 * 为什么删了资产还要清清单：清单里残留的条目在装配层是「幽灵主体」——
 * 名字还在、参考图没了（`renderSubjectPrefix` 里 `if (!img) continue` 不会产出行，
 * 所以不会生成坏提示词，但主体清单面板会显示一个没有参考图的条目）。
 *
 * ⚠️ **不清空到 0**：`subjects` 全空会让装配层从「IR 清单路径」切回
 *   「分镜文本兜底反解」路径（workflowStore.episode.utils.ts 的 `hasIrSubjects`），
 *   整段片段的参考图收集口径突变 ⇒ 角色/场景参考图可能整批丢失。
 *   所以只剩最后一个主体时保留原样（宁可留一个幽灵条目，也不动装配口径）。
 *
 * @returns 有变化时返回新数组；无变化返回 null
 */
function stripSubjectFromEpisodes(
  episodes: Episode[] | undefined,
  kind: 'char' | 'scene' | 'prop',
  targetId: string,
): Episode[] | null {
  if (!Array.isArray(episodes) || episodes.length === 0 || !targetId) return null;
  let changed = false;
  const next = episodes.map((ep) => {
    const subjects = ep?.subjects;
    if (!Array.isArray(subjects) || subjects.length === 0) return ep;
    const kept = subjects.filter((s) => !(s?.kind === kind && s?.id === targetId));
    if (kept.length === subjects.length) return ep;
    if (kept.length === 0) return ep; // 不清空到 0（见上方说明）
    changed = true;
    return { ...ep, subjects: kept };
  });
  return changed ? next : null;
}

/**
 * 把项目级资产 + 各集活跃 id 落盘到本地缓存
 *
 * 删除资产后**必须**调用：否则 localStorage/IndexedDB 里仍是删除前的旧条目，
 * 刷新页面时缓存会把被删的场景/道具「复活」（删除等于没做）。
 * `allowEmptyAssetArrays` 让「删掉最后一个资产」的空数组也能覆盖缓存
 * （smartMerge 默认的空数组保护会保留旧条目）。
 */
function persistAssetsToLocal(state: WorkflowState): void {
  const projectId = state.currentProjectId;
  if (!projectId || projectId === 'default') return;
  saveWorkflowStateToLocal(
    projectId,
    state.currentEpisodeNumber ?? 1,
    {
      characters: state.characters,
      scenes: state.scenes,
      props: state.props,
      activeCharacterIds: state.activeCharacterIds,
      activeSceneIds: state.activeSceneIds,
      activePropIds: state.activePropIds,
    },
    { allowEmptyAssetArrays: true },
  );
}

export const useWorkflowStore = create<WorkflowState>()(
  (set, get) => {
    // 注册全局引用，供 sync.save/sync.beforeunload 等同步上下文使用（避免循环依赖）
    if (typeof window !== 'undefined') {
      (window as any).__shotlib_workflow_store = { getState: () => get(), setState: set };
    }
    return {
    currentProjectId: '',
    currentEpisodeNumber: 1,

    currentStep: 0,
    topic: '',
    script: '',
    textModel: TEXT_MODELS[0].id,
    agentType: 'realism', // 默认写实主义
    artStyle: '', // 画风，默认空，会在第1步自动设置
    artStylePromptHint: '', // 画风的提示词
    artStyleVideoPrompt: '', // 视频画风描述（video.md 正向；仅生成视频时提交）
    artStyleVideoPromptEdited: false,
    imageResolutionTier: '1k', // 图片交付分辨率档位（默认 1K，出图最快最省）
    subStyle: '', // 子风格，默认空，会在第1步自动设置
    subStyleHint: '', // 子风格的提示词
    skills: ['character', 'scene', 'dialogue', 'plot'], // 默认技能
    genre: '', // 剧本类型，默认空，会在第1步加载类型列表后自动设置为第一个
    creationMode: 'drama', // 创作模式，默认付费短剧（兼容存量项目）
    characters: [],
    imageModel: IMAGE_MODELS[0].id,
    scenes: [],
    props: [],
    sceneModel: IMAGE_MODELS[0].id, // 默认无可用图片模型
    era: null,
    eraModel: IMAGE_MODELS[0].id, // 默认无可用图片模型
    relationshipNetwork: null,
    episodeOutlines: [],
    previousEpisodeScript: '',
    previousEpisodeFragments: [],
    summary: '',
    previousEpisodeSummary: '',
    episodes: [],
    episodesClearRequest: false,
    episodeDataOwner: 0,
    videoModel: VIDEO_MODELS[0].id,
    episodeMaxDuration: 15,
    episodeDeepThinking: false,
    scriptDeepThinking: false,
    composedVideoUrl: '',
    isComposing: false,
    isGeneratingScript: false,
    isParsingScript: false,
    isReviewingScript: false,
    isReviewingAssets: false,
    isReviewingEpisodes: false,
    isGeneratingEpisodes: false,
    isImporting: false,

    // 模型列表初始值
    textModels: TEXT_MODELS,
    imageModels: IMAGE_MODELS,
    videoModels: VIDEO_MODELS,
    voiceModels: [],
    voiceModel: '',
    sceneImageAspectRatio: null,
    ttsVoices: [],
    isLoadingTTSVoices: false,

    previewEnabled: false,
    isSimplifiedMode: false,
    isEnding: false,
    activeCharacterIds: [],
    activeSceneIds: [],
    activePropIds: [],
    audioAssets: [],
    musicPrompts: { styleAxis: '', items: [] },
    imageComplianceVersion: 0,

    setCurrentProjectId: (currentProjectId) => set({ currentProjectId }),

    setCurrentEpisodeNumber: (currentEpisodeNumber) => set({ currentEpisodeNumber }),

    setTopic: (topic) => set({ topic }),

    setScript: (script) => set({ script }),

    setTextModel: (textModel) => {
      set({ textModel });
    },

    setAgentType: (agentType) => set({ agentType }),

    // 换画风时清编辑标记：否则 refreshArtStyleVideoPrompt 被 edited 阻止，视频画风停留旧画风内容
    setArtStyle: (artStyle, promptHint) =>
      set({ artStyle, artStylePromptHint: promptHint || '', artStyleVideoPromptEdited: false }),

    /**
     * 拉取画风素材子分类系统提示词（4 组互不干扰的独立提示词）。
     *
     * 为什么走后端端点而不是前端本地拼：画风的族级基调（11 个一级分类各 4 段）
     * 与画风级专属段（年代/特征强相关的画风各 4 段）都存在 agent-types.json 里，
     * 但"哪几段按什么顺序拼成一段子分类提示词"是一条**规则**——规则单源放后端，
     * 前端与 pilot-auto-run skill 都只做消费者，两端不会各写一份而漂移。
     *
     * 失败/未选画风 ⇒ 写入空对象，各链路退化为旧行为（不传该段）。
     */
    refreshArtStyleVideoPrompt: async () => {
      const { artStyle, artStyleVideoPromptEdited } = get();
      if (!artStyle) {
        set({ artStyleVideoPrompt: '' });
        return;
      }
      // 创作者已手动编辑过 ⇒ 不覆盖（三层可编辑架构：项目级字段归创作者所有）
      if (artStyleVideoPromptEdited) return;
      try {
        const { fetchArtStylePromptsApi } = await import('../api/scriptApi');
        const res = await fetchArtStylePromptsApi(artStyle);
        const positive = (res?.success && res.data?.assets?.video?.positive) || '';
        set({ artStyleVideoPrompt: positive });
        console.log(
          `[WorkflowStore] 视频画风描述已加载: artStyle=${artStyle} → ${positive.length}字`,
        );
      } catch (e) {
        console.warn('[WorkflowStore] 视频画风描述拉取失败:', e);
      }
    },
    setArtStyleVideoPrompt: (text: string) =>
      set({ artStyleVideoPrompt: text, artStyleVideoPromptEdited: true }),
    setImageResolutionTier: (tier: '1k' | '2k' | '4k') => set({ imageResolutionTier: tier }),
    setSubStyle: (subStyle, promptHint) => set({ subStyle, subStyleHint: promptHint || '' }),

    setSkills: (skills) => set({ skills }),

    setGenre: (genre) => set({ genre }),
    setCreationMode: (creationMode) => set({ creationMode }),

    setImageModel: (imageModel) => {
      set({ imageModel });
    },

    setVideoModel: (videoModel) => {
      set({ videoModel });
    },

    setEpisodeMaxDuration: (episodeMaxDuration) => {
      set({ episodeMaxDuration });
    },

    setEpisodeDeepThinking: (episodeDeepThinking) => {
      set({ episodeDeepThinking });
    },

    setScriptDeepThinking: (scriptDeepThinking) => {
      set({ scriptDeepThinking });
    },

    setVoiceModel: (voiceModel) => {
      set({ voiceModel });
    },

    loadTTSVoices: async () => {
      const state = get();
      if (state.ttsVoices.length > 0) return;
      if (state.isLoadingTTSVoices) return;
      set({ isLoadingTTSVoices: true });
      try {
        const { getTTSVoicesApi } = await import('../api/characterApi');
        const response = await getTTSVoicesApi();
        if (response.success) {
          set({ ttsVoices: response.data.voices || [] });
        }
      } catch (error) {
        console.error('[loadTTSVoices] 加载 TTS 音色列表失败:', error);
      } finally {
        set({ isLoadingTTSVoices: false });
      }
    },

    setPreviewEnabled: (previewEnabled) => {
      set({ previewEnabled });
      // 同步到全局 preview 状态
      try {
        setApiPreviewEnabled(previewEnabled);
      } catch {
        // ignore
      }
    },

    setPreviousEpisodeScript: (previousEpisodeScript) => set({ previousEpisodeScript }),

    setPreviousEpisodeSummary: (previousEpisodeSummary) => set({ previousEpisodeSummary }),

    setSummary: (summary) => set({ summary }),

    setSimplifiedMode: (isSimplifiedMode) => set({ isSimplifiedMode }),

    setIsEnding: (isEnding) => set({ isEnding }),
    setIsImporting: (isImporting) => set({ isImporting }),

    updateCharacter: (id, updates) => {
      if (updates.model !== undefined) {
        const target = get().characters.find((c) => c.id === id);
        console.log(`[ModelPersist] 角色模型变更: ${target?.name}(${id.slice(0, 8)}) -> ${updates.model}`);
      }
      set((state) => ({
        characters: state.characters.map((c) =>
          c.id === id ? { ...c, ...updates } : c
        ),
      }));
    },

    updateCharacterFullBody: (characterId, index, updates, isMultiView = false) => {
      set((state) => ({
        characters: state.characters.map((c) => {
          if (c.id !== characterId) return c;
          if (isMultiView) {
            const newMultiViewImages = [...(c.multiViewImages || [])];
            newMultiViewImages[index] = { ...newMultiViewImages[index], ...updates };
            return {
              ...c,
              multiViewImages: newMultiViewImages,
            };
          }
          const newFullBodyImages = [...(c.fullBodyImages || [])];
          newFullBodyImages[index] = { ...newFullBodyImages[index], ...updates };
          return {
            ...c,
            fullBodyImages: newFullBodyImages,
          };
        }),
      }));
    },

    removeCharacter: (id) => {
      set((state) => ({
        characters: state.characters.filter((c) => c.id !== id),
        activeCharacterIds: state.activeCharacterIds.filter((cid) => cid !== id),
      }));

      // 主体清单里的该角色条目一并清掉（否则清单面板留下无参考图的幽灵条目）
      const nextEpisodes = stripSubjectFromEpisodes(get().episodes, 'char', id);
      if (nextEpisodes) set({ episodes: nextEpisodes });

      // 本地缓存落盘：否则刷新页面后角色会从缓存复活（删除等于没做）
      persistAssetsToLocal(get());

      // ⚠️ 必须更新保存守卫的基准快照：守卫按「角色数骤降 ≥N% 判定为数据被清空」
      //   （workflowSaveGuard.validateSave → BLOCKED）而**阻止整次保存**。
      //   用户主动删角色就是合法的下降，不更新基准 ⇒ 删除永远存不进服务端
      //   （刷新后角色复活）。与 removeScene/removeProp 同口径。
      saveGuard.recordSnapshot(get());

      // 同步删除后端资产行
      const projectId = get().currentProjectId;
      if (projectId && projectId !== 'default') {
        projectSyncApi.deleteProjectAsset(projectId, 'character', id, 0).catch((e) => {
          console.error(`[workflowStore] 删除角色资产失败: ${id}`, e);
        });
      }
      console.log(`[workflowStore] 已删除角色: ${id}`);
    },

    updateScene: (id, updates) => {
      if (updates.model !== undefined) {
        const target = get().scenes.find((s) => s.id === id);
        console.log(`[ModelPersist] 场景模型变更: ${target?.name}(${id.slice(0, 8)}) -> ${updates.model}`);
      }
      set((state) => ({
        scenes: state.scenes.map((s) =>
          s.id === id ? { ...s, ...updates } : s
        ),
      }));
    },

    removeScene: (id) => {
      set((state) => ({
        scenes: state.scenes.filter((s) => s.id !== id),
        activeSceneIds: state.activeSceneIds.filter((sid) => sid !== id),
      }));

      // 主体清单里的该场景条目一并清掉（否则清单面板留下无参考图的幽灵条目）
      const nextEpisodes = stripSubjectFromEpisodes(get().episodes, 'scene', id);
      if (nextEpisodes) set({ episodes: nextEpisodes });

      // 本地缓存落盘：否则刷新页面后场景会从缓存复活（删除等于没做）
      persistAssetsToLocal(get());

      // ⚠️ 必须更新保存守卫的基准快照：守卫按「场景数骤降 ≥80% 判定为数据被清空」
      //   （workflowSaveGuard.validateSave → BLOCKED）而**阻止整次保存**。
      //   用户主动删场景就是合法的大幅下降，不更新基准 ⇒ 删除永远存不进服务端
      //   （刷新后场景复活）。快照在防抖自动保存触发前就已更新 ✓
      saveGuard.recordSnapshot(get());

      // 同步删除后端资产行
      const projectId = get().currentProjectId;
      if (projectId && projectId !== 'default') {
        projectSyncApi.deleteProjectAsset(projectId, 'scene', id, 0).catch((e) => {
          console.error(`[workflowStore] 删除场景资产失败: ${id}`, e);
        });
      }
      console.log(`[workflowStore] 已删除场景: ${id}`);
    },

    updateProp: (id, updates) => {
      if (updates.model !== undefined) {
        const target = (get().props || []).find((p) => p.id === id);
        console.log(`[ModelPersist] 道具模型变更: ${target?.name}(${id.slice(0, 8)}) -> ${updates.model}`);
      }
      set((state) => ({
        props: (state.props || []).map((p) =>
          p.id === id ? { ...p, ...updates } : p
        ),
      }));
    },

    removeProp: (id) => {
      set((state) => ({
        props: (state.props || []).filter((p) => p.id !== id),
        activePropIds: (state.activePropIds || []).filter((pid) => pid !== id),
      }));

      // 主体清单里的该道具条目一并清掉（否则清单面板留下无参考图的幽灵条目）
      const nextEpisodes = stripSubjectFromEpisodes(get().episodes, 'prop', id);
      if (nextEpisodes) set({ episodes: nextEpisodes });

      // 本地缓存落盘：否则刷新页面后道具会从缓存复活（删除等于没做）
      persistAssetsToLocal(get());

      // 同步更新保存守卫基准（守卫不监控道具数，但保持基准与实际一致，
      // 避免随后删场景时用「旧基准」算出虚假的骤降比例）
      saveGuard.recordSnapshot(get());

      // 同步删除后端资产行
      const projectId = get().currentProjectId;
      if (projectId && projectId !== 'default') {
        projectSyncApi.deleteProjectAsset(projectId, 'prop', id, 0).catch((e) => {
          console.error(`[workflowStore] 删除道具资产失败: ${id}`, e);
        });
      }
      console.log(`[workflowStore] 已删除道具: ${id}`);
    },

    // ============ 复制资产（只复制文字字段，不带图片/音频/生成状态） ============
    // 副本名必须与全部现有同类资产不重名：后端对项目级同名资产做合并并回写
    // idRemap（applyAssetIdRemap 全局替换 id），重名副本会被吞掉 id。
    // 单次 set() 原子更新资产数组+分集活跃 IDs：activeIds 为空（旧数据回退按
    // 剧本名匹配显示）时，先按页面同款回退公式固化当前显示集再 append 新 id，
    // 避免列表从「回退匹配集合」突变为「仅副本一个」。
    duplicateCharacter: (id) => {
      const state = get();
      const source = state.characters.find((c) => c.id === id);
      if (!source) return null;
      // 冲突集=全部角色名（不分集、不过滤活跃）
      const newName = buildDuplicateName(source.name, state.characters.map((c) => c.name));
      const newId = crypto.randomUUID();
      // 白名单构造，只带文字字段——严禁展开源对象（会带出头像/形象照/音色文件等）
      const copy: Character = {
        id: newId,
        name: newName,
        gender: source.gender,
        age: source.age,
        description: source.description,
        imagePrompt: source.imagePrompt,
        avatarPrompt: source.avatarPrompt,
        voicePrompt: source.voicePrompt,
        ttsSpeakerId: source.ttsSpeakerId,
        model: source.model,
      };
      // 回退公式与 SimplifiedScriptSplit/ProjectAssetsPanel 的显示过滤一致（不含 activePropIds）
      const hasParseData = (state.activeCharacterIds?.length || 0) > 0
        || (state.activeSceneIds?.length || 0) > 0
        || state.currentStep >= 2;
      const script = state.script || '';
      const fallbackIds = state.characters
        .filter((c) => { const n = (c.name || '').trim(); return n.length >= 2 && script.includes(n); })
        .map((c) => c.id);
      const nextActive = (state.activeCharacterIds?.length || 0) > 0
        ? [...state.activeCharacterIds, newId]
        : [...(hasParseData ? fallbackIds : []), newId];
      set({ characters: [...state.characters, copy], activeCharacterIds: nextActive });
      // 自动防抖保存之外即时落本地（对齐 addAudioAsset 先例，消除 1s 防抖窗口内切集/关页风险）
      const { currentProjectId: pid, currentEpisodeNumber: epNum } = get();
      if (pid && pid !== 'default') {
        persistWorkflowState(pid, epNum ?? 1);
      }
      message.success(`已复制角色为「${newName}」`);
      return newId;
    },

    duplicateScene: (id) => {
      const state = get();
      const source = state.scenes.find((s) => s.id === id);
      if (!source) return null;
      const newName = buildDuplicateName(source.name, state.scenes.map((s) => s.name));
      const newId = crypto.randomUUID();
      const copy: Scene = {
        id: newId,
        name: newName,
        description: source.description,
        location: source.location,
        timeOfDay: source.timeOfDay,
        season: source.season,
        weather: source.weather,
        imagePrompt: source.imagePrompt,
        model: source.model,
      };
      const hasParseData = (state.activeCharacterIds?.length || 0) > 0
        || (state.activeSceneIds?.length || 0) > 0
        || state.currentStep >= 2;
      const script = state.script || '';
      const fallbackIds = state.scenes
        .filter((s) => { const n = (s.name || '').trim(); return n.length >= 2 && script.includes(n); })
        .map((s) => s.id);
      const nextActive = (state.activeSceneIds?.length || 0) > 0
        ? [...state.activeSceneIds, newId]
        : [...(hasParseData ? fallbackIds : []), newId];
      set({ scenes: [...state.scenes, copy], activeSceneIds: nextActive });
      const { currentProjectId: pid, currentEpisodeNumber: epNum } = get();
      if (pid && pid !== 'default') {
        persistWorkflowState(pid, epNum ?? 1);
      }
      message.success(`已复制场景为「${newName}」`);
      return newId;
    },

    duplicateProp: (id) => {
      const state = get();
      const source = (state.props || []).find((p) => p.id === id);
      if (!source) return null;
      const newName = buildDuplicateName(source.name, (state.props || []).map((p) => p.name));
      const newId = crypto.randomUUID();
      const copy: Prop = {
        id: newId,
        name: newName,
        description: source.description,
        imagePrompt: source.imagePrompt,
        model: source.model,
      };
      // 道具回退公式照抄 filterEpisodeProps 三分支：script 非空按名称匹配（≥2字），script 空返回全部
      const script = state.script || '';
      const fallbackIds = script.trim()
        ? (state.props || []).filter((p) => { const n = (p.name || '').trim(); return n.length >= 2 && script.includes(n); }).map((p) => p.id)
        : (state.props || []).map((p) => p.id);
      const nextActive = (state.activePropIds?.length || 0) > 0
        ? [...(state.activePropIds || []), newId]
        : [...fallbackIds, newId];
      set({ props: [...(state.props || []), copy], activePropIds: nextActive });
      const { currentProjectId: pid, currentEpisodeNumber: epNum } = get();
      if (pid && pid !== 'default') {
        persistWorkflowState(pid, epNum ?? 1);
      }
      message.success(`已复制道具为「${newName}」`);
      return newId;
    },

    updateEra: (updates) => {
      set((state) => ({
        era: state.era ? { ...state.era, ...updates } : null,
      }));
    },

    addAudioAsset: (asset) => {
      set((state) => ({
        audioAssets: [...state.audioAssets, asset],
      }));
      const { currentProjectId: pid, currentEpisodeNumber: epNum } = get();
      if (pid && pid !== 'default') {
        persistWorkflowState(pid, epNum ?? 1);
      }
    },

    removeAudioAsset: (id) => {
      set((state) => ({
        audioAssets: state.audioAssets.filter((a) => a.id !== id),
      }));
      const { currentProjectId: pid, currentEpisodeNumber: epNum } = get();
      if (pid && pid !== 'default') {
        persistWorkflowState(pid, epNum ?? 1);
      }
    },

    setAudioAssets: (assets) => set({ audioAssets: assets }),

    setMusicPrompts: (data) => {
      // 局部更新语义：只覆盖传入的字段，避免「存基调」把「音乐参数」清掉
      // ★归属安全（2026-11-23）：外来归属时绝不「重新盖章」——
      //   规则与判定见 workflowStore.ownership.ts 的 resolveMusicPromptsWrite。
      set((state) => {
        const currentProjectId = get().currentProjectId;
        const { next, action } = resolveMusicPromptsWrite(
          state.musicPrompts,
          data,
          currentProjectId,
        );
        const prevOwner = (state.musicPrompts as any)?.projectId;
        if (action === 'drop-items') {
          console.warn(
            `[setMusicPrompts] 音乐提示词归属项目 ${prevOwner}，当前项目 ${currentProjectId}，本次为残留搬运，已丢弃 items`,
          );
        } else if (action === 'takeover') {
          console.warn(
            `[setMusicPrompts] 音乐提示词原归属项目 ${prevOwner}，当前项目 ${currentProjectId}，本次为整份替换，已接管归属`,
          );
        }
        return { musicPrompts: next };
      });
      // 与 addAudioAsset 同例：立即落本地缓存（不等防抖窗口），云端保存由 store 订阅触发
      const { currentProjectId: pid, currentEpisodeNumber: epNum } = get();
      if (pid && pid !== 'default') {
        persistWorkflowState(pid, epNum ?? 1);
      }
    },

    updateMusicPrompt: (id, patch) => {
      // ★残留归属（2026-11-23）：单条更新是在**内存现有 items** 上打补丁，
      //   若这些 items 属于别的项目，就绝不能把它们盖章成当前项目 ⇒ 整条写入拒绝。
      const currentProjectId = get().currentProjectId;
      const prevOwner = (get().musicPrompts as any)?.projectId;
      if (isForeignMusicPrompts(prevOwner, currentProjectId)) {
        console.warn(
          `[updateMusicPrompt] 音乐提示词归属项目 ${prevOwner}，当前项目 ${currentProjectId}，本次更新已忽略`,
        );
        message.warning('音乐提示词归属异常（残留自其他项目），本次修改未保存，请刷新页面后重试');
        return;
      }
      set((state) => {
        const items = [...(state.musicPrompts?.items || [])];
        const idx = items.findIndex((i) => i.id === id);
        if (idx >= 0) {
          items[idx] = { ...items[idx], ...patch, updatedAt: Date.now() };
        } else {
          items.push({ id, prompt: patch.prompt || '', updatedAt: Date.now(), ...patch });
        }
        return {
          musicPrompts: {
            ...state.musicPrompts,
            items,
            projectId: currentProjectId || undefined,
          },
        };
      });
      const { currentProjectId: pid, currentEpisodeNumber: epNum } = get();
      if (pid && pid !== 'default') {
        persistWorkflowState(pid, epNum ?? 1);
      }
    },

    bumpImageComplianceVersion: () => set((s) => ({ imageComplianceVersion: s.imageComplianceVersion + 1 })),

    setCurrentStep: (step) => set((state) => ({ currentStep: Math.max(state.currentStep, step) })),

    // [Step5] 合并当前分集已生成的片段视频（FFmpeg 后端拼接）
    composeEpisodeVideos: async () => {
      const { episodes, currentProjectId, currentEpisodeNumber } = get();
      // 与 step4 一致：过滤软删除片段，视频 URL 回退历史记录
      const segments = (episodes || [])
        .filter((ep) => !ep.deleted)
        .map((ep) => getEpisodeVideoUrl(ep))
        .filter(Boolean);
      if (segments.length === 0) {
        message.warning('请先在第4步生成至少一个片段视频');
        return;
      }
      set({ isComposing: true });
      try {
        // 动态导入避免与 episodeApi 的循环依赖
        const { composeEpisodeVideosApi } = await import('../api/episodeApi');
        const res = await composeEpisodeVideosApi(
          segments.map((videoUrl) => ({ videoUrl })),
          currentProjectId || undefined,
        );
        if (res.success && res.data?.videoUrl) {
          set({ composedVideoUrl: res.data.videoUrl });
          message.success('片段视频合并完成！');
          // 触发本地持久化（后端保存随统一保存流程）
          if (currentProjectId && currentProjectId !== 'default') {
            persistWorkflowState(currentProjectId, currentEpisodeNumber ?? 1);
          }
        } else {
          message.error(res.message || '视频合并失败');
        }
      } catch (e) {
        message.error('视频合并失败：' + (e instanceof Error ? e.message : '未知错误'));
      } finally {
        set({ isComposing: false });
      }
    },

    // clearStore: 退出项目上下文时重置 store
    // 清除所有分集级数据、上下文标识和加载状态。
    // 注意：虽然 era/relationshipNetwork 属于项目级，但此函数在退出项目时调用，
    // 下次进入新项目时会从后端重新加载，因此一并清空是安全的。
    // 模型列表（textModels/imageModels/videoModels）和 preview 开关不清除（全局配置性质）。
    clearStore: () => {
      saveGuard.clearSnapshot();
      set({
        currentProjectId: '',
        currentEpisodeNumber: 1,
        currentStep: 0,
        topic: '',
        script: '',
        summary: '',
        previousEpisodeScript: '',
        previousEpisodeSummary: '',
        previousEpisodeFragments: [],
        episodes: [],
        episodesClearRequest: false,
        episodeDataOwner: 0,
        episodeMaxDuration: 15,
        isEnding: false,
        isSimplifiedMode: false,
        creationMode: 'drama',
        activeCharacterIds: [],
        activeSceneIds: [],
        activePropIds: [],
        composedVideoUrl: '',
        isComposing: false,
        characters: [],
        scenes: [],
        props: [],
        isGeneratingScript: false,
        isParsingScript: false,
        isReviewingScript: false,
        isReviewingAssets: false,
        isReviewingEpisodes: false,
        isGeneratingEpisodes: false,
      });
    },

    resetLoadingStates: () =>
      set({
        isGeneratingScript: false,
        isParsingScript: false,
        isReviewingScript: false,
        isReviewingAssets: false,
        isReviewingEpisodes: false,
        isGeneratingEpisodes: false,
        characters: (get().characters ?? []).map(c => ({
          ...c,
          isGeneratingAvatar: false,
          isGeneratingViews: false,
        })),
        scenes: (get().scenes ?? []).map(s => ({
          ...s,
          isGenerating: false,
        })),
        props: (get().props ?? []).map(p => ({
          ...p,
          isGenerating: false,
        })),
        episodes: (get().episodes ?? []).map(e => ({
          ...e,
          isGenerating: false,
        })),
        isSimplifiedMode: get().isSimplifiedMode,
      }),

    // 步骤1重新生成后，清空步骤2、3、4的数据
    // 注意：era/relationshipNetwork 是项目级字段，不应被步骤重置清除
    resetAfterStep1: () => {
      saveGuard.markReset();
      saveGuard.clearSnapshot();
      set({
        characters: [],
        scenes: [],
        props: [],
        episodes: [],
        // 主动清空：本次保存允许把该集片段真正清掉（后端默认按 keep 处理空数组）
        episodesClearRequest: true,
        activeCharacterIds: [],
        activeSceneIds: [],
        activePropIds: [],
        composedVideoUrl: '',
      });
    },

    // ⚠️ 「重新分解剧本」的清空意图由 `parseScript({ replace: true })` 置位
    //   （2026-11-21 复审 R10：原 resetAfterStep2/resetAfterStep3 是**死代码**——
    //    全仓无调用方，却是唯一会把 episodesClearRequest 置 true 的「重新解析后」钩子，
    //    导致维护者误以为「重新分解会清服务端片段」已生效，实际不生效）。
    //   ⇒ 这里删除，避免再被误接；新的置位点在 parseScript 入口（含失败复位）。

    ...createScriptSlice(set, get),
    ...createCharacterSlice(set, get),
    ...createSceneSlice(set, get),
    ...createPropSlice(set, get),
    ...createEpisodeSlice(set, get),
    ...createFrameSlice(set, get),
    ...createBatchSlice(set, get),
    ...createModelSlice(set, get),
    ...createEpisodeSlice(set, get),
    ...createBatchVideoQueueSlice(set, get),
  };
});

// ========== 重新导出，保持向后兼容 ==========
// 同步函数
export {
  persistWorkflowState,
  saveToServer,
  saveProjectData,
  saveCharacterSceneAssets,
  saveEpisodeData as saveEpisodeDataToServer,
  saveDramaEpisodeToServer,
  ensureDramaEpisode,
  loadDramaEpisodeFromServer,
  loadAllEpisodesFromServer,
  cancelDebouncedSave,
  getUnsavedChanges,
  setSaveConflictCallback,
  flush as flushSave,
} from './workflowStore.sync';

// 加载函数
export {
  loadWorkflowFromServer,
  type WorkflowLoadResult,
} from './workflowStore.sync.load';

// 存储函数
export {
  saveProjectAssetsToStorage,
  loadProjectAssetsFromStorage,
  saveScriptToStorage,
  loadScriptFromStorage,
  saveEpisodeDataToStorage,
  loadEpisodeDataFromStorage,
  loadWorkflowFromCache,
  extractProjectData,
  extractEpisodeData,
  stripBase64Fields,
  PROJECT_DATA_FIELDS,
  EPISODE_DATA_FIELDS,
  SCRIPT_ASSET_FIELDS,
} from './workflowStore.storage';

// 类型
export type { BatchSliceActions } from './workflowStore.batch';
export type { BatchVideoQueueSliceActions, BatchVideoQueue } from './workflowStore.batchVideoQueue';
export type { ModelSliceActions } from './workflowStore.model';

/**
 * 获取当前项目ID（唯一状态源：store）
 */
export function getCurrentProjectId(state?: WorkflowState): string | undefined {
  return (state || useWorkflowStore.getState()).currentProjectId;
}

/**
 * 获取当前分集序号（唯一状态源：store）
 */
export function getCurrentEpisodeNumber(state?: WorkflowState): number {
  return (state || useWorkflowStore.getState()).currentEpisodeNumber ?? 1;
}
