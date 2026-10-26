/**
 * workflowStore.sync.save.ts — 后端保存（分层：项目级 / 角色·场景 / 分集级）
 *
 * 核心原则：
 * - 项目级字段和角色/场景在变更时即时保存
 * - 分集级数据通过 debouncedSave 防抖保存，flush 时立即执行
 * - debouncedSave 在触发时捕获快照，执行时校验上下文未切换
 */
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { userStorage } from '@/shared/utils/userScopedStorage';
import { saveGuard, SaveRiskLevel } from '../utils/workflowSaveGuard';
import { extractProjectData, extractEpisodeData, stripCharacterImageUrls } from './workflowStore.storage';
import {
  persistWorkflowState,
  hasValidWorkflowData,
  hasUnsyncedImages,
} from './workflowStore.sync.persist';
import { ensureDramaEpisode } from './workflowStore.sync.episode';
import type { WorkflowState } from './workflowStore';

/** 页面加载时间戳，用于防抖保存的冷却期 */
const pageLoadTime = Date.now();
const SAVE_COOLDOWN_MS = 3000;

/** 同步获取 store（用于 debouncedSave 顶层闭包） */
function getWorkflowStoreSync() {
  const wfStore = (window as any).__shotlib_workflow_store;
  return wfStore;
}

/** 标记是否有未保存的变更 */
let hasUnsavedChanges = false;

/** 获取未保存状态 */
export function getUnsavedChanges(): boolean {
  return hasUnsavedChanges;
}

/** 标记已保存 */
export function markSaved() {
  hasUnsavedChanges = false;
}

/** 标记有未保存变更 */
export function markUnsaved() {
  hasUnsavedChanges = true;
}

/** 保存冲突状态（供 UI 层监听） */
let conflictCallback: ((message: string) => void) | null = null;

/** 注册冲突回调（由 WorkflowPage 设置） */
export function setSaveConflictCallback(cb: (message: string) => void) {
  conflictCallback = cb;
}

/** 当前分集数据版本号（加载时捕获，保存时作为 expectedVersion 检测冲突；保存成功后由后端响应更新） */
let currentEpisodeDataVersion: number | undefined;
export function setEpisodeDataVersion(v: number | undefined) {
  currentEpisodeDataVersion = v;
}
export function getEpisodeDataVersion(): number | undefined {
  return currentEpisodeDataVersion;
}
/** 强制覆盖：清除本地版本基准，下一次保存不带 expectedVersion，直接覆盖服务端数据（用户在冲突弹窗选择「强制覆盖」时调用） */
export function clearEpisodeDataVersion() {
  currentEpisodeDataVersion = undefined;
}

/** 判断错误是否为 409 冲突。
 * apiRequest 抛出时用 Object.assign 挂上了 status，但 message 优先取后端错误文本
 * （如乐观锁的「当前版本 vX，你的版本 vY」，不含 "409" 字样），不能只靠 message 判断，
 * 否则 409 会被当成普通错误不重试、不刷新版本基准（生产事故：完成保存 409 后静默丢失） */
function isConflictError(e: unknown): boolean {
  if (typeof e === 'object' && e !== null && (e as any).status === 409) return true;
  return e instanceof Error && e.message.includes('409');
}

/** 带自动重试的 API 调用（409 冲突时重试 3 次，指数退避）。
 * options.onBeforeRetry：每次重试前执行（如 409 时重新拉取服务端版本号刷新本地基准），
 * 用于区分「本地版本残留过期」（刷新后重试可成功）与「真实跨端冲突」（刷新后仍 409）
 * options.silentConflict：true 时重试耗尽后不弹「保存冲突」（用于防抖自动保存——
 * 视频生成完成瞬间与其他端保存竞争最激烈，自动保存冲突静默留给下次变更重试，
 * 用户无感知；手动保存仍弹窗让用户决策） */
async function saveWithRetry<T>(
  label: string,
  saveFn: () => Promise<T>,
  options?: { retryOnConflict?: boolean; onBeforeRetry?: () => Promise<void>; silentConflict?: boolean },
): Promise<T | null> {
  const retryOnConflict = options?.retryOnConflict !== false;
  const maxRetries = 3;
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await saveFn();
    } catch (e) {
      lastError = e;
      if (retryOnConflict && isConflictError(e) && attempt < maxRetries) {
        if (options?.onBeforeRetry) {
          try {
            await options.onBeforeRetry();
          } catch (refreshErr) {
            console.warn(`[workflowStore] ${label} 重试前刷新失败:`, refreshErr);
          }
        }
        const delay = 1000 * Math.pow(2, attempt);
        console.warn(`[workflowStore] ${label} 冲突，${delay}ms 后重试 (${attempt + 1}/${maxRetries})...`);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      break;
    }
  }

  const errorMsg = lastError instanceof Error ? lastError.message : '未知错误';
  console.error(`[workflowStore] ${label} 保存失败:`, errorMsg);

  if (isConflictError(lastError) && conflictCallback && !options?.silentConflict) {
    conflictCallback('数据已被其他会话修改，请刷新后重试');
  } else if (isConflictError(lastError) && options?.silentConflict) {
    // 自动保存来源：静默处理。hasUnsavedChanges 保持 true，后续任一变更会再次
    // 触发防抖保存（届时版本基准已被 onBeforeRetry 刷新），数据最终落库
    console.warn(`[workflowStore] ${label} 自动保存冲突（已静默抑制弹窗，等待下次变更重试）`);
    markUnsaved();
  }

  return null;
}

// ========== 保存函数：项目级 ==========

/** 风格锚点降级检测基准：记录上次成功保存的锚点值（模块级，会话内有效） */
let lastSavedStyleAnchors: {
  projectId: string;
  subStyle?: string;
  artStyle?: string;
  era?: unknown;
  relationshipNetwork?: unknown;
} | null = null;

/**
 * 风格锚点降级检测（强日志，不阻断保存）。
 * 后端 saveProjectData 对 data 列做全量替换，「非空→空/null」一旦落库，项目的画风锚点
 * （subStyle/artStyle/hints/era/关系网）即被摧毁，后续剧本生成契约缺项静默跳过、
 * 模型自由发挥，全片风格漂移且无任何前端提示（生产事故：动漫项目被导入路径清空后变写实）。
 * 用户主动切换主风格时 handleAgentTypeChange 会级联非空新值，不会触发本告警。
 */
function warnStyleAnchorDowngrade(projectId: string, data: Record<string, any>): void {
  const prev = lastSavedStyleAnchors;
  if (prev && prev.projectId === projectId) {
    const downgrades: string[] = [];
    if (prev.subStyle && !data.subStyle) downgrades.push(`subStyle: ${prev.subStyle} -> 空`);
    if (prev.artStyle && !data.artStyle) downgrades.push(`artStyle: ${prev.artStyle} -> 空`);
    if (prev.era && data.era == null) downgrades.push('era: 非空 -> null');
    if (prev.relationshipNetwork && data.relationshipNetwork == null) downgrades.push('relationshipNetwork: 非空 -> null');
    if (downgrades.length > 0) {
      console.warn(`[workflowStore] ⚠️ 项目风格锚点降级（${downgrades.join('；')}）——若非有意操作，请排查导入/重置路径，本次保存已照常提交`);
    }
  }
}

/** 保存项目级字段到 creator_project_data */
export async function saveProjectData(
  state: WorkflowState,
  options?: { silentConflict?: boolean },
): Promise<boolean> {
  const projectId = state.currentProjectId;
  if (!projectId || projectId === 'default') return false;

  let category = 'drama';
  try {
    const { useProjectStore } = await import('@/shared/stores/projectStore');
    const project = useProjectStore.getState().getCurrentProject();
    if (project) category = project.category;
  } catch { /* ignore */ }

  const projectData = extractProjectData(state);
  warnStyleAnchorDowngrade(projectId, projectData);
  const result = await saveWithRetry('项目数据', () =>
    projectSyncApi.saveProjectData(projectId, { category, data: projectData }),
    { silentConflict: options?.silentConflict },
  );
  // 保存成功才更新降级检测基准（失败时保留旧基准，下次保存继续对比告警）
  if (result !== null) {
    lastSavedStyleAnchors = {
      projectId,
      subStyle: projectData.subStyle,
      artStyle: projectData.artStyle,
      era: projectData.era,
      relationshipNetwork: projectData.relationshipNetwork,
    };
  }
  return result !== null;
}

// ========== 保存函数：角色/场景 ==========

/**
 * 应用后端同名合并返回的 id 重映射（载荷新 id → 服务端既有行旧 id）。
 * 后端为保持跨集引用稳定，同名角色/场景会保留旧 id 落库；
 * 本地 state 中的新 id 引用（characters/scenes/activeIds/关系网/片段提示词标签）需同步回写。
 */
function applyAssetIdRemap(remap: Record<string, string>): void {
  const store = getWorkflowStoreSync();
  if (!store?.getState || !store?.setState) return;
  const st = store.getState();
  const replaceIds = (obj: any) => {
    if (obj === null || obj === undefined) return obj;
    let text = JSON.stringify(obj);
    for (const [from, to] of Object.entries(remap)) {
      text = text.split(from).join(to);
    }
    return JSON.parse(text);
  };
  store.setState({
    characters: replaceIds(st.characters),
    scenes: replaceIds(st.scenes),
    props: replaceIds(st.props),
    activeCharacterIds: (st.activeCharacterIds || []).map(
      (id: string) => remap[id] ?? id,
    ),
    activeSceneIds: (st.activeSceneIds || []).map(
      (id: string) => remap[id] ?? id,
    ),
    activePropIds: (st.activePropIds || []).map(
      (id: string) => remap[id] ?? id,
    ),
    relationshipNetwork: replaceIds(st.relationshipNetwork),
    episodes: replaceIds(st.episodes),
  });
  console.log(
    `[saveCharacterSceneAssets] 同名合并：已回写 ${Object.keys(remap).length} 个 id 引用`,
  );
}

/** 保存角色/场景到 creator_drama_project_assets（按行存储） */
export async function saveCharacterSceneAssets(
  state: WorkflowState,
  options?: { silentConflict?: boolean },
): Promise<boolean> {
  const projectId = state.currentProjectId;
  if (!projectId || projectId === 'default') return false;

  let category = 'drama';
  try {
    const { useProjectStore } = await import('@/shared/stores/projectStore');
    const project = useProjectStore.getState().getCurrentProject();
    if (project) category = project.category;
  } catch { /* ignore */ }

  // creative（短视频创意）与 drama 共用同一套按行资产存储，同样走 character/scene/prop 行落库；
  // 仅追加 'creative' 成员，drama/advertisement/novel 项目判定结果不变
  const isDramaMode = ['drama', 'advertisement', 'novel', 'creative'].includes(category);

  if (isDramaMode) {
    // 关键修复：写入 orderIndex 记录分解时的展示顺序。
    // 后端列表按 created_at/id 排序，批量插入 created_at 可能相同（退化为 uuid 随机序）、
    // 复用的旧角色 created_at 更早会排到前面，导致刷新后角色顺序变化。
    const characterItems = (state.characters || []).map((c, index) => ({
      id: c.id,
      category: 'character',
      asset_key: c.id,
      episode_number: 0,
      data: { ...stripCharacterImageUrls(c), orderIndex: index },
    }));
    const sceneItems = (state.scenes || []).map((s, index) => ({
      id: s.id,
      category: 'scene',
      asset_key: s.id,
      episode_number: 0,
      data: { ...s, orderIndex: index },
    }));
    // 道具同为项目级资产（episode_number=0），随角色/场景一起落库
    const propItems = (state.props || []).map((p, index) => ({
      id: p.id,
      category: 'prop',
      asset_key: p.id,
      episode_number: 0,
      data: { ...p, orderIndex: index },
    }));

    const result = await saveWithRetry('角色/场景资产', () =>
      projectSyncApi.bulkSaveProjectAssets(projectId, {
        assets: [...characterItems, ...sceneItems, ...propItems],
      }),
      // 自动保存来源静默抑制 409 弹窗(衍生准备与保存竞态已由服务端版本重试化解)
      { silentConflict: options?.silentConflict },
    );
    console.log('[ModelPersist] 保存角色/场景/道具资产:', {
      characters: (state.characters || []).map((c) => `${c.name}:${c.model}`),
      scenes: (state.scenes || []).map((s) => `${s.name}:${s.model}`),
      props: (state.props || []).map((p) => `${p.name}:${p.model}`),
    });
    // 后端同名合并可能保留了旧 id（为跨集引用稳定），将返回的 id 映射回写本地 state
    const idRemap = (result as any)?.data?.idRemap as
      | Record<string, string>
      | undefined;
    if (idRemap && Object.keys(idRemap).length > 0) {
      applyAssetIdRemap(idRemap);
    }
    return result !== null;
  } else {
    // 非 drama 模式保留原有 category 资产行保存方式
    const projectData = extractProjectData(state);
    const assetsResult = await saveWithRetry('项目资产', () =>
      projectSyncApi.saveProjectAssets(projectId, { category, data: projectData }),
      { silentConflict: options?.silentConflict },
    );
    return assetsResult !== null;
  }
}

// ========== 保存函数：分集级 ==========

/** 保存分集数据到 creator_drama_episode_data + script 资产 */
export async function saveEpisodeData(
  state: WorkflowState,
  episodeNumber: number,
  options?: { silentConflict?: boolean },
): Promise<boolean> {
  const projectId = state.currentProjectId;
  if (!projectId || projectId === 'default') return false;

  const riskReport = saveGuard.validateSave(state);
  if (riskReport.level === SaveRiskLevel.BLOCKED) {
    console.warn('[saveEpisodeData] SaveGuard 阻止保存:', riskReport.message);
    return false;
  }

  // 获取 episodeId
  let episodeId: string | undefined;
  try {
    const episodeInfoRaw = userStorage.getItem(`shotlib_episode_list_${projectId}`);
    const episodeInfo = episodeInfoRaw ? JSON.parse(episodeInfoRaw) : null;
    episodeId = episodeInfo?.episodeIdMap?.[episodeNumber];
  } catch (e) {
    console.error('[saveEpisodeData] 解析 episodeInfo 失败:', e);
  }

  if (!episodeId) {
    console.warn(`[saveEpisodeData] localStorage 中找不到 episodeId，尝试从后端获取: episodeNumber=${episodeNumber}`);
    const ensuredEpisodeId = (await ensureDramaEpisode(projectId, episodeNumber)) ?? undefined;
    if (ensuredEpisodeId) {
      episodeId = ensuredEpisodeId;
      // 更新 localStorage
      try {
        const episodeInfoRaw = userStorage.getItem(`shotlib_episode_list_${projectId}`);
        const episodeInfo = episodeInfoRaw ? JSON.parse(episodeInfoRaw) : {};
        const updatedIdMap = { ...(episodeInfo.episodeIdMap || {}), [episodeNumber]: episodeId };
        userStorage.setItem(`shotlib_episode_list_${projectId}`, JSON.stringify({
          ...episodeInfo,
          episodeIdMap: updatedIdMap,
        }));
      } catch (e) {
        console.error('[saveEpisodeData] 更新 episodeIdMap 失败:', e);
      }
    } else {
      console.error(`[saveEpisodeData] 无法获取 episodeId: episodeNumber=${episodeNumber}`);
      return false;
    }
  }

  // 保存分集数据
  let episodeSaved = true;
  if (episodeId) {
    const episodeData = extractEpisodeData(state, episodeNumber);
    console.log('[导入诊断-E] saveEpisodeData', { episodeNumber, episodeId, dataEps: episodeData.episodes?.length, stateEps: state.episodes?.length, hasDerive: episodeData.episodes?.some((e:any)=>e.title?.includes('衍生')), titles: episodeData.episodes?.map((e:any)=>e.title) });
    const result = await saveWithRetry(
      '分集数据',
      () =>
        projectSyncApi.saveDramaEpisodeData(episodeId!, {
          data: episodeData,
          expectedVersion: currentEpisodeDataVersion,
        }),
      {
        // 409 时先重新拉取服务端版本号再重试：新建分集后本地可能残留上一集的
        // 版本基准（如 v88 对服务端 v1），属于本地基准过期，刷新后即可保存成功；
        // 刷新后仍 409 才是真实跨端冲突，走 conflictCallback（自动保存来源静默抑制）
        retryOnConflict: true,
        silentConflict: options?.silentConflict,
        onBeforeRetry: async () => {
          const res = await projectSyncApi.getDramaEpisode(episodeId!);
          const freshVersion = (res as any)?.data?.episodeData?.version;
          if (typeof freshVersion === 'number') {
            console.warn(`[saveEpisodeData] 409 后刷新版本基准: ${currentEpisodeDataVersion} -> ${freshVersion}`);
            currentEpisodeDataVersion = freshVersion;
          }
        },
      },
    );
    episodeSaved = result !== null;
    // 保存成功：用后端返回的新版本号更新本地基准。
    // 注意 saveDramaEpisodeData 经 unpack 返回 { success, data: 实体 }，version 在 data 层
    // （读错层级会导致基准永不更新，下一次保存带着过期版本必 409）
    const savedVersion = (result as any)?.data?.version;
    if (episodeSaved && result && typeof savedVersion === 'number') {
      currentEpisodeDataVersion = savedVersion;
    }
  }

  // 保存剧本
  let scriptSaved = true;
  const hasScript = typeof state.script === 'string' && state.script.trim().length > 0;
  if (hasScript) {
    let category = 'drama';
    try {
      const { useProjectStore } = await import('@/shared/stores/projectStore');
      const project = useProjectStore.getState().getCurrentProject();
      if (project) category = project.category;
    } catch { /* ignore */ }

    const scriptResult = await saveWithRetry('分集剧本', () =>
      projectSyncApi.saveProjectAssets(projectId!, {
        category: 'script',
        data: { script: state.script },
        episode_number: episodeNumber,
      }),
      { silentConflict: options?.silentConflict },
    );
    scriptSaved = scriptResult !== null;
  }

  return episodeSaved && scriptSaved;
}

// ========== 完整保存（兼容旧调用点） ==========

/** 保存完整状态到后端（项目级 + 角色/场景 + 分集级）。经互斥队列串行执行，见 saveToServer */
async function saveToServerImpl(
  state: WorkflowState,
  episodeNumberOverride?: number,
  options?: { force?: boolean; origin?: 'auto' | 'manual' },
): Promise<boolean> {
  if (!hasValidWorkflowData(state)) {
    console.log('[saveToServer] 状态无有效数据，跳过保存');
    return false;
  }

  const projectId = state.currentProjectId;
  if (!projectId || projectId === 'default') return false;

  const riskReport = saveGuard.validateSave(state);
  if (riskReport.level === SaveRiskLevel.BLOCKED) {
    console.warn('[saveToServer] SaveGuard 阻止保存:', riskReport.message);
    return false;
  }

  const episodeNumber = episodeNumberOverride ?? state.currentEpisodeNumber ?? 1;

  // 防线1（跨分集写入拦截）：目标分集必须与 store 当前分集一致。
  // 调用方可能传入构造过的 state 副本（如 {...state, currentEpisodeNumber: N}），
  // 因此以 live store 的分集号为准——防止分集切换/状态错序时把 A 集数据写进 B 集
  // （生产事故：第2集生成片段时把数据写进第1集，导致第1集 step3/step4 全丢）
  const liveEpisode = getWorkflowStoreSync()?.getState()?.currentEpisodeNumber;
  if (liveEpisode && episodeNumber !== liveEpisode) {
    console.error(
      `[saveToServer] 阻止跨分集写入：目标第${episodeNumber}集 ≠ store当前第${liveEpisode}集`,
    );
    return false;
  }

  // 防线2（生成/解析进行中拦截）：生成片段/分解剧本进行中 episodes 会被临时清空，
  // 此间触发的保存（防抖/切换页面等）会把空片段覆盖到云端。
  // 两条链路成功后的显式保存通过 force 放行（parseScript 的显式保存在 flag 复位之前）。
  if (
    !options?.force &&
    (state.isGeneratingEpisodes || state.isParsingScript)
  ) {
    console.log('[saveToServer] 生成/解析进行中，跳过保存（完成后会显式保存）');
    return false;
  }

  // 图片同步到云端
  if (hasUnsyncedImages(state)) {
    try {
      const { useSettingsStore } = await import('@/shared/stores/settingsStore');
      const provider = useSettingsStore.getState().remoteStorage || 'aliyun';
      const { syncWorkflowToCloudApi } = await import('@/modules/create/drama/workflow/api/workflowApi');

      let category = 'drama';
      try {
        const { useProjectStore } = await import('@/shared/stores/projectStore');
        const project = useProjectStore.getState().getCurrentProject();
        if (project) category = project.category;
      } catch { /* ignore */ }

      const workflowData = {
        characters: state.characters,
        scenes: state.scenes,
        era: state.era,
        relationshipNetwork: state.relationshipNetwork,
        episodes: state.episodes,
        audioAssets: state.audioAssets,
      };

      const syncResponse = await syncWorkflowToCloudApi(
        projectId, provider as 'amazon' | 'aliyun', workflowData, category
      );
      if (syncResponse.success && syncResponse.data?.workflowData) {
        const cloudData = syncResponse.data.workflowData;
        const patches: Record<string, any> = {};
        // 异常A修复：characters 不使用云端整体覆盖——云端返回的 characters 可能为旧版本，
        // 会把本地已清空的 multiViewImages 等编辑回填。改为仅用 urlMapping 局部更新图片 URL，
        // 保留本地最新结构（与 CharacterCard.syncToCloud 的正确做法一致）。
        if (cloudData.scenes?.length) patches.scenes = cloudData.scenes;
        // episodes 不使用云端整体覆盖（同下文 characters 的异常A修复）：云端返回的 episodes
        // 可能为旧版本，会冲掉本地新增/编辑的片段。改为仅用 urlMapping 局部更新图片 URL。
        if (cloudData.audioAssets?.length) patches.audioAssets = cloudData.audioAssets;
        if (cloudData.era) patches.era = cloudData.era;
        if (cloudData.relationshipNetwork) patches.relationshipNetwork = cloudData.relationshipNetwork;
        const urlMapping = syncResponse.data.urlMapping;
        if (urlMapping) {
          const remap = (url?: string) => (url && urlMapping[url] ? urlMapping[url] : url);
          const cur = getWorkflowStoreSync()?.getState();
          if (cur) {
            patches.characters = (cur.characters || []).map((c: any) => ({
              ...c,
              avatarImages: (c.avatarImages || []).map((img: any) => ({ ...img, imageUrl: remap(img.imageUrl) })),
              multiViewImages: (c.multiViewImages || []).map((img: any) => ({ ...img, imageUrl: remap(img.imageUrl) })),
              fullBodyImages: (c.fullBodyImages || []).map((img: any) => ({ ...img, imageUrl: remap(img.imageUrl) })),
            }));
            // episodes 同样保留本地最新结构（含新增片段），仅用 urlMapping 更新图片 URL
            patches.episodes = (cur.episodes || []).map((ep: any) => ({
              ...ep,
              firstFrameImageUrl: remap(ep.firstFrameImageUrl),
              lastFrameImageUrl: remap(ep.lastFrameImageUrl),
              generatedVideoUrl: remap(ep.generatedVideoUrl),
              shots: (ep.shots || []).map((shot: any) => ({
                ...shot,
                referenceImageUrl: remap(shot.referenceImageUrl),
              })),
            }));
          }
        }
        if (Object.keys(patches).length > 0) {
          const store = getWorkflowStoreSync();
          if (store?.setState) store.setState(patches);
        }
      }
    } catch (syncErr) {
      console.error('[saveToServer] 图片同步异常:', syncErr);
    }
  }

  // 分层保存（自动保存来源 origin=auto：409 冲突重试耗尽后静默抑制弹窗）
  const silentConflict = options?.origin === 'auto';
  const projectDataSaved = await saveProjectData(state, { silentConflict });
  const characterSceneSaved = await saveCharacterSceneAssets(state, { silentConflict });
  const episodeSaved = await saveEpisodeData(state, episodeNumber, { silentConflict });

  // 保存分集列表元信息
  try {
    const episodeInfoRaw = userStorage.getItem(`shotlib_episode_list_${projectId}`);
    if (episodeInfoRaw) {
      const episodeInfo = JSON.parse(episodeInfoRaw);
      const metaData: Record<string, any> = {};
      if (episodeInfo.episodes !== undefined) metaData.episodeList = episodeInfo.episodes;
      if (episodeInfo.currentEpisode !== undefined) metaData.currentEpisode = episodeInfo.currentEpisode;
      if (episodeInfo.episodeIdMap !== undefined) metaData.episodeIdMap = episodeInfo.episodeIdMap;
      if (Object.keys(metaData).length > 0) {
        await saveWithRetry('分集列表元信息', () =>
          projectSyncApi.saveProjectAssets(projectId, { category: 'episode_meta', data: metaData })
        );
      }
    }
  } catch (e) {
    console.warn('[saveToServer] 保存分集列表元信息失败:', e);
  }

  const allSaved = projectDataSaved && characterSceneSaved && episodeSaved;
  if (allSaved) {
    markSaved();
    cancelDebouncedSave();
    persistWorkflowState(projectId, episodeNumber, state);
    saveGuard.recordSnapshot(state);
    // 多标签页协同:广播本页保存成功,同项目的其他标签页据此刷新/警告
    // (项目级数据无版本控制,旧标签页后续保存会静默覆盖本次修改)
    try {
      window.dispatchEvent(
        new CustomEvent('shotlib:project-saved', { detail: { projectId } }),
      );
    } catch { /* ignore */ }
  }
  return allSaved;
}

// ========== Flush：立即保存当前分集数据 ==========

/** 立即保存当前分集数据（切换上下文前调用） */
export async function flush(): Promise<boolean> {
  cancelDebouncedSave();
  const useWorkflowStore = getWorkflowStoreSync();
  if (!useWorkflowStore) return false;

  const state = useWorkflowStore.getState();
  const episodeNumber = state.currentEpisodeNumber ?? 1;

  // 等待可能正在执行的保存完成
  if (isSaving) {
    // 简单等待：轮询直到保存完成（最多 5 秒）
    const maxWait = 5000;
    const start = Date.now();
    while (isSaving && Date.now() - start < maxWait) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (isSaving) {
      console.warn('[flush] 等待保存超时，继续执行');
    }
  }

  console.log(`[flush] 保存第${episodeNumber}集数据`);
  return await saveToServer(state, episodeNumber);
}

// ========== Debounced Save（快照机制） ==========

/** 快照：触发时捕获的上下文 */
interface SaveSnapshot {
  projectId: string;
  episodeNumber: number;
  state: WorkflowState;
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let saveSnapshot: SaveSnapshot | null = null;

/** 取消待执行的防抖保存 */
export function cancelDebouncedSave() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
    saveSnapshot = null;
    console.log('[debouncedSave] 已取消待执行的保存');
  }
}

/** 是否正在保存（串行化闸门：保存执行期间为 true，供 flush/debouncedSave 感知） */
let isSaving = false;

export function getIsSaving(): boolean {
  return isSaving;
}

/**
 * 保存互斥队列：所有 saveToServer 调用串行执行。
 * 生产事故（2026-10-10）：批量生成视频时多条完成回调并发触发 saveToServer，
 * 加上 isSaving 从未置 true 导致防抖保存也在重叠执行——并发保存携带同一
 * expectedVersion 互踩乐观锁（日志特征：连续 v176/v177/v178 逐个落后一版），
 * 重试耗尽后弹出「保存冲突」。串行化后并发保存排队执行，后发的携带更新状态，
 * 天然消除互踩。
 */
let saveQueue: Promise<unknown> = Promise.resolve();

export function saveToServer(
  state: WorkflowState,
  episodeNumberOverride?: number,
  options?: { force?: boolean; origin?: 'auto' | 'manual' },
): Promise<boolean> {
  const run = saveQueue.then(() =>
    saveToServerSerial(state, episodeNumberOverride, options),
  );
  saveQueue = run.catch(() => undefined);
  return run;
}

/** 串行执行保存（经互斥队列调用，执行期间 isSaving=true） */
async function saveToServerSerial(
  state: WorkflowState,
  episodeNumberOverride?: number,
  options?: { force?: boolean; origin?: 'auto' | 'manual' },
): Promise<boolean> {
  isSaving = true;
  try {
    return await saveToServerImpl(state, episodeNumberOverride, options);
  } finally {
    isSaving = false;
  }
}

/** 防抖保存到后端（1秒延迟，触发时捕获快照） */
export function debouncedSave(isLoadingFromServer: boolean) {
  if (isLoadingFromServer) return;
  if (Date.now() - pageLoadTime < SAVE_COOLDOWN_MS) {
    console.log('[debouncedSave] 处于冷却期，跳过自动保存');
    return;
  }

  // 触发时捕获快照
  const useWorkflowStore = getWorkflowStoreSync();
  if (!useWorkflowStore) return;
  const currentState = useWorkflowStore.getState();
  // 导入进行中：跳过自动保存——导入循环会临时切换 store 分集号，
  // 此间触发的自动保存会把目标分集的数据写入其他分集（跨分集污染）
  if (currentState.isImporting) {
    console.log('[debouncedSave] 导入进行中，跳过自动保存');
    return;
  }
  saveSnapshot = {
    projectId: currentState.currentProjectId || '',
    episodeNumber: currentState.currentEpisodeNumber ?? 1,
    state: { ...currentState } as WorkflowState,
  };

  if (saveTimer) clearTimeout(saveTimer);

  saveTimer = setTimeout(() => {
    if (isSaving) {
      // 保存串行队列繁忙：不丢弃本次变更，用最新状态重新调度
      // （saveToServer 本身有互斥队列，此处重调度只是让快照更新到最新）
      console.log('[debouncedSave] 保存进行中，稍后重试（不丢弃变更）');
      saveSnapshot = null;
      debouncedSave(false);
      return;
    }
    if (!saveSnapshot) return;

    // 执行时校验：上下文是否已切换
    const latestState = useWorkflowStore.getState();
    const latestProjectId = latestState.currentProjectId;
    const latestEpisodeNumber = latestState.currentEpisodeNumber ?? 1;

    if (saveSnapshot.projectId !== latestProjectId) {
      console.warn(`[debouncedSave] 项目已切换(${saveSnapshot.projectId} -> ${latestProjectId})，丢弃快照`);
      saveSnapshot = null;
      return;
    }
    if (saveSnapshot.episodeNumber !== latestEpisodeNumber) {
      console.warn(`[debouncedSave] 分集已切换(${saveSnapshot.episodeNumber} -> ${latestEpisodeNumber})，丢弃快照`);
      saveSnapshot = null;
      return;
    }

    // 使用快照的 state 执行保存，而非最新 state
    console.log(`[debouncedSave] 执行保存, episode=${saveSnapshot.episodeNumber}`);
    // origin=auto：防抖自动保存（含视频生成完成瞬间触发的保存）遇 409 静默重试抑制弹窗
    saveToServer(saveSnapshot.state, saveSnapshot.episodeNumber, { origin: 'auto' });
    saveSnapshot = null;
  }, 1000);
}

/** 保存指定分集数据到后端（兼容旧调用点） */
export async function saveDramaEpisodeToServer(
  episodeId: string,
  state: WorkflowState
): Promise<void> {
  if (!episodeId) return;
  const episodeData = extractEpisodeData(state);
  try {
    const saved = await projectSyncApi.saveDramaEpisodeData(episodeId, {
      data: episodeData,
      expectedVersion: currentEpisodeDataVersion,
    });
    // unpack 后 version 在 data 层（同 saveEpisodeData）
    const savedVersion = (saved as any)?.data?.version;
    if (typeof savedVersion === 'number') {
      currentEpisodeDataVersion = savedVersion;
    }
    markSaved();
  } catch (e) {
    console.error('[saveDramaEpisodeToServer] failed:', e);
  }
}
