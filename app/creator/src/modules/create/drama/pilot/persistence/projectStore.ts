import { create } from 'zustand'
import type { Character, CharacterImage, Scene, Prop, Episode, Era, ModelInfo } from '@/modules/create/drama/pilot/contracts/types'
import {
  createProjectApi,
  createDramaEpisodeApi,
  saveProjectDataApi,
  bulkSaveProjectAssetsApi,
  saveProjectAssetApi,
  saveDramaEpisodeDataApi,
  resolveImageAssetsApi,
  getProjectDataApi,
  listProjectAssetsApi,
  listDramaEpisodesApi,
  getDramaEpisodeDataApi,
} from '@/modules/create/drama/pilot/api/projectApi'
import { getModelsApi } from '@/modules/create/drama/pilot/api/modelApi'
import { getAgentTypesApi } from '@/modules/create/drama/pilot/api/scriptApi'
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore'
import { registerModelTimeouts } from '@/shared/utils/modelTimeout'
import { userStorage } from '@/shared/utils/userScopedStorage'
import type { EpisodeOutline } from '@/modules/create/drama/workflow/utils/episodeOutline'

/** 画风预设（agent-types.json）模块级缓存：预设在会话内不变，避免每次载项目重复拉取 */
let agentTypesCache: Promise<any[]> | null = null

function fetchAgentTypesCached(): Promise<any[]> {
  if (!agentTypesCache) {
    agentTypesCache = getAgentTypesApi()
      .then((res) => ((res?.data?.items ?? []) as any[]))
      .catch((e) => {
        agentTypesCache = null
        console.warn('[pilot] 画风预设拉取失败，跳过提示词自愈:', e)
        return [] as any[]
      })
  }
  return agentTypesCache
}

/**
 * 画风/子风格提示词漂移自愈（2026-11-14，与 creator workflowStore.sync.load 同逻辑）。
 *
 * 画风 hint 的唯一真源是后端预设（agent-types.json），项目里存的是历史副本。
 * 预设升级后（如条漫韩漫 2D→三渲二 3D），旧副本仍会被追加到提示词末尾——
 * 尾部权重最高，会与新画风契约正面打架，出片仍是旧画风。
 * 按 id 用最新预设覆盖内存副本（只改内存，下次落库自然带上新值）。
 */
async function refreshStyleHintsFromPreset(pdata: Record<string, any>): Promise<void> {
  try {
    const agentType = pdata?.agentType
    const artStyle = pdata?.artStyle
    const subStyle = pdata?.subStyle
    if (!agentType || (!artStyle && !subStyle)) return
    const items = await fetchAgentTypesCached()
    if (!items.length) return
    const current = items.find((t: any) => t.id === agentType)
    if (!current) return
    if (artStyle) {
      const art = (current.artStyles ?? []).find((a: any) => a.id === artStyle)
      if (art?.promptHint && art.promptHint !== pdata.artStylePromptHint) {
        console.log(`[pilot] 画风提示词自愈: ${artStyle} 按最新预设刷新`)
        pdata.artStylePromptHint = art.promptHint
      }
    }
    if (subStyle) {
      const sub = (current.subStyles ?? []).find((s: any) => s.id === subStyle)
      if (sub?.promptHint && sub.promptHint !== pdata.subStyleHint) {
        console.log(`[pilot] 子风格提示词自愈: ${subStyle} 按最新预设刷新`)
        pdata.subStyleHint = sub.promptHint
      }
    }
  } catch (e) {
    console.warn('[pilot] 画风提示词自愈失败（保留项目内原值）:', e)
  }
}

/**
 * 本地持久化 key 裸名（按项目隔离，pilot 自管理，与 creator 的 localStorage 无耦合）。
 * 登录隔离（2026-11-26）：**不再裸读写 localStorage**——一律经下面三个辅助函数走
 * userStorage（自动注入当前用户前缀 sl_u{uid}_），否则同浏览器换账号后
 * 「当前 pilot 项目」指针串号：新用户打开 pilot 会自动连上一个用户的最近项目。
 */
const LS_PROJECT = 'pilot_current_project'

/** 读当前用户的 pilot 会话指针（刷新恢复用；未登录回落 guest 前缀） */
export function readPilotSession(): string | null {
  return userStorage.getItem(LS_PROJECT)
}
/** 写当前用户的 pilot 会话指针 */
export function writePilotSession(value: string): void {
  userStorage.setItem(LS_PROJECT, value)
}
/** 删当前用户的 pilot 会话指针 */
export function removePilotSession(): void {
  userStorage.removeItem(LS_PROJECT)
}

export type CreationMode = 'drama' | 'story' | 'mood'

interface PilotState {
  // ===== 会话（首页 vs 向导） =====
  /** true=进入创作向导；false=项目列表首页 */
  sessionOpen: boolean
  /** true=分集选择页（项目已载入、尚未选分集）；与 sessionOpen 互斥 */
  episodeSelectOpen: boolean
  /** 分集行列表（分集选择页展示用：episode_number/title/status…） */
  episodeRows: any[]
  // ===== 项目标识（步骤0） =====
  projectId: string | null
  projectName: string
  /** 分集号 → creator_drama_episodes.id（与 creator 的 episodeIdMap 同语义） */
  episodeIdMap: Record<number, string>
  currentEpisodeNumber: number
  /** 分集数据乐观锁版本（saveDramaEpisodeData 409 重试用） */
  episodeDataVersion: number | null

  // ===== 选项（步骤1-3） =====
  creationMode: CreationMode
  genre: string
  agentType: string
  subStyle: string
  subStyleHint: string
  artStyle: string
  artStylePromptHint: string
  /**
   * 画风按**素材子分类**派生的系统提示词（4 组互不干扰的独立提示词）。
   *
   * 键为子分类 id：avatar（头像）/ portrait（形象照多视图）/ scene（场景）/ prop（道具）。
   * 与 artStylePromptHint 的分工：后者是画风**通用**风格词（单画风语义，参与后端
   * 渲染方式判定，语义不可变）；本字段承载各子分类的着重点与硬约束，不参与判定。
   *
   * ⚠️ 内存态，**不入库**（PROJECT_DATA_FIELDS 白名单不含它）：项目数据是整列全量替换，
   * 白名单与保存/导入导出任一处不一致就会把字段清空；派生值可随时按
   * agentType+artStyle 重新拉取，落库反而引入"漏一处就静默清空"的风险。
   */
  artStyleSystemPrompts: Record<string, string>
  skills: string[]
  textModel: string
  imageModel: string
  videoModel: string
  episodeMaxDuration: number
  aspectRatio: string
  /**
   * 场景/时代/音色图片模型（项目级，creator 侧选定）。
   * pilot 不生成这些图，但**必须原样保存**——项目数据是整列全量替换，
   * 漏写会被清空 ⇒ PC 侧选好的模型退回默认 ⇒ 出片画风/音色漂移。
   */
  sceneModel: string
  eraModel: string
  voiceModel: string
  /** 音频资产（项目级）：同上，只透传不管理 */
  audioAssets: any[]
  /** 模型注册表（GET /models 缓存；能力门控唯一事实源） */
  models: { text: ModelInfo[]; image: ModelInfo[]; video: ModelInfo[]; voice: ModelInfo[] }
  setModels: (models: PilotState['models']) => void
  /** 模型注册表懒加载：任一非空则跳过；加载后为空的模型字段补「recommended 优先否则第一项」默认值 */
  ensureModelsLoaded: () => Promise<void>

  // ===== 剧本（步骤4-5） =====
  topic: string
  script: string
  summary: string
  /** 当前集视图：本集 active 的角色/场景/道具（步骤5-8 的操作对象） */
  characters: Character[]
  scenes: Scene[]
  props: Prop[]
  /** 项目级资产池：跨集全部角色/场景/道具（episode_number=0 行全集；保存时以视图按 id 覆盖合并） */
  assetPool: { characters: Character[]; scenes: Scene[]; props: Prop[] }
  era: Era | null
  relationshipNetwork: unknown
  /**
   * 分集叙事纲要（剧本分解产出的事件分桶）。
   * 注入片段分解提示词 = 事件密度防火墙（防提前表演未来情节）——
   * pilot 此前直接丢弃 ⇒ 防火墙在 pilot 端完全失效。
   */
  episodeOutlines: EpisodeOutline[]

  /**
   * 上一集衔接上下文（分集级，creator 侧写入、pilot 只透传）。
   * 续集生成靠它承接（人物年龄桶 / 伏笔），漏写会被清空 ⇒ 跨集衔接断链。
   */
  previousEpisodeScript: string
  previousEpisodeSummary: string
  previousEpisodeFragments: Array<{ title: string; description: string }>
  /** 简化模式（第 2 集起 creator 置 true）：只透传不管理 */
  isSimplifiedMode: boolean

  // ===== 片段（步骤11-12） =====
  episodes: Episode[]
  composedVideoUrl: string

  // ===== 向导进度 =====
  currentStep: number
  /** 已完成的最大步骤（步骤锁定用） */
  maxReachedStep: number

  // ===== actions =====
  /** 首页「新增项目」：清空工作态并进入向导步骤0（项目创建在向导内完成） */
  openNewProject: () => void
  /** 首页「继续创作」：加载项目级数据（选项/角色场景道具/分集列表），进入分集选择页 */
  loadProject: (projectId: string, name: string) => Promise<void>
  /** 选择分集：载入该集数据（topic/script/summary/片段/合成视频）并进入向导 */
  selectEpisode: (episodeNumber: number) => Promise<void>
  /** 新增分集（最大集号+1）并直接进入该集创作 */
  createEpisode: () => Promise<void>
  /** 返回分集选择页（离开向导，保留项目级数据；当前集数据 best-effort 落库） */
  backToEpisodes: () => Promise<void>
  /** 返回项目列表首页：清空全部工作态 */
  resetSession: () => void
  createProject: (name: string) => Promise<void>
  setOption: <K extends keyof PilotState>(key: K, value: PilotState[K]) => void
  /**
   * 拉取画风素材子分类系统提示词（头像/形象照多视图/场景/道具 4 组）。
   * 派生逻辑单源在后端（pilot 与 creator 共用同一端点）。
   */
  refreshArtStyleSystemPrompts: () => Promise<void>
  setScriptResult: (script: string, summary: string) => void
  setParseResult: (r: { characters: Character[]; scenes: Scene[]; props: Prop[]; era: Era | null; relationshipNetwork: unknown; episodeOutlines?: EpisodeOutline[] }) => void
  setEpisodes: (episodes: Episode[]) => void
  gotoStep: (step: number) => void
  markStepDone: (step: number) => void
  /** 按步骤号落库对应数据（下一步前的及时保存；步骤与保存动作的映射唯一事实源） */
  persistForStep: (step: number) => Promise<void>
  /** 下一步统一入口：先落库当前步骤数据 → markStepDone → gotoStep+1（步骤门控由此保证） */
  nextStep: () => Promise<void>
  /** 保存项目全局数据（PROJECT_DATA_FIELDS 白名单，先读合并语义由后端全量替换——pilot 是唯一写者，直接整体写） */
  saveProjectData: () => Promise<void>
  /** 权威保存角色/场景/道具（assets/bulk 完整列表 + idRemap 回写） */
  saveAssets: () => Promise<void>
  /** 保存分集数据（episodes 片段数组等，乐观锁重试）
   *  @param opts.clearEpisodes 显式清空该集片段（后端语义：episodes 空数组=保留，
   *         必须带 data.episodesIntent='clear' 才会真删，见 updates/2026-11-15-第1集片段被空数组保存物理删除-根治.md） */
  saveEpisodeData: (opts?: { clearEpisodes?: boolean }) => Promise<void>
  /** 保存剧本资产行（category='script', episode_number=当前集） */
  saveScriptAsset: () => Promise<void>
  /** 还原图片 URL（assetId → 可访问 URL），写回各实体 */
  hydrateImageUrls: () => Promise<void>
}

/** PROJECT_DATA_FIELDS 白名单（与 creator workflowStore.storage.ts:25-30 一致） */
const PROJECT_DATA_FIELDS = [
  'agentType', 'artStyle', 'artStylePromptHint', 'subStyle', 'subStyleHint', 'skills', 'genre', 'creationMode',
  'textModel', 'imageModel', 'videoModel', 'episodeMaxDuration', 'audioAssets',
  'sceneModel', 'eraModel', 'voiceModel', 'era', 'relationshipNetwork',
] as const

/** EPISODE_DATA_FIELDS 白名单（与 creator workflowStore.storage.ts:40-43 一致） */
const EPISODE_DATA_FIELDS = [
  'currentStep', 'topic', 'previousEpisodeScript', 'previousEpisodeSummary', 'previousEpisodeFragments', 'summary', 'isEnding',
  'episodes', 'isSimplifiedMode', 'activeCharacterIds', 'activeSceneIds', 'activePropIds', 'composedVideoUrl',
] as const

/** 剥离图片 URL 的角色行（持久化只存 assetId；来源：creator workflowStore.storage.ts stripCharacterImageUrls） */
type CharacterImageItem = NonNullable<Character['avatarImages']>[number]
function stripCharacterForSave(c: Character): Character {
  const strip = (imgs?: Character['avatarImages']) =>
    imgs?.map((img) => {
      const { imageUrl: _omit, ...rest } = img
      return rest as CharacterImageItem
    })
  return { ...c, avatarImages: strip(c.avatarImages), multiViewImages: strip(c.multiViewImages), fullBodyImages: strip(c.fullBodyImages) }
}

/**
 * 角色图片入库前处理（2026-11-16 改口径：保留全部候选）。
 *
 * 旧口径是「每类只留最后一张 + currentAvatarIndex=0」——那会把**头像投票候选清空**：
 * 步骤 6 生成多张候选后，用户在 pilot 页面点选某一张（currentAvatarIndex），
 * 但下次载入项目时只剩最后一张 ⇒ 用户选中的头像与投票状态一起消失，
 * 「生成候选 → 用户确认采用」这条链路直接断掉。
 *
 * 现在与 creator 对齐（`workflowStore.storage.ts` 同款）：**候选全留**，
 * 只把 currentAvatarIndex 夹到合法范围（指向越界时归 0）。
 */
function trimCharacterImages(c: Character): Character {
  const avatarCount = c.avatarImages?.length ?? 0
  const currentAvatarIndex = avatarCount > 0 && (c.currentAvatarIndex ?? 0) < avatarCount
    ? (c.currentAvatarIndex ?? 0)
    : 0
  return {
    ...c,
    currentAvatarIndex,
  }
}

/** 根据已加载数据推断已完成步骤（断点续作：回到第一个未完成步骤） */
function deriveProgress(s: Pick<PilotState, 'script' | 'characters' | 'scenes' | 'props' | 'episodes' | 'composedVideoUrl'>) {
  const step4 = !!s.script
  const step5 = s.characters.length > 0 && s.scenes.length > 0
  const step6 = s.characters.length > 0 && s.characters.every((c) => (c.fullBodyImages ?? []).length > 0)
  const step7 = s.scenes.every((sc) => (sc.imageAssetIds ?? []).length > 0)
  const step8 = s.props.every((p) => (p.imageAssetIds ?? []).length > 0)
  const step11 = s.episodes.length > 0
  const step12 = !!s.composedVideoUrl || (s.episodes.length > 0 && s.episodes.every((e) => !!e.generatedVideoUrl))
  const done: Record<number, boolean> = {
    1: true, 2: true, 3: true, // 选项类总有默认值
    4: step4, 5: step5, 6: step6, 7: step7, 8: step8,
    9: step5, 10: step5, // 关系网/故事背景随分解确认
    11: step11, 12: step12,
    13: step12, // 合并预览（纯 UI 连看步）：片段视频齐了即可进入，无独立数据产物
  }
  let maxReached = 0
  for (let i = 1; i <= 13; i++) if (done[i]) maxReached = i
  const next = Math.min(maxReached + 1, 13)
  return { maxReached, next }
}

export const usePilotStore = create<PilotState>((set, get) => ({
  sessionOpen: false,
  episodeSelectOpen: false,
  episodeRows: [],
  projectId: null,
  projectName: '',
  episodeIdMap: {},
  currentEpisodeNumber: 1,
  episodeDataVersion: null,

  creationMode: 'drama',
  genre: '',
  agentType: 'realism',
  subStyle: '',
  subStyleHint: '',
  artStyle: '',
  artStylePromptHint: '',
  artStyleSystemPrompts: {},
  skills: ['character', 'scene', 'dialogue', 'plot'],
  textModel: '',
  imageModel: '',
  videoModel: '',
  episodeMaxDuration: 15,
  aspectRatio: '9:16',
  sceneModel: '',
  eraModel: '',
  voiceModel: '',
  audioAssets: [],
  models: { text: [], image: [], video: [], voice: [] },
  setModels: (models) => set({ models }),

  /** 模型注册表懒加载（新建/载入项目两条入口共用；避免重复请求） */
  ensureModelsLoaded: async () => {
    const s = get()
    if (s.models.text.length > 0 || s.models.image.length > 0 || s.models.video.length > 0) return
    console.log('[pilot] 拉取模型注册表')
    const res = await getModelsApi()
    const all = res.data?.models ?? []
    // 登记模型级请求超时预算（慢速模型如本机 oMLX 推理不会被默认超时掐断）
    registerModelTimeouts(all.map((m) => ({ id: m.id, requestTimeoutMs: m.requestTimeoutMs })))
    const models = {
      text: all.filter((m) => m.type === 'text' && m.enabled !== false),
      image: all.filter((m) => m.type === 'image' && m.enabled !== false),
      video: all.filter((m) => m.type === 'video' && m.enabled !== false),
      voice: all.filter((m) => m.type === 'voice' && m.enabled !== false),
    }
    set({ models })
    // 注册模型显示名到任务队列共享 store —— 任务面板的模型标签据此显示可区分变体的短名
    // （如「参考生视频 优化版」）；不注册则只显示原始 id，与 PC 面板不一致（2026-11-07 对齐）
    useTaskQueueStore.getState().registerModelNames([
      ...models.text,
      ...models.image,
      ...models.video,
      ...models.voice,
    ])
    // 模型字段为空（新项目/老项目未存过）时补默认：recommended 优先否则第一项
    const pickDefault = (list: ModelInfo[]) => (list.find((m) => m.recommended) ?? list[0])?.id ?? ''
    const patch: Partial<PilotState> = {}
    if (!get().textModel && models.text.length) patch.textModel = pickDefault(models.text)
    if (!get().imageModel && models.image.length) patch.imageModel = pickDefault(models.image)
    if (!get().videoModel && models.video.length) patch.videoModel = pickDefault(models.video)
    if (Object.keys(patch).length > 0) set(patch)
    console.log('[pilot] 模型注册表加载完成, text:', models.text.length, 'image:', models.image.length, 'video:', models.video.length, 'voice:', models.voice.length, '默认模型补全:', Object.keys(patch).join(',') || '无')
  },

  topic: '',
  script: '',
  summary: '',
  characters: [],
  scenes: [],
  props: [],
  assetPool: { characters: [], scenes: [], props: [] },
  era: null,
  relationshipNetwork: null,
  episodeOutlines: [],
  previousEpisodeScript: '',
  previousEpisodeSummary: '',
  previousEpisodeFragments: [],
  isSimplifiedMode: false,

  episodes: [],
  composedVideoUrl: '',

  currentStep: 0,
  maxReachedStep: 0,

  /** 首页「新增项目」：清空工作态并进入向导步骤0（项目创建在向导内完成） */
  openNewProject: () => {
    removePilotSession()
    set({
      sessionOpen: true, episodeSelectOpen: false, episodeRows: [],
      projectId: null, projectName: '', episodeIdMap: {}, currentEpisodeNumber: 1, episodeDataVersion: null,
      topic: '', script: '', summary: '', characters: [], scenes: [], props: [],
      assetPool: { characters: [], scenes: [], props: [] },
      era: null, relationshipNetwork: null, episodeOutlines: [],
      previousEpisodeScript: '', previousEpisodeSummary: '', previousEpisodeFragments: [],
      isSimplifiedMode: false,
      episodes: [], composedVideoUrl: '',
      currentStep: 0, maxReachedStep: 0,
    })
    console.log('[pilot] 新增项目：进入向导步骤0')
  },

  loadProject: async (projectId, name) => {
    console.log('[pilot] 加载项目:', projectId, name)
    // 1) 项目全局数据（风格三要素/era/relationshipNetwork/模型配置）
    // 注意：后端返回 data={projectData:{data:{...}},episodes:[...]}（creator workflowStore.sync.load.ts 同口径），
    // 真正的字段集合在 projectData.data 里，直接取 dataRes.data 会得到 undefined 全部回默认
    const dataRes = await getProjectDataApi(projectId, 'drama')
    const pdata = (dataRes.data?.projectData?.data ?? dataRes.data ?? {}) as Record<string, any>
    // 画风/子风格 hint 以预设为唯一真源自愈（预设升级后项目里的旧副本会与新契约打架）
    await refreshStyleHintsFromPreset(pdata)
    // 2) 角色/场景/道具资产行（项目级共享，episode_number=0；a.data 即实体 JSON）
    const assetsRes = await listProjectAssetsApi(projectId, 'character,scene,prop')
    const rows = (assetsRes.data ?? []) as any[]
    const byOrder = (a: any, b: any) => (a?.data?.orderIndex ?? 0) - (b?.data?.orderIndex ?? 0)
    // 角色图片只留最新一张（不要历史累积），入池即裁剪
    const poolCharacters = rows.filter((r) => r.category === 'character').sort(byOrder).map((r) => trimCharacterImages(r.data as Character))
    const poolScenes = rows.filter((r) => r.category === 'scene').sort(byOrder).map((r) => r.data as Scene)
    const poolProps = rows.filter((r) => r.category === 'prop').sort(byOrder).map((r) => r.data as Prop)
    // 3) 分集列表（选择页展示 + episodeIdMap）
    const epListRes = await listDramaEpisodesApi(projectId)
    const episodeRows = (epListRes.data ?? []) as any[]
    const episodeIdMap: Record<number, string> = {}
    for (const r of episodeRows) if (r.episode_number != null && r.id) episodeIdMap[r.episode_number] = r.id
    // 集数据不在此加载：进入分集选择页，由 selectEpisode 按集载入（topic/script/summary/片段/合成视频）
    set({
      sessionOpen: false, episodeSelectOpen: true, episodeRows,
      projectId, projectName: name, episodeIdMap, currentEpisodeNumber: 1, episodeDataVersion: null,
      creationMode: pdata.creationMode ?? 'drama',
      genre: pdata.genre ?? '', agentType: pdata.agentType ?? 'realism',
      subStyle: pdata.subStyle ?? '', subStyleHint: pdata.subStyleHint ?? '',
      artStyle: pdata.artStyle ?? '', artStylePromptHint: pdata.artStylePromptHint ?? '',
      skills: pdata.skills ?? ['character', 'scene', 'dialogue', 'plot'],
      textModel: pdata.textModel ?? '', imageModel: pdata.imageModel ?? '', videoModel: pdata.videoModel ?? '',
      episodeMaxDuration: pdata.episodeMaxDuration ?? 15,
      // 场景/时代/音色模型与音频资产：pilot 不生成，但项目数据是整列全量替换，
      // 漏载=保存时清空 PC 侧已选好的模型 ⇒ 出片画风/音色漂移（2026-11-15 补齐）
      sceneModel: pdata.sceneModel ?? '', eraModel: pdata.eraModel ?? '', voiceModel: pdata.voiceModel ?? '',
      audioAssets: Array.isArray(pdata.audioAssets) ? pdata.audioAssets : [],
      era: pdata.era ?? null, relationshipNetwork: pdata.relationshipNetwork ?? null,
      topic: '', script: '', summary: '', episodes: [], composedVideoUrl: '',
      characters: [], scenes: [], props: [],
      assetPool: { characters: poolCharacters, scenes: poolScenes, props: poolProps },
      currentStep: 0, maxReachedStep: 0,
    })
    // 4) 模型注册表（图片 URL 还原推迟到 selectEpisode：按集过滤后再解析本集资产）
    await get().ensureModelsLoaded()
    writePilotSession(JSON.stringify({ projectId, projectName: name, episodeIdMap }))
    const countImgs = (list: { imageUrls?: string[]; fullBodyImages?: unknown[]; avatarImages?: unknown[] }[]) =>
      list.filter((x) => (x.imageUrls?.length ?? x.fullBodyImages?.length ?? x.avatarImages?.length ?? 0) > 0).length
    console.log('[pilot] 项目基载完成, 进入分集选择页, 分集数:', episodeRows.length,
      `资产池 角色${poolCharacters.length}(有图${countImgs(poolCharacters)})/场景${poolScenes.length}(有图${countImgs(poolScenes)})/道具${poolProps.length}(有图${countImgs(poolProps)})`)
  },

  /** 选择分集：载入该集数据（分集行数据 + 该集最新剧本行）并进入向导断点 */
  selectEpisode: async (episodeNumber) => {
    const s = get()
    const episodeId = s.episodeIdMap[episodeNumber]
    if (!episodeId) throw new Error(`分集 ${episodeNumber} 不存在`)
    console.log('[pilot] 选择分集:', episodeNumber)
    // 1) 分集行数据（topic/summary/episodes/composedVideoUrl + 乐观锁版本）
    const epDataRes = await getDramaEpisodeDataApi(episodeId)
    const epRow = (epDataRes.data ?? {}) as Record<string, any>
    const edata = (epRow.episodeData?.data ?? {}) as Record<string, any>
    // 2) 该集剧本行（每次保存新增一行，按创建顺序取最后一行 = 最新剧本）
    const scriptRes = await listProjectAssetsApi(s.projectId!, 'script')
    const scriptRows = ((scriptRes.data ?? []) as any[])
      .filter((r) => r.category === 'script' && (r.episode_number ?? 1) === episodeNumber)
      .sort((a: any, b: any) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')))
    const script = (scriptRows[scriptRows.length - 1]?.data as any)?.script ?? ''
    // 本集视图：仅角色按 activeIds 按集过滤（creator 同语义，空数组=本集无，字段缺失=老数据回退全池）；
    // 场景/道具不按集过滤——creator 步骤3场景/道具库本就是项目级全量陈列
    //（已核实 sync.load.ts 无 activeSceneIds/activePropIds 过滤），且实测该项目第1集 active 场景无图、
    // 全量 63/70 有图，过滤反而什么都看不到
    const pool = get().assetPool
    const inIds = (ids: unknown) => Array.isArray(ids) ? (ids as string[]) : null
    const activeCharIds = inIds(edata.activeCharacterIds)
    const characters = activeCharIds ? pool.characters.filter((c) => activeCharIds.includes(c.id)) : pool.characters
    const scenes = pool.scenes
    const props = pool.props
    set({
      sessionOpen: true, episodeSelectOpen: false,
      currentEpisodeNumber: episodeNumber, episodeDataVersion: epRow.episodeData?.version ?? null,
      topic: edata.topic ?? '', summary: edata.summary ?? '',
      episodes: (edata.episodes ?? []) as Episode[],
      composedVideoUrl: edata.composedVideoUrl ?? '', script,
      characters, scenes, props,
      // 跨集衔接上下文：pilot 只透传（PC 侧写入时 pilot 必须原样带回，否则被整列替换清空 ⇒ 续集衔接断链）
      previousEpisodeScript: edata.previousEpisodeScript ?? '',
      previousEpisodeSummary: edata.previousEpisodeSummary ?? '',
      previousEpisodeFragments: Array.isArray(edata.previousEpisodeFragments) ? edata.previousEpisodeFragments : [],
      isSimplifiedMode: edata.isSimplifiedMode === true,
    })
    // 3) 图片 URL 还原（片段首尾帧等集级资产）
    await get().hydrateImageUrls()
    // 4) 断点推断：回到该集第一个未完成步骤
    const { maxReached, next } = deriveProgress(get())
    set({ currentStep: next, maxReachedStep: maxReached })
    writePilotSession(JSON.stringify({
      projectId: s.projectId, projectName: s.projectName, episodeIdMap: s.episodeIdMap, currentEpisodeNumber: episodeNumber,
    }))
    console.log('[pilot] 分集加载完成, 集:', episodeNumber, '断点: step', next,
      `剧本${script ? '有' : '无'}/片段${(edata.episodes ?? []).length}`,
      `视图 角色${characters.length}(有图${characters.filter((c) => (c.avatarImages?.length ?? 0) > 0).length})/场景${scenes.length}(有图${scenes.filter((sc) => (sc.imageUrls?.length ?? 0) > 0).length})/道具${props.length}(有图${props.filter((pr) => (pr.imageUrls?.length ?? 0) > 0).length})`)
  },

  /** 新增分集（最大集号+1）并直接进入该集创作 */
  createEpisode: async () => {
    const s = get()
    if (!s.projectId) throw new Error('未创建项目')
    // 关键：新分集号必须以后端分集清单为准，不能用本地 episodeIdMap 的最大号。
    // 本地清单可能陈旧（别处新建过分集没同步过来），算出的号会撞上后端已存在的
    // 分集——后端创建接口同号幂等返回旧行，于是「新建」变成打开旧分集、旧数据整份复活。
    let serverIdMap: Record<number, string> = {}
    let serverRows: any[] = []
    try {
      const listRes = await listDramaEpisodesApi(s.projectId)
      serverRows = (listRes.data ?? []) as any[]
      for (const r of serverRows) {
        if (r?.episode_number != null && r?.id) serverIdMap[r.episode_number] = r.id
      }
    } catch (e) {
      console.warn('[pilot] 拉取服务端分集清单失败，回退本地清单:', e)
    }
    const knownNumbers = Object.keys({ ...s.episodeIdMap, ...serverIdMap }).map(Number)
    const nextNumber = Math.max(0, ...knownNumbers) + 1
    console.log('[pilot] 新增分集:', nextNumber, '(本地已知集号:', knownNumbers.join(',') || '无', ')')
    const epRes = await createDramaEpisodeApi({ project_id: s.projectId, episode_number: nextNumber, title: `第${nextNumber}集` })
    const episodeId = (epRes.data as { id: string })?.id
    if (!episodeId) throw new Error('分集创建未返回 episodeId')
    // 清单以服务端为准合并（本地可能有服务端没有的集，保留不丢）
    const episodeIdMap = { ...s.episodeIdMap, ...serverIdMap, [nextNumber]: episodeId }
    const mergedRows = [...s.episodeRows]
    for (const r of serverRows) {
      if (!mergedRows.some((x: any) => x?.id === r?.id)) mergedRows.push(r)
    }
    if (!mergedRows.some((x: any) => x?.id === epRes.data?.id)) mergedRows.push(epRes.data)
    // 去重兜底：后端创建接口同号幂等（极端并发下可能返回已存在的行），
    // 同一 id 出现两次会让分集选择页渲染出重复条目
    const dedupedRows = mergedRows.filter(
      (r, i, arr) => arr.findIndex((x: any) => x?.id === r?.id) === i,
    )
    set({ episodeIdMap, episodeRows: dedupedRows })
    // 广播「新建分集」：同项目在 workflow 页签打开时，其分集 tab 要立刻出现新集
    // （否则该页签仍用旧清单，切集保存时会把新集从缓存抹掉）
    try {
      const ch = new BroadcastChannel(`shotlib-wf-tab-${s.projectId}`)
      ch.postMessage({ type: 'episode-created', id: `pilot-${Date.now()}`, episodeNumber: nextNumber })
      setTimeout(() => { try { ch.close() } catch { /* ignore */ } }, 0)
    } catch { /* BroadcastChannel 不可用时静默降级 */ }
    await get().selectEpisode(nextNumber)
  },

  /** 返回分集选择页：best-effort 落库当前集数据，清空集级工作态（防止与下一集数据混显） */
  backToEpisodes: async () => {
    const s = get()
    if (s.episodeIdMap[s.currentEpisodeNumber]) {
      try {
        await s.saveEpisodeData()
      } catch (e) {
        console.warn('[pilot] 返回分集页前落库失败（不阻断）', e)
      }
    }
    set({
      sessionOpen: false, episodeSelectOpen: true,
      currentEpisodeNumber: 1, episodeDataVersion: null,
      topic: '', script: '', summary: '', episodes: [], composedVideoUrl: '',
      characters: [], scenes: [], props: [],
      currentStep: 0, maxReachedStep: 0,
    })
    console.log('[pilot] 返回分集选择页')
  },

  /** 返回项目列表首页：清空全部工作态 */
  resetSession: () => {
    removePilotSession()
    set({
      sessionOpen: false, episodeSelectOpen: false, episodeRows: [],
      projectId: null, projectName: '', episodeIdMap: {}, currentEpisodeNumber: 1, episodeDataVersion: null,
      topic: '', script: '', summary: '', characters: [], scenes: [], props: [],
      assetPool: { characters: [], scenes: [], props: [] },
      era: null, relationshipNetwork: null, episodeOutlines: [],
      previousEpisodeScript: '', previousEpisodeSummary: '', previousEpisodeFragments: [],
      isSimplifiedMode: false,
      episodes: [], composedVideoUrl: '',
      currentStep: 0, maxReachedStep: 0,
    })
    console.log('[pilot] 返回项目列表')
  },

  /** 步骤0：项目创建三连（projects → drama/episodes → 本地存 episodeIdMap） */
  createProject: async (name) => {
    const id = crypto.randomUUID()
    console.log('[pilot] 创建项目:', name, id)
    await createProjectApi({ id, name, category: 'drama', type: 'script', aspect_ratio: '9:16' })
    const epRes = await createDramaEpisodeApi({ project_id: id, episode_number: 1, title: '第1集' })
    const episodeId = (epRes.data as { id: string })?.id
    if (!episodeId) throw new Error('分集创建未返回 episodeId')
    const episodeIdMap = { 1: episodeId }
    set({ sessionOpen: true, episodeSelectOpen: false, episodeRows: [epRes.data], projectId: id, projectName: name, episodeIdMap })
    writePilotSession(JSON.stringify({ projectId: id, projectName: name, episodeIdMap }))
    console.log('[pilot] 项目创建完成, episodeIdMap:', episodeIdMap)
  },

  setOption: (key, value) => set({ [key]: value } as Partial<PilotState>),

  /**
   * 拉取画风素材子分类系统提示词（4 组互不干扰的独立提示词）。
   *
   * 派生逻辑单源在后端（GET /api/creator/script/art-style-hints）——
   * pilot 与 creator 共用同一端点，避免两端各写一份拼装规则而漂移。
   * 失败/未选画风 ⇒ 落空对象，各链路退化为旧行为（不传该段，提示词逐字节不变）。
   */
  refreshArtStyleSystemPrompts: async () => {
    const { agentType, artStyle } = get()
    if (!agentType || !artStyle) {
      set({ artStyleSystemPrompts: {} })
      return
    }
    try {
      const { getArtStyleHintsApi } = await import('../api/scriptApi')
      const res = await getArtStyleHintsApi(agentType, artStyle)
      const hints = (res?.success && res.data) || {}
      set({ artStyleSystemPrompts: hints })
      console.log(
        `[pilot] 画风素材子分类系统提示词已更新: agentType=${agentType} artStyle=${artStyle} → ` +
          Object.entries(hints).map(([k, v]) => `${k}=${(v as string).length}字`).join(' '),
      )
    } catch (e) {
      console.warn('[pilot] 画风素材子分类系统提示词拉取失败，退化为旧行为:', e)
      set({ artStyleSystemPrompts: {} })
    }
  },

  setScriptResult: (script, summary) => set({ script, summary }),

  // 剧本分解产出并入资产池（跨集共存），同时置为本集视图；本集 activeIds 由 saveEpisodeData 落库
  setParseResult: (r) =>
    set((s) => ({
      assetPool: {
        characters: [...s.assetPool.characters, ...r.characters],
        scenes: [...s.assetPool.scenes, ...r.scenes],
        props: [...s.assetPool.props, ...r.props],
      },
      characters: r.characters, scenes: r.scenes, props: r.props,
      era: r.era, relationshipNetwork: r.relationshipNetwork,
      // 分集纲要（事件分桶）→ 片段分解的「事件密度防火墙」（防提前表演未来情节）
      episodeOutlines: Array.isArray(r.episodeOutlines) ? r.episodeOutlines : [],
    })),

  setEpisodes: (episodes) => set({ episodes }),

  gotoStep: (step) => set({ currentStep: step }),
  markStepDone: (step) => set((s) => ({ maxReachedStep: Math.max(s.maxReachedStep, step) })),

  /**
   * 按步骤号落库（下一步前的及时保存，步骤→保存动作的唯一映射）：
   * - 1/2/3（选项类）/9/10（确认类）：saveProjectData（PROJECT_DATA_FIELDS 全量，含模型选择）
   * - 4（剧本）：剧本资产行 + 分集数据（无剧本则跳过，防写空覆盖）
   * - 5（剧本分解）：saveAssets 权威保存实体 + saveProjectData（era/relationshipNetwork）
   * - 6/7/8（角色/场景/道具生成）：saveAssets + saveProjectData
   * - 11（片段分解）：saveEpisodeData + saveProjectData（片段数组 + 模型选择）
   * - 12（视频生成）：saveEpisodeData（composedVideoUrl）
   * - 0（建立项目）：项目行已建，无额外落库
   */
  persistForStep: async (step) => {
    const s = get()
    switch (step) {
      case 0:
        break
      case 1:
      case 2:
      case 3:
      case 9:
      case 10:
        await s.saveProjectData()
        break
      case 4:
        if (s.script) {
          await s.saveScriptAsset()
          await s.saveEpisodeData()
        }
        break
      case 5:
        await s.saveAssets()
        await s.saveProjectData()
        // 本集 activeIds（解析产出的角色/场景/道具）随分集数据落库
        await s.saveEpisodeData()
        break
      case 6:
      case 7:
      case 8:
        await s.saveAssets()
        await s.saveProjectData()
        break
      case 11:
        if (s.episodes.length > 0) {
          await s.saveEpisodeData()
          await s.saveProjectData()
        }
        break
      case 12:
        await s.saveEpisodeData()
        break
      case 13:
        // 合并预览步骤不改数据，仅确保分集数据（含 composedVideoUrl）已落库
        await s.saveEpisodeData()
        break
    }
  },

  /** 下一步统一入口：先落库当前步骤 → 标记完成 → 前进一步（步骤条门控只放行 maxReachedStep 之内的跳转） */
  nextStep: async () => {
    const s = get()
    console.log('[pilot] 下一步, 当前步骤:', s.currentStep)
    await s.persistForStep(s.currentStep)
    s.markStepDone(s.currentStep)
    // 末步为 13（合并预览）
    s.gotoStep(Math.min(s.currentStep + 1, 13))
  },

  saveProjectData: async () => {
    const s = get()
    if (!s.projectId) throw new Error('未创建项目')
    const data: Record<string, unknown> = {}
    const source: Record<string, unknown> = {
      agentType: s.agentType,
      artStyle: s.artStyle,
      artStylePromptHint: s.artStylePromptHint,
      subStyle: s.subStyle,
      subStyleHint: s.subStyleHint,
      skills: s.skills,
      genre: s.genre,
      creationMode: s.creationMode,
      textModel: s.textModel,
      imageModel: s.imageModel,
      videoModel: s.videoModel,
      episodeMaxDuration: s.episodeMaxDuration,
      // 音频资产：原样回写（pilot 不管理音频，但整列替换会清空 PC 侧已上传的音频）
      audioAssets: s.audioAssets,
      // 场景/时代/音色图片模型：原样回写（同上，漏写=清空 ⇒ 画风/音色退回默认）
      sceneModel: s.sceneModel,
      eraModel: s.eraModel,
      voiceModel: s.voiceModel,
      era: s.era,
      relationshipNetwork: s.relationshipNetwork,
    }
    for (const f of PROJECT_DATA_FIELDS) if (f in source) data[f] = source[f as keyof typeof source]
    console.log('[pilot] 保存项目数据, 键:', Object.keys(data).join(','))
    await saveProjectDataApi(s.projectId, { category: 'drama', data })
  },

  /**
   * 权威保存：载荷 = 项目资产池全量（跨集），视图（当前集）按 id 覆盖合并回池后再提交。
   * 后端 assets/bulk 为差量软删语义——若只提交本集视图会把他集行软删，必须带全池。
   */
  saveAssets: async () => {
    const s = get()
    if (!s.projectId) throw new Error('未创建项目')
    // 池 ← 视图按 id 覆盖 + 视图新增并入（本集编辑/新增同步进池）
    const merge = <T extends { id: string }>(pool: T[], view: T[]): T[] => {
      const merged = pool.map((p) => view.find((v) => v.id === p.id) ?? p)
      for (const v of view) if (!merged.find((m) => m.id === v.id)) merged.push(v)
      return merged
    }
    const poolCharacters = merge(s.assetPool.characters, s.characters)
    const poolScenes = merge(s.assetPool.scenes, s.scenes)
    const poolProps = merge(s.assetPool.props, s.props)
    const assets = [
      ...poolCharacters.map((c, i) => ({ id: c.id, category: 'character', asset_key: c.id, episode_number: 0, data: { ...stripCharacterForSave(c), orderIndex: i } })),
      ...poolScenes.map((sc, i) => ({ id: sc.id, category: 'scene', asset_key: sc.id, episode_number: 0, data: { ...sc, orderIndex: i } })),
      ...poolProps.map((pr, i) => ({ id: pr.id, category: 'prop', asset_key: pr.id, episode_number: 0, data: { ...pr, orderIndex: i } })),
    ]
    console.log('[pilot] assets/bulk 权威保存:', assets.length, '行（资产池全量）')
    const res = await bulkSaveProjectAssetsApi(s.projectId, { assets })
    const idRemap = (res.data as { idRemap?: Record<string, string> })?.idRemap ?? {}
    const keys = Object.keys(idRemap)
    if (keys.length > 0) {
      console.log('[pilot] idRemap 回写（视图+池）:', idRemap)
      const remap = <T extends { id: string }>(list: T[]) => list.map((x) => (idRemap[x.id] ? { ...x, id: idRemap[x.id] } : x))
      // 关系网里的角色 id 引用也要跟着改写，否则指向已失效的 id ⇒ 关系网空
      const remapNetwork = (network: any) => {
        if (!network?.relationships) return network
        return {
          ...network,
          relationships: network.relationships.map((rel: any) => ({
            ...rel,
            fromCharacterId: idRemap[rel.fromCharacterId] || rel.fromCharacterId,
            toCharacterId: idRemap[rel.toCharacterId] || rel.toCharacterId,
          })),
        }
      }
      set((st) => ({
        characters: remap(st.characters),
        scenes: remap(st.scenes),
        props: remap(st.props),
        relationshipNetwork: remapNetwork(st.relationshipNetwork),
        assetPool: {
          characters: remap(st.assetPool.characters),
          scenes: remap(st.assetPool.scenes),
          props: remap(st.assetPool.props),
        },
      }))
    } else {
      // 无 remap 也回写池（视图编辑已合并）
      set({ assetPool: { characters: poolCharacters, scenes: poolScenes, props: poolProps } })
    }
  },

  saveEpisodeData: async (opts) => {
    const s = get()
    const episodeId = s.episodeIdMap[s.currentEpisodeNumber]
    if (!episodeId) throw new Error('分集行不存在')
    const data: Record<string, unknown> = {}
    const source: Record<string, unknown> = {
      currentStep: s.currentStep,
      topic: s.topic,
      summary: s.summary,
      isEnding: false,
      episodes: s.episodes,
      // 跨集衔接上下文：原样回写（整列替换 ⇒ 漏写=物理删除，续集衔接断链）
      previousEpisodeScript: s.previousEpisodeScript,
      previousEpisodeSummary: s.previousEpisodeSummary,
      previousEpisodeFragments: s.previousEpisodeFragments,
      isSimplifiedMode: s.isSimplifiedMode,
      activeCharacterIds: s.characters.map((c) => c.id),
      activeSceneIds: s.scenes.map((sc) => sc.id),
      activePropIds: s.props.map((p) => p.id),
      composedVideoUrl: s.composedVideoUrl,
    }
    for (const f of EPISODE_DATA_FIELDS) if (f in source) data[f] = source[f as keyof typeof source]
    // 显式清空片段（2026-11-15 后端新语义）：空数组 = 保留，必须带 episodesIntent:'clear' 才真删
    if (opts?.clearEpisodes) {
      data.episodes = []
      data.episodesIntent = 'clear'
    }
    // 乐观锁重试（2026-11-15 修正）：
    // 旧实现用闭包里的旧 version 连试 3 次 ⇒ 版本基准从不刷新 ⇒ 并发后必然 409×3 抛错。
    // 现在每次重试前重新 GET 读回版本；非 409 错误（如 400）不再盲目重试。
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        console.log('[pilot] 保存分集数据, episode:', s.currentEpisodeNumber, 'version:', get().episodeDataVersion)
        const res = await saveDramaEpisodeDataApi(episodeId, {
          data,
          expectedVersion: get().episodeDataVersion ?? undefined,
        })
        const version = (res.data as { version?: number })?.version
        if (typeof version === 'number') set({ episodeDataVersion: version })
        return
      } catch (e) {
        const status = (e as any)?.status ?? (e as any)?.response?.status
        if (status !== 409) {
          // 非版本冲突（400 参数错 / 500 等）：重试没有意义，直接抛
          console.error('[pilot] 分集数据保存失败（非 409，不重试）:', e)
          throw e
        }
        if (attempt === 2) {
          console.error('[pilot] 分集数据保存冲突，重试 3 次仍失败:', e)
          throw e
        }
        // 刷新版本基准后再试（不刷新就是拿旧版本硬撞，必然再 409）
        try {
          const fresh = await getDramaEpisodeDataApi(episodeId)
          const freshVersion = (fresh.data as any)?.episodeData?.version
          if (typeof freshVersion === 'number') {
            console.warn('[pilot] 分集数据 409，刷新版本基准后重试:', freshVersion)
            set({ episodeDataVersion: freshVersion })
          } else {
            console.warn('[pilot] 分集数据 409，但读回不到版本号，放弃重试（避免盲写覆盖）')
            throw e
          }
        } catch (refreshErr) {
          console.error('[pilot] 刷新版本基准失败，放弃重试:', refreshErr)
          throw refreshErr
        }
      }
    }
  },

  /**
   * 保存剧本资产行（category='script'，creator 从资产表读剧本）
   *
   * ⚠️ 改用单行 upsert（PUT /projects/:id/assets），不再用 assets/bulk 追加行：
   * script 不在同名合并类里，bulk 每次保存都新增一行 ⇒ 同一集多行剧本，
   * PC 端读剧本（findOne 无排序）可能取到**旧剧本**。
   */
  saveScriptAsset: async () => {
    const s = get()
    if (!s.projectId) throw new Error('未创建项目')
    console.log('[pilot] 保存剧本资产行（upsert）, episode:', s.currentEpisodeNumber)
    await saveProjectAssetApi(s.projectId, {
      category: 'script',
      episode_number: s.currentEpisodeNumber,
      data: { script: s.script, summary: s.summary },
    })
  },

  /** assetId → URL 还原（creator 打开兼容同一契约；图片实体已 strip 后持久化） */
  hydrateImageUrls: async () => {
    const s = get()
    if (!s.projectId) return
    const ids = new Set<string>()
    s.characters.forEach((c) => [...(c.avatarImages ?? []), ...(c.multiViewImages ?? []), ...(c.fullBodyImages ?? [])].forEach((i) => i.assetId && ids.add(i.assetId)))
    s.scenes.forEach((sc) => (sc.imageAssetIds ?? []).forEach((id) => ids.add(id)))
    s.props.forEach((p) => (p.imageAssetIds ?? []).forEach((id) => ids.add(id)))
    s.episodes.forEach((ep) => {
      if (ep.firstFrameImageAssetId) ids.add(ep.firstFrameImageAssetId)
      if (ep.lastFrameImageAssetId) ids.add(ep.lastFrameImageAssetId)
    })
    if (ids.size === 0) return
    const res = await resolveImageAssetsApi(s.projectId, { asset_ids: Array.from(ids) })
    // 注意：resolve 返回 map 的值是对象 {url, thumbnailUrl, status, ...}（与 creator
    // workflowStore.sync.load.ts hydrateCharacterImages 同口径），不是纯字符串 URL
    const resolved = (res.data ?? {}) as Record<string, { url?: string }>
    const urlOf = (id?: string) => (id ? resolved[id]?.url : undefined)
    set((st) => ({
      characters: st.characters.map((c) => ({
        ...c,
        avatarImages: c.avatarImages?.map((i) => (i.assetId && urlOf(i.assetId) ? { ...i, imageUrl: urlOf(i.assetId) } : i)),
        multiViewImages: c.multiViewImages?.map((i) => (i.assetId && urlOf(i.assetId) ? { ...i, imageUrl: urlOf(i.assetId) } : i)),
        fullBodyImages: c.fullBodyImages?.map((i) => (i.assetId && urlOf(i.assetId) ? { ...i, imageUrl: urlOf(i.assetId) } : i)),
      })),
      scenes: st.scenes.map((sc) => ({ ...sc, imageUrls: (sc.imageAssetIds ?? []).map((id) => urlOf(id)).filter(Boolean) as string[] })),
      props: st.props.map((p) => ({ ...p, imageUrls: (p.imageAssetIds ?? []).map((id) => urlOf(id)).filter(Boolean) as string[] })),
      episodes: st.episodes.map((ep) => ({
        ...ep,
        firstFrameImageUrl: urlOf(ep.firstFrameImageAssetId) ?? ep.firstFrameImageUrl,
        lastFrameImageUrl: urlOf(ep.lastFrameImageAssetId) ?? ep.lastFrameImageUrl,
      })),
    }))
    console.log('[pilot] 图片 URL 还原:', ids.size, '个 assetId')
  },
}))
