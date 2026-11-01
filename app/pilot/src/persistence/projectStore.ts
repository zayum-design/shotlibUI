import { create } from 'zustand'
import type { Character, Scene, Prop, Episode, Era, ModelInfo } from '@/contracts/types'
import {
  createProjectApi,
  createDramaEpisodeApi,
  saveProjectDataApi,
  bulkSaveProjectAssetsApi,
  saveDramaEpisodeDataApi,
  resolveImageAssetsApi,
  getProjectDataApi,
  listProjectAssetsApi,
  listDramaEpisodesApi,
  getDramaEpisodeDataApi,
} from '@/api/projectApi'

/** 本地持久化 key（按项目隔离，pilot 自管理，与 creator 的 localStorage 无耦合） */
const LS_PROJECT = 'pilot_current_project'

export type CreationMode = 'drama' | 'story' | 'mood'

interface PilotState {
  // ===== 会话（首页 vs 向导） =====
  /** true=进入创作向导；false=项目列表首页 */
  sessionOpen: boolean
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
  skills: string[]
  textModel: string
  imageModel: string
  videoModel: string
  episodeMaxDuration: number
  aspectRatio: string
  /** 模型注册表（GET /models 缓存；能力门控唯一事实源） */
  models: { text: ModelInfo[]; image: ModelInfo[]; video: ModelInfo[]; voice: ModelInfo[] }
  setModels: (models: PilotState['models']) => void

  // ===== 剧本（步骤4-5） =====
  topic: string
  script: string
  summary: string
  characters: Character[]
  scenes: Scene[]
  props: Prop[]
  era: Era | null
  relationshipNetwork: unknown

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
  /** 首页「继续创作」：从后端加载已有项目全量数据并进入向导（断点续作） */
  loadProject: (projectId: string, name: string) => Promise<void>
  /** 返回项目列表首页：清空全部工作态 */
  resetSession: () => void
  createProject: (name: string) => Promise<void>
  setOption: <K extends keyof PilotState>(key: K, value: PilotState[K]) => void
  setScriptResult: (script: string, summary: string) => void
  setParseResult: (r: { characters: Character[]; scenes: Scene[]; props: Prop[]; era: Era | null; relationshipNetwork: unknown }) => void
  setEpisodes: (episodes: Episode[]) => void
  gotoStep: (step: number) => void
  markStepDone: (step: number) => void
  /** 保存项目全局数据（PROJECT_DATA_FIELDS 白名单，先读合并语义由后端全量替换——pilot 是唯一写者，直接整体写） */
  saveProjectData: () => Promise<void>
  /** 权威保存角色/场景/道具（assets/bulk 完整列表 + idRemap 回写） */
  saveAssets: () => Promise<void>
  /** 保存分集数据（episodes 片段数组等，乐观锁重试） */
  saveEpisodeData: () => Promise<void>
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
  }
  let maxReached = 0
  for (let i = 1; i <= 12; i++) if (done[i]) maxReached = i
  const next = Math.min(maxReached + 1, 12)
  return { maxReached, next }
}

export const usePilotStore = create<PilotState>((set, get) => ({
  sessionOpen: false,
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
  skills: ['character', 'scene', 'dialogue', 'plot'],
  textModel: '',
  imageModel: '',
  videoModel: '',
  episodeMaxDuration: 15,
  aspectRatio: '9:16',
  models: { text: [], image: [], video: [], voice: [] },
  setModels: (models) => set({ models }),

  topic: '',
  script: '',
  summary: '',
  characters: [],
  scenes: [],
  props: [],
  era: null,
  relationshipNetwork: null,

  episodes: [],
  composedVideoUrl: '',

  currentStep: 0,
  maxReachedStep: 0,

  /** 首页「新增项目」：清空工作态并进入向导步骤0（项目创建在向导内完成） */
  openNewProject: () => {
    localStorage.removeItem(LS_PROJECT)
    set({
      sessionOpen: true,
      projectId: null, projectName: '', episodeIdMap: {}, currentEpisodeNumber: 1, episodeDataVersion: null,
      topic: '', script: '', summary: '', characters: [], scenes: [], props: [],
      era: null, relationshipNetwork: null, episodes: [], composedVideoUrl: '',
      currentStep: 0, maxReachedStep: 0,
    })
    console.log('[pilot] 新增项目：进入向导步骤0')
  },

  /** 首页「继续创作」：加载已有项目全量数据（creator 写入的同样可读），断点续作 */
  loadProject: async (projectId, name) => {
    console.log('[pilot] 加载项目:', projectId, name)
    // 1) 项目全局数据（风格三要素/era/relationshipNetwork/模型配置）
    const dataRes = await getProjectDataApi(projectId, 'drama')
    const pdata = (dataRes.data ?? {}) as Record<string, any>
    // 2) 角色/场景/道具资产行（a.data 即实体 JSON，按 orderIndex 排序）
    const assetsRes = await listProjectAssetsApi(projectId, 'character,scene,prop')
    const rows = (assetsRes.data ?? []) as any[]
    const byOrder = (a: any, b: any) => (a?.data?.orderIndex ?? 0) - (b?.data?.orderIndex ?? 0)
    const characters = rows.filter((r) => r.category === 'character').sort(byOrder).map((r) => r.data as Character)
    const scenes = rows.filter((r) => r.category === 'scene').sort(byOrder).map((r) => r.data as Scene)
    const props = rows.filter((r) => r.category === 'prop').sort(byOrder).map((r) => r.data as Prop)
    // 3) 分集列表 → episodeIdMap；4) 第1集数据（topic/summary/episodes）
    const epListRes = await listDramaEpisodesApi(projectId)
    const epRows = (epListRes.data ?? []) as any[]
    const episodeIdMap: Record<number, string> = {}
    for (const r of epRows) if (r.episode_number != null && r.id) episodeIdMap[r.episode_number] = r.id
    let topic = '', summary = '', episodes: Episode[] = [], composedVideoUrl = '', version: number | null = null
    const epId = episodeIdMap[1]
    if (epId) {
      const epDataRes = await getDramaEpisodeDataApi(epId)
      // creator 同源口径：data.episodeData.data 为分集数据，episodeData.version 为乐观锁版本
      const epRow = (epDataRes.data ?? {}) as Record<string, any>
      const edata = (epRow.episodeData?.data ?? {}) as Record<string, any>
      topic = edata.topic ?? ''
      summary = edata.summary ?? ''
      episodes = (edata.episodes ?? []) as Episode[]
      composedVideoUrl = edata.composedVideoUrl ?? ''
      version = epRow.episodeData?.version ?? null
    }
    set({
      sessionOpen: true,
      projectId, projectName: name, episodeIdMap, currentEpisodeNumber: 1, episodeDataVersion: version,
      creationMode: pdata.creationMode ?? 'drama',
      genre: pdata.genre ?? '', agentType: pdata.agentType ?? 'realism',
      subStyle: pdata.subStyle ?? '', subStyleHint: pdata.subStyleHint ?? '',
      artStyle: pdata.artStyle ?? '', artStylePromptHint: pdata.artStylePromptHint ?? '',
      skills: pdata.skills ?? ['character', 'scene', 'dialogue', 'plot'],
      textModel: pdata.textModel ?? '', imageModel: pdata.imageModel ?? '', videoModel: pdata.videoModel ?? '',
      episodeMaxDuration: pdata.episodeMaxDuration ?? 15,
      era: pdata.era ?? null, relationshipNetwork: pdata.relationshipNetwork ?? null,
      topic, summary, characters, scenes, props, episodes, composedVideoUrl,
    })
    // 5) 图片 URL 还原（assetId → 可访问 URL）
    await get().hydrateImageUrls()
    // 6) 断点推断：回到第一个未完成步骤
    const { maxReached, next } = deriveProgress(get())
    set({ currentStep: next, maxReachedStep: maxReached })
    localStorage.setItem(LS_PROJECT, JSON.stringify({ projectId, projectName: name, episodeIdMap }))
    console.log('[pilot] 项目加载完成, 断点: step', next, 'maxReached', maxReached, `角色${characters.length}/场景${scenes.length}/道具${props.length}/片段${episodes.length}`)
  },

  /** 返回项目列表首页：清空全部工作态 */
  resetSession: () => {
    localStorage.removeItem(LS_PROJECT)
    set({
      sessionOpen: false,
      projectId: null, projectName: '', episodeIdMap: {}, currentEpisodeNumber: 1, episodeDataVersion: null,
      topic: '', script: '', summary: '', characters: [], scenes: [], props: [],
      era: null, relationshipNetwork: null, episodes: [], composedVideoUrl: '',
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
    set({ sessionOpen: true, projectId: id, projectName: name, episodeIdMap })
    localStorage.setItem(LS_PROJECT, JSON.stringify({ projectId: id, projectName: name, episodeIdMap }))
    console.log('[pilot] 项目创建完成, episodeIdMap:', episodeIdMap)
  },

  setOption: (key, value) => set({ [key]: value } as Partial<PilotState>),

  setScriptResult: (script, summary) => set({ script, summary }),

  setParseResult: (r) =>
    set({ characters: r.characters, scenes: r.scenes, props: r.props, era: r.era, relationshipNetwork: r.relationshipNetwork }),

  setEpisodes: (episodes) => set({ episodes }),

  gotoStep: (step) => set({ currentStep: step }),
  markStepDone: (step) => set((s) => ({ maxReachedStep: Math.max(s.maxReachedStep, step) })),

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
      audioAssets: [],
      era: s.era,
      relationshipNetwork: s.relationshipNetwork,
    }
    for (const f of PROJECT_DATA_FIELDS) if (f in source) data[f] = source[f as keyof typeof source]
    console.log('[pilot] 保存项目数据, 键:', Object.keys(data).join(','))
    await saveProjectDataApi(s.projectId, { category: 'drama', data })
  },

  /** 权威保存：每次提交 character/scene/prop 三个 category 的完整列表（assets/bulk 差量软删语义） */
  saveAssets: async () => {
    const s = get()
    if (!s.projectId) throw new Error('未创建项目')
    const assets = [
      ...s.characters.map((c, i) => ({ id: c.id, category: 'character', asset_key: c.id, episode_number: 0, data: { ...stripCharacterForSave(c), orderIndex: i } })),
      ...s.scenes.map((sc, i) => ({ id: sc.id, category: 'scene', asset_key: sc.id, episode_number: 0, data: { ...sc, orderIndex: i } })),
      ...s.props.map((p, i) => ({ id: p.id, category: 'prop', asset_key: p.id, episode_number: 0, data: { ...p, orderIndex: i } })),
    ]
    console.log('[pilot] assets/bulk 权威保存:', assets.length, '行')
    const res = await bulkSaveProjectAssetsApi(s.projectId, { assets })
    const idRemap = (res.data as { idRemap?: Record<string, string> })?.idRemap ?? {}
    const keys = Object.keys(idRemap)
    if (keys.length > 0) {
      console.log('[pilot] idRemap 回写:', idRemap)
      // 同名合并导致行 id 变化：回写本地实体 id
      set((st) => ({
        characters: st.characters.map((c) => (idRemap[c.id] ? { ...c, id: idRemap[c.id] } : c)),
        scenes: st.scenes.map((sc) => (idRemap[sc.id] ? { ...sc, id: idRemap[sc.id] } : sc)),
        props: st.props.map((p) => (idRemap[p.id] ? { ...p, id: idRemap[p.id] } : p)),
      }))
    }
  },

  saveEpisodeData: async () => {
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
      isSimplifiedMode: false,
      activeCharacterIds: s.characters.map((c) => c.id),
      activeSceneIds: s.scenes.map((sc) => sc.id),
      activePropIds: s.props.map((p) => p.id),
      composedVideoUrl: s.composedVideoUrl,
    }
    for (const f of EPISODE_DATA_FIELDS) if (f in source) data[f] = source[f as keyof typeof source]
    // 乐观锁重试：409 时重读版本号再写（参照 creator saveWithRetry）
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        console.log('[pilot] 保存分集数据, version:', s.episodeDataVersion)
        const res = await saveDramaEpisodeDataApi(episodeId, { data, expectedVersion: s.episodeDataVersion ?? undefined })
        const version = (res.data as { version?: number })?.version
        if (typeof version === 'number') set({ episodeDataVersion: version })
        return
      } catch (e) {
        if (attempt === 2) throw e
        console.warn('[pilot] 分集数据保存冲突，重试', e)
      }
    }
  },

  /** 保存剧本资产行（category='script'，creator 从资产表读剧本） */
  saveScriptAsset: async () => {
    const s = get()
    if (!s.projectId) throw new Error('未创建项目')
    const row = {
      id: crypto.randomUUID(),
      category: 'script',
      asset_key: `script-ep${s.currentEpisodeNumber}`,
      episode_number: s.currentEpisodeNumber,
      data: { script: s.script, summary: s.summary },
    }
    console.log('[pilot] 保存剧本资产行, episode:', s.currentEpisodeNumber)
    await bulkSaveProjectAssetsApi(s.projectId, { assets: [row] })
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
    const resolved = (res.data ?? {}) as Record<string, string>
    set((st) => ({
      characters: st.characters.map((c) => ({
        ...c,
        avatarImages: c.avatarImages?.map((i) => (i.assetId && resolved[i.assetId] ? { ...i, imageUrl: resolved[i.assetId] } : i)),
        multiViewImages: c.multiViewImages?.map((i) => (i.assetId && resolved[i.assetId] ? { ...i, imageUrl: resolved[i.assetId] } : i)),
        fullBodyImages: c.fullBodyImages?.map((i) => (i.assetId && resolved[i.assetId] ? { ...i, imageUrl: resolved[i.assetId] } : i)),
      })),
      scenes: st.scenes.map((sc) => ({ ...sc, imageUrls: (sc.imageAssetIds ?? []).map((id) => resolved[id]).filter(Boolean) })),
      props: st.props.map((p) => ({ ...p, imageUrls: (p.imageAssetIds ?? []).map((id) => resolved[id]).filter(Boolean) })),
      episodes: st.episodes.map((ep) => ({
        ...ep,
        firstFrameImageUrl: ep.firstFrameImageAssetId && resolved[ep.firstFrameImageAssetId] ? resolved[ep.firstFrameImageAssetId] : ep.firstFrameImageUrl,
        lastFrameImageUrl: ep.lastFrameImageAssetId && resolved[ep.lastFrameImageAssetId] ? resolved[ep.lastFrameImageAssetId] : ep.lastFrameImageUrl,
      })),
    }))
    console.log('[pilot] 图片 URL 还原:', ids.size, '个 assetId')
  },
}))
