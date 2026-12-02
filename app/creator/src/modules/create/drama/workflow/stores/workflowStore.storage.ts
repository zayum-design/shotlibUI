/**
 * workflowStore.storage.ts — 本地缓存操作（localStorage / IndexedDB）
 *
 * 核心原则：数据库为唯一真相源，本地缓存仅作降级使用。
 * - 保存：先写服务器，成功后更新缓存
 * - 加载：先读缓存秒开，后端数据到后覆盖
 * - 不做时间戳对比、不做 merge
 */
import { userStorage } from '@/shared/utils/userScopedStorage';
import { idbStorage } from '@/shared/utils/indexedDbStorage';
import { getProjectAssetsKey, getEpisodeDataKey, getScriptAssetKey, getEpisodeAssetsKey } from '../utils/workflowUtils';
import type { WorkflowState } from './workflowStore';

/**
 * 项目数据字段（存储在 creator_project_data，跨分集共享）
 * 这些字段在新建分集时保持不变，不需要显式继承或重置。
 *
 * 注意：characters 和 scenes 虽然也是项目级（存储在 creator_drama_project_assets 按行），
 * 但不在此列表中，因为：
 * 1. 后端保存/加载通过独立的 saveCharacterSceneAssets / listProjectAssets 处理
 * 2. localStorage 缓存中 characters/scenes 写入项目级 key（与 PROJECT_DATA_FIELDS 同 key），
 *    但 extractProjectData 不提取它们——在 beforeunload 和 persistWorkflowState 中单独补充
 * 3. loadWorkflowFromCache 从项目级 key 中读取 characters/scenes（隐含约定）
 */
export const PROJECT_DATA_FIELDS = [
  'agentType', 'artStyle', 'artStylePromptHint', 'artStyleVideoPrompt', 'artStyleVideoPromptEdited', 'subStyle', 'subStyleHint', 'skills', 'genre', 'creationMode',
  'textModel', 'imageModel', 'videoModel', 'episodeMaxDuration', 'audioAssets', 'musicPrompts',
  'sceneModel', 'eraModel', 'voiceModel',
  'era', 'relationshipNetwork',
] as const;

/**
 * 分集数据字段（存储在 creator_drama_episode_data.data，各集独立）
 *
 * 在分集操作时必须正确处理每个字段：
 * - 新建分集：isEnding=false, activeCharacterIds=[], activeSceneIds=[], 其余为默认值
 * - 切换分集：从目标分集数据加载
 * - 删除分集：后端软删除后重新加载目标分集
 */
export const EPISODE_DATA_FIELDS = [
  'currentStep', 'topic', 'previousEpisodeScript', 'previousEpisodeSummary', 'previousEpisodeFragments', 'summary', 'isEnding',
  'episodes', 'isSimplifiedMode', 'activeCharacterIds', 'activeSceneIds', 'activePropIds', 'composedVideoUrl',
] as const;

/** script 资产字段（存储在 creator_drama_project_assets 的 script 类别，按 episode_number 区分） */
export const SCRIPT_ASSET_FIELDS = ['script'] as const;

/** 从状态中提取项目数据（存入 creator_project_data） */
export function extractProjectData(state: WorkflowState): Record<string, any> {
  const assets: Record<string, any> = {};
  for (const key of PROJECT_DATA_FIELDS) {
    assets[key] = (state as any)[key];
  }
  return assets;
}

/** 从状态中提取分集数据 */
export function extractEpisodeData(state: WorkflowState, episodeNumberOverride?: number): Record<string, any> {
  const data: Record<string, any> = {};
  const episodeNumber = episodeNumberOverride ?? state.currentEpisodeNumber ?? 1;
  for (const key of EPISODE_DATA_FIELDS) {
    // 第1集不应该保存 previousEpisodeScript / previousEpisodeSummary / previousEpisodeFragments
    if ((key === 'previousEpisodeScript' || key === 'previousEpisodeSummary' || key === 'previousEpisodeFragments') && episodeNumber === 1) {
      continue;
    }
    data[key] = (state as any)[key];
  }
  // 片段写入意图（2026-11-15）：
  // 后端把「episodes 为空数组」解释为**物理删除该集全部片段**，而前端在
  // 「加载未完成 / 载荷写错分集行」等异常态下也会短暂持有空数组——一次这样的
  // 保存即可让整集片段永久消失（生产事故：第1集 12 个片段被删）。
  // 只有「用户明确重新生成/重置」置起的 episodesClearRequest 才允许清空服务端片段；
  // 其余空数组一律不带意图 → 后端按 keep 处理（保留既有片段）。
  // 附注：episodes 非空时永远不带 clear（避免「带着新片段却被判为清空」）。
  const episodesLen = Array.isArray(data.episodes) ? data.episodes.length : 0;
  if (episodesLen === 0 && (state as any).episodesClearRequest === true) {
    data.episodesIntent = 'clear';
  }
  // 清理 episodes 中的 loading 状态
  if (data.episodes && Array.isArray(data.episodes)) {
    data.episodes = data.episodes.map((ep: any) => {
      const isFailedVideo = ep.videoTaskStatus === 'failed';
      const hasPendingVideo = ep.videoTaskId && !ep.generatedVideoUrl && !isFailedVideo;
      // 剔除首尾帧图 URL（运行时由 hydrate 从 firstFrameImageAssetId/lastFrameImageAssetId 还原，不持久化）
      const { firstFrameImageUrl: _fUrl, lastFrameImageUrl: _lUrl, ...cleaned } = {
        ...ep,
        isGenerating: hasPendingVideo ? ep.isGenerating : false,
        videoGenerationProgress: hasPendingVideo ? ep.videoGenerationProgress : 0,
        isGeneratingFirstFrame: false,
        isGeneratingLastFrame: false,
        isExpandingFirstFrame: false,
        isExpandingLastFrame: false,
      };
      void _fUrl; void _lUrl;
      // 已失败的视频：清除 videoTaskId，保留 videoTaskStatus 供 UI 展示
      if (isFailedVideo) {
        cleaned.videoTaskId = undefined;
      }
      if (cleaned.shots && Array.isArray(cleaned.shots)) {
        cleaned.shots = cleaned.shots.map((shot: any) => ({
          ...shot,
          isGeneratingReferenceImage: false,
        }));
      }
      return cleaned;
    });
  }
  return data;
}

/**
 * 递归剔除对象中的 base64 data URI（体积太大，不适合存 localStorage）
 */
export function stripBase64Fields(obj: any): any {
  if (typeof obj === 'string' && obj.startsWith('data:')) {
    return '';
  }
  if (Array.isArray(obj)) {
    return obj.map(stripBase64Fields);
  }
  if (obj && typeof obj === 'object') {
    const result: Record<string, any> = {};
    for (const key of Object.keys(obj)) {
      result[key] = stripBase64Fields(obj[key]);
    }
    return result;
  }
  return obj;
}

/**
 * 剔除角色对象中的图片 URL，仅保留 assetId（image_asset UUID）等元数据。
 * 合规状态由 image_asset.data[compliance_key] 管理，运行时通过缓存读取，不持久化到 character 行。
 */
export function stripCharacterImageUrls(character: any): any {
  if (!character || typeof character !== 'object') return character;
  const stripImages = (images: any[] | undefined) => {
    if (!Array.isArray(images)) return images;
    return images.map((img) => {
      if (!img || typeof img !== 'object') return img;
      // 剔除 imageUrl（由 hydrate 从 image_asset 还原）和 seedance（运行时缓存）
      // 合规状态由 image_asset.data[compliance_key] 管理，不存入 character 行
      // isGenerating 为会话内瞬时状态，持久化会导致服务器重启/会话中断后加载永久 loading
      const { imageUrl, seedance, isGenerating, ...rest } = img;
      void imageUrl; void seedance; void isGenerating;
      return rest;
    });
  };
  const { avatarUrls, fullBodyUrls, isGeneratingAvatar, isGeneratingViews, ...rest } = character;
  void isGeneratingAvatar; void isGeneratingViews;
  return {
    ...rest,
    avatarImages: stripImages(character.avatarImages),
    fullBodyImages: stripImages(character.fullBodyImages),
    multiViewImages: stripImages(character.multiViewImages),
  };
}

// ========== 缓存写入 ==========

/** 保存项目资产到缓存（缓存写失败不影响功能） */
export async function saveProjectAssetsToStorage(projectId: string, assets: Record<string, any>) {
  const key = getProjectAssetsKey(projectId);
  try {
    await idbStorage.setItem(key, assets);
  } catch (e) {
    console.warn('[saveProjectAssets] IndexedDB 写入失败:', e);
  }
  try {
    userStorage.setItem(key, JSON.stringify(assets));
  } catch (e) {
    console.warn('[saveProjectAssets] localStorage 写入失败，不影响功能:', e);
  }
}

/** 保存分集数据到缓存 */
export async function saveEpisodeDataToStorage(projectId: string, episodeNumber: number, data: Record<string, any>) {
  const key = getEpisodeDataKey(projectId, episodeNumber);
  try {
    await idbStorage.setItem(key, data);
  } catch (e) {
    console.warn('[saveEpisodeData] IndexedDB 写入失败:', e);
  }
  try {
    userStorage.setItem(key, JSON.stringify(data));
  } catch (e) {
    console.warn('[saveEpisodeData] localStorage 写入失败，不影响功能:', e);
  }
}

/** 保存剧本到缓存 */
export async function saveScriptToStorage(projectId: string, episodeNumber: number, script: string) {
  const key = getScriptAssetKey(projectId, episodeNumber);
  const data = { script };
  try {
    await idbStorage.setItem(key, data);
  } catch (e) {
    console.warn('[saveScript] IndexedDB 写入失败:', e);
  }
  try {
    userStorage.setItem(key, JSON.stringify(data));
  } catch (e) {
    console.warn('[saveScript] localStorage 写入失败:', e);
  }
}

// ========== 缓存读取 ==========

/**
 * 「刚被删除的分集」墓碑表
 *
 * 存在 localStorage（跨标签页共享），记录 `{ [分集号]: 删除时刻 }`。
 *
 * 两个用途：
 * 1. beforeunload 回写跳过：删除流程有几百毫秒异步窗口（后端删除 → 清缓存 →
 *    重新加载上一集），期间 store 的 currentEpisodeNumber 仍指向被删分集，
 *    此时关页/刷新会把旧数据写回缓存（删了又活）。
 * 2. 阻止「删除后复活」：分集删除后它的 episodeId 会从分集清单里移除，
 *    于是任何一次针对该分集的保存都会走 ensureDramaEpisode 兜底路径 ——
 *    而那个接口会在后端**把刚删掉的分集重新建出来**（其它标签页若仍停在
 *    被删分集上，它的自动保存就会触发）。墓碑让兜底路径识别出「这是被删的分集」，
 *    拒绝重建。
 *
 * 两处用途的有效期不同：回写跳过只需覆盖删除窗口（秒级），
 * 阻止复活要覆盖「用户可能还停在那个分集上」的时长（分钟级）。
 */
const DELETED_MARK_TTL_MS = 60_000;
/** 阻止复活的墓碑有效期（30 分钟） */
export const DELETED_TOMBSTONE_TTL_MS = 30 * 60 * 1000;

const tombstoneKey = (projectId: string): string =>
  `shotlib_deleted_episodes_${projectId}`;

/** 读取墓碑表 */
function readTombstones(projectId: string): Record<string, number> {
  try {
    const raw = userStorage.getItem(tombstoneKey(projectId));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** 登记「该分集刚被删除」（跨标签页共享） */
export function markEpisodeDeleted(projectId: string, episodeNumber: number): void {
  try {
    const marks = readTombstones(projectId);
    marks[String(episodeNumber)] = Date.now();
    userStorage.setItem(tombstoneKey(projectId), JSON.stringify(marks));
  } catch (e) {
    console.warn('[markEpisodeDeleted] 写入删除墓碑失败:', e);
  }
}

/**
 * 解除「该分集刚被删除」标记
 *
 * 必须在新建同号分集后调用：新建的同号分集不是「已删除」，
 * 否则 beforeunload 会跳过它的缓存回写（刷新后新分集数据丢失）。
 */
export function unmarkEpisodeDeleted(projectId: string, episodeNumber: number): void {
  try {
    const marks = readTombstones(projectId);
    delete marks[String(episodeNumber)];
    userStorage.setItem(tombstoneKey(projectId), JSON.stringify(marks));
  } catch (e) {
    console.warn('[unmarkEpisodeDeleted] 清除删除墓碑失败:', e);
  }
}

/** 该分集是否在墓碑期（beforeunload 回写据此跳过） */
export function isEpisodeRecentlyDeleted(
  projectId: string,
  episodeNumber: number,
): boolean {
  const at = readTombstones(projectId)[String(episodeNumber)];
  if (typeof at !== 'number') return false;
  return Date.now() - at < DELETED_MARK_TTL_MS;
}

/**
 * 该分集是否被删除过且仍在墓碑期（ensureDramaEpisode 据此拒绝重建）
 *
 * 用更长的有效期（30 分钟）：其它标签页可能在被删分集上停留/自动保存一段时间，
 * 这段时间内任何一次保存都不能把该分集在后端重建出来。
 */
export function isEpisodeTombstoned(
  projectId: string,
  episodeNumber: number,
): boolean {
  const at = readTombstones(projectId)[String(episodeNumber)];
  if (typeof at !== 'number') return false;
  return Date.now() - at < DELETED_TOMBSTONE_TTL_MS;
}

/**
 * 「服务端已确认该分集不存在」标记（2026-11-21 复审 #6）
 *
 * 背景：分集被**别的端**（iOS / 另一浏览器 / 后台清理）删除后，本机没有墓碑
 * ⇒ 分集清单对账的「并集」把该集号**永久留在 tab 栏** ⇒ 用户点进去 404、
 * 保存也 404 ⇒ episodeSaved=false ⇒ allSaved=false ⇒ persistWorkflowState 跳过
 * ⇒ **切集时内存里的编辑被整体覆盖，编辑彻底丢失**。
 *
 * 机制：保存时后端返回 404 = 服务端**权威确认**「该集已不存在」⇒ 登记到这里；
 * 下次对账时从并集里剔除（并把剔除后的清单**持久化**，避免它再从缓存里冒出来）。
 *
 * 与「删除墓碑」的区别：墓碑 = **本机**删的；confirmed-gone = **服务端**确认没的。
 * 二者都让「别端看不到的集」不再复活，但语义不同 ⇒ 分表登记。
 *
 * ⚠️ 存储格式与墓碑表一致：`{ 分集号: 时间戳 }`（**对象**）。
 *   （复审时曾误用数组格式写入、却按对象格式读取 ⇒ Object.entries([5,7]) 拿到的是
 *     下标 0/1 ⇒ 剔掉的是**错的分集号**。）
 */
const confirmedGoneKey = (projectId: string): string =>
  `shotlib_confirmed_gone_${projectId}`;

/** 读取「服务端已确认不存在」的分集集合 */
export function getConfirmedGoneEpisodes(projectId: string): Set<number> {
  try {
    const raw = userStorage.getItem(confirmedGoneKey(projectId));
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    const out = new Set<number>();
    if (Array.isArray(parsed)) {
      // 兼容早期的数组格式
      for (const v of parsed) {
        const n = Number(v);
        if (Number.isFinite(n)) out.add(n);
      }
    } else if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed as Record<string, number>)) {
        const n = Number(k);
        if (Number.isFinite(n) && typeof v === 'number') out.add(n);
      }
    }
    return out;
  } catch {
    return new Set();
  }
}

/** 登记「服务端已确认该分集不存在」 */
export function markEpisodeConfirmedGone(
  projectId: string,
  episodeNumber: number,
): void {
  try {
    const marks = getConfirmedGoneEpisodes(projectId);
    marks.add(episodeNumber);
    const obj: Record<string, number> = {};
    for (const n of marks) obj[String(n)] = Date.now();
    userStorage.setItem(confirmedGoneKey(projectId), JSON.stringify(obj));
    console.warn(
      `[markEpisodeConfirmedGone] 服务端确认第${episodeNumber}集已不存在 ⇒ 后续对账将剔除该集`,
    );
  } catch (e) {
    console.warn('[markEpisodeConfirmedGone] 写入失败:', e);
  }
}

/** 清除「服务端已确认不存在」标记（新建同号分集时必须调用） */
export function clearEpisodeConfirmedGone(
  projectId: string,
  episodeNumber: number,
): void {
  try {
    const marks = getConfirmedGoneEpisodes(projectId);
    if (!marks.delete(episodeNumber)) return;
    const obj: Record<string, number> = {};
    for (const n of marks) obj[String(n)] = Date.now();
    userStorage.setItem(confirmedGoneKey(projectId), JSON.stringify(obj));
  } catch (e) {
    console.warn('[clearEpisodeConfirmedGone] 清除失败:', e);
  }
}

/**
 * 本标签页标识（跨标签页广播用）
 *
 * 派发「分集已删除」广播时带上它，接收端据此跳过自己派发的事件——
 * 否则删除方会处理自己的广播，与删除流程并发地重写分集清单
 * （把 currentEpisode 写回被删的分集号）。
 */
export const WORKFLOW_TAB_ID = `tab_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

/**
 * 清除某分集的全部本地缓存（IndexedDB + localStorage 双写存储）。
 * 删除分集、或分集号被复用（删除后新建同号分集）前必须调用——
 * 否则旧分集的缓存（片段/活跃ID/剧本/梗概）会借「缓存先加载、后端缺失键不覆盖」的机制复活。
 */
export async function clearEpisodeStorage(projectId: string, episodeNumber: number): Promise<void> {
  const keys = [
    getEpisodeDataKey(projectId, episodeNumber),
    getScriptAssetKey(projectId, episodeNumber),
    getEpisodeAssetsKey(projectId, episodeNumber),
  ];
  for (const key of keys) {
    try {
      // removeItemAll：连同 guest 前缀副本一起删（getItem 有 guest 回退，
      // 只删当前用户前缀会让登出态写入的旧分集数据在登录后复活）
      await idbStorage.removeItemAll(key);
    } catch (e) {
      console.warn(`[clearEpisodeStorage] IndexedDB 清除失败 ${key}:`, e);
    }
    try {
      userStorage.removeItem(key);
    } catch (e) {
      console.warn(`[clearEpisodeStorage] localStorage 清除失败 ${key}:`, e);
    }
  }
  // 清除分集列表里的 id 映射：残留的 episodeIdMap[本集号] 会让
  // loadWorkflowFromServer 直接拿旧 episodeId 去请求（已删除→404→整集数据空），
  // 也让 saveEpisodeData 把新分集的数据写进已删除的分集。
  // 只删 id 映射、不动 episodes 列表（列表=分集 tab，由删除/新建流程自行维护）。
  try {
    const listKey = `shotlib_episode_list_${projectId}`;
    const raw = userStorage.getItem(listKey);
    if (raw) {
      const info = JSON.parse(raw);
      if (info?.episodeIdMap && info.episodeIdMap[episodeNumber] !== undefined) {
        const nextIdMap = { ...info.episodeIdMap };
        delete nextIdMap[episodeNumber];
        userStorage.setItem(listKey, JSON.stringify({ ...info, episodeIdMap: nextIdMap }));
        console.log(`[clearEpisodeStorage] 已清除分集列表中的 episodeIdMap[${episodeNumber}]`);
      }
    }
  } catch (e) {
    console.warn('[clearEpisodeStorage] 清除分集列表 id 映射失败:', e);
  }
}

/** 从缓存加载项目资产 */
export async function loadProjectAssetsFromStorage(projectId: string): Promise<Record<string, any> | null> {
  const key = getProjectAssetsKey(projectId);
  try {
    const idbData = await idbStorage.getItem<Record<string, any>>(key);
    if (idbData) return idbData;
  } catch (e) { /* ignore */ }
  try {
    const raw = userStorage.getItem(key);
    if (raw) return JSON.parse(raw);
  } catch (e) { /* ignore */ }
  return null;
}

/** 从缓存加载分集数据 */
export async function loadEpisodeDataFromStorage(projectId: string, episodeNumber: number): Promise<Record<string, any> | null> {
  const key = getEpisodeDataKey(projectId, episodeNumber);
  try {
    const idbData = await idbStorage.getItem<Record<string, any>>(key);
    if (idbData) return idbData;
  } catch (e) { /* ignore */ }
  try {
    const raw = userStorage.getItem(key);
    if (raw) return JSON.parse(raw);
  } catch (e) { /* ignore */ }
  return null;
}

/** 从缓存加载剧本 */
export async function loadScriptFromStorage(projectId: string, episodeNumber: number): Promise<string | null> {
  const key = getScriptAssetKey(projectId, episodeNumber);
  try {
    const idbData = await idbStorage.getItem<{ script?: string }>(key);
    if (idbData?.script !== undefined) return idbData.script;
  } catch (e) { /* ignore */ }
  try {
    const raw = userStorage.getItem(key);
    if (raw) {
      const data = JSON.parse(raw);
      return data.script ?? null;
    }
  } catch (e) { /* ignore */ }
  return null;
}

/**
 * 从缓存加载完整 workflow 数据（用于初次加载秒开）
 * 返回结构与 WorkflowLoadResult 兼容，供调用方一次性 setState。
 */
export async function loadWorkflowFromCache(
  projectId: string,
  episodeNumber: number
): Promise<Record<string, any> | null> {
  const projectAssets = await loadProjectAssetsFromStorage(projectId);
  const episode = await loadEpisodeDataFromStorage(projectId, episodeNumber);
  const localScript = await loadScriptFromStorage(projectId, episodeNumber);

  if (!projectAssets && !episode && localScript === null) return null;

  const result: Record<string, any> = {};

  // 项目级字段
  if (projectAssets) {
    for (const key of PROJECT_DATA_FIELDS) {
      if (projectAssets[key] !== undefined) result[key] = projectAssets[key];
    }
    // 缓存中可能还存有 characters/scenes/props（旧格式）
    if (projectAssets.characters) result.characters = projectAssets.characters;
    if (projectAssets.scenes) result.scenes = projectAssets.scenes;
    if (projectAssets.props) result.props = projectAssets.props;
    console.log('[ModelPersist] 从缓存恢复模型选择:', {
      characters: (projectAssets.characters || []).map((c: any) => `${c.name}:${c.model}`),
      scenes: (projectAssets.scenes || []).map((s: any) => `${s.name}:${s.model}`),
      props: (projectAssets.props || []).map((p: any) => `${p.name}:${p.model}`),
    });
  }

  // 分集级字段
  if (episode) {
    // 缓存归属校验（2026-11-15）：缓存里记录了「这份数据属于第几集」。
    // 归属与请求的分集号不符 → 缓存已被串集污染（历史 bug：切集窗口期把 A 集
    // 载荷写进 B 集的缓存键），必须整段丢弃，否则会把别的集的载荷当成
    // 本集数据载入 store（再经自动保存写回服务端行）。
    const cachedOwner = (episode as any).episodeDataOwner;
    if (typeof cachedOwner === 'number' && cachedOwner !== episodeNumber) {
      console.error(
        `[loadWorkflowFromCache] 第${episodeNumber}集的缓存归属为第${cachedOwner}集（串集污染），已丢弃该缓存`,
      );
      // 丢弃后必须把分集级字段显式置空：否则调用方 setState 时这些键不在载荷里，
      // store 会**保留上一集的残留**（topic/summary/活跃ID/片段），
      // 形成「指针是本集、数据是别集」的错配态 → 随后的自动保存会写错行。
      result.currentStep = 0;
      result.topic = '';
      result.summary = '';
      result.previousEpisodeScript = '';
      result.previousEpisodeSummary = '';
      result.previousEpisodeFragments = [];
      result.episodes = [];
      result.isEnding = false;
      result.isSimplifiedMode = episodeNumber !== 1;
      result.activeCharacterIds = [];
      result.activeSceneIds = [];
      result.activePropIds = [];
      result.composedVideoUrl = '';
    } else {
      for (const key of EPISODE_DATA_FIELDS) {
        if (episode[key] !== undefined) result[key] = episode[key];
      }
    }
  }

  // 剧本
  if (localScript !== null) {
    result.script = localScript;
  }

  // 第1集特殊处理
  if (episodeNumber === 1) {
    result.previousEpisodeScript = '';
    result.previousEpisodeSummary = '';
    result.previousEpisodeFragments = [];
  }

  return result;
}
