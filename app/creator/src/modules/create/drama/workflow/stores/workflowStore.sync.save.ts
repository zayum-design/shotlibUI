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
import { extractProjectData, extractEpisodeData, stripCharacterImageUrls, markEpisodeConfirmedGone } from './workflowStore.storage';
import {
  persistWorkflowState,
  hasValidWorkflowData,
  hasUnsyncedImages,
} from './workflowStore.sync.persist';
import { ensureDramaEpisode } from './workflowStore.sync.episode';
import { stripForeignMusicPrompts, isForeignMusicPrompts } from './workflowStore.ownership';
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

/**
 * 分集数据版本号（按分集号隔离，2026-11-15）
 *
 * 为什么必须按分集隔离：版本基准原本是**全局单份**变量，于是保存第1集时会带上
 * 第2集的版本号 → 与服务端必然 409。而 409 之后的自动重试会刷新版本号并
 * **重发同一份载荷**，把「乐观锁拦下的跨集写入」变成「盲写覆盖」
 * （生产事故：第1集 12 个片段被一次空数组载荷物理删除）。
 * 按分集隔离后，基准与目标行始终一一对应，冲突才是真冲突。
 */
const episodeDataVersions = new Map<number, number>();

/**
 * 各分集「上次成功保存的片段数」（会话内）
 *
 * 用途：识别「本来有片段、这次却带着空数组来保存」的异常保存。
 * SaveGuard 的快照是全局单份且刷新即失效，挡不住刷新后的第一次保存
 * （生产事故：第1集 12 个片段被空数组载荷物理删除）。
 *
 * ⚠️ 键必须是 **projectId:episodeNumber**（2026-11-21 复审 #5）：
 *   旧实现只按分集号做键（`Map<number, number>`）⇒ **不区分项目、且全文件无任何 clear**
 *   ⇒ 项目 A 的第 1 集保存过 12 个片段 → 切到项目 B 的第 1 集（尚无片段）
 *   ⇒ knownCount=12 ⇒ 判「片段数由 12 变为 0」⇒ **拒绝保存**（静默拒存）
 *   ⇒ 手动保存与自动保存双双失败、allSaved=false ⇒ 本地缓存也不写
 *   ⇒ 用户在该集写的剧本/梗概**刷新即丢**。
 */
const knownFragmentCounts = new Map<string, number>();

/** 片段数基准的键：项目 + 分集号 */
const fragmentCountKey = (
  projectId: string | undefined,
  episodeNumber: number,
): string => `${projectId ?? 'unknown'}:${episodeNumber}`;

/**
 * 清除某集「上次成功保存的片段数」基准
 *
 * 必须在两处调用（否则同号分集重建后仍被旧基准拦住）：
 * · 删除分集成功
 * · 新建分集（同号重建）
 */
export function clearKnownFragmentCount(
  projectId: string | undefined,
  episodeNumber: number,
): void {
  knownFragmentCounts.delete(fragmentCountKey(projectId, episodeNumber));
}

/** 取当前 store 指向的分集号（用于无参调用的兜底） */
function getCurrentEpisodeNumberSafe(): number {
  return getWorkflowStoreSync()?.getState()?.currentEpisodeNumber ?? 1;
}

export function setEpisodeDataVersion(v: number | undefined, episodeNumber?: number) {
  const ep = episodeNumber ?? getCurrentEpisodeNumberSafe();
  if (v === undefined) episodeDataVersions.delete(ep);
  else episodeDataVersions.set(ep, v);
}
export function getEpisodeDataVersion(episodeNumber?: number): number | undefined {
  return episodeDataVersions.get(episodeNumber ?? getCurrentEpisodeNumberSafe());
}
/** 强制覆盖：清除本地版本基准，下一次保存不带 expectedVersion，直接覆盖服务端数据（用户在冲突弹窗选择「强制覆盖」时调用） */
export function clearEpisodeDataVersion(episodeNumber?: number) {
  if (episodeNumber === undefined) episodeDataVersions.clear();
  else episodeDataVersions.delete(episodeNumber);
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
 * 用于区分「本地版本残留过期」（刷新后重试可成功）与「真实跨端冲突」（刷新后仍 409）。
 *   返回 false 或抛错 → **放弃重试**（重发同一份载荷到可能不属于它的行 = 盲写覆盖，
 *   生产事故：409 的跨集写入被重试改写成成功覆盖，见 updates/2026-11-15-ep1-fragments-lost.md）
 * options.silentConflict：true 时重试耗尽后不弹「保存冲突」（用于防抖自动保存——
 * 视频生成完成瞬间与其他端保存竞争最激烈，自动保存冲突静默留给下次变更重试，
 * 用户无感知；手动保存仍弹窗让用户决策） */
async function saveWithRetry<T>(
  label: string,
  saveFn: () => Promise<T>,
  options?: {
    retryOnConflict?: boolean;
    onBeforeRetry?: () => Promise<void | boolean>;
    silentConflict?: boolean;
    /**
     * 最终失败时的钩子（2026-11-21 复审 #6）：用于识别「404 = 服务端确认该集已不存在」
     * ⇒ 登记 confirmed-gone ⇒ 后续对账把该集从清单剔除。
     */
    onError?: (err: unknown) => void;
  },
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
            const proceed = await options.onBeforeRetry();
            if (proceed === false) {
              console.error(`[workflowStore] ${label} 重试前校验未通过，放弃重试（避免盲写覆盖）`);
              break;
            }
          } catch (refreshErr) {
            // 刷新失败 → 不再盲目重发同一份载荷（重试也只会重复 409）
            console.warn(`[workflowStore] ${label} 重试前刷新失败，放弃重试:`, refreshErr);
            break;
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

  // 最终失败：把错误交给调用方的钩子（如 404 → confirmed-gone 登记）
  if (options?.onError) {
    try {
      options.onError(lastError);
    } catch (hookErr) {
      console.warn(`[workflowStore] ${label} 失败钩子执行异常:`, hookErr);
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

/**
 * 回读服务端已保存的音乐提示词并带回载荷（避免整列替换把本项目自己的提示词抹掉）
 *
 * 只带回**归属正确**的（本项目的）提示词；服务端存的若是别项目的残留，同样不带回。
 * 回读失败时保持「不带 musicPrompts」——宁可丢提示词，也不写入别项目的数据。
 */
async function restoreServerMusicPrompts(
  projectId: string,
  category: string,
  projectData: Record<string, any>,
): Promise<void> {
  try {
    const res = await projectSyncApi.getProjectData(projectId, category);
    if (!res?.success) return;
    const responseData = res.data as any;
    const saved = responseData?.projectData?.data || responseData?.data || {};
    const savedMusic = saved?.musicPrompts;
    if (!savedMusic) return;
    if (isForeignMusicPrompts((savedMusic as any)?.projectId, projectId)) {
      console.warn(
        `[saveProjectData] 服务端存的音乐提示词归属项目 ${(savedMusic as any)?.projectId}，不带回`,
      );
      return;
    }
    projectData.musicPrompts = savedMusic;
  } catch (e) {
    console.warn('[saveProjectData] 回读服务端音乐提示词失败，本次不写入 musicPrompts', e);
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
  // ★归属校验（2026-11-23）：服务端保存路径此前**没有**校验 ——
  //   只挡了本地缓存，服务端 creator_project_data 行仍会被写入别项目的
  //   musicPrompts ⇒ 下次加载的权威来源被污染 ⇒ 串台未根治。
  //   与本地缓存 / beforeunload 备份共用同一份公共函数（workflowStore.ownership.ts）。
  const foreignStripped = stripForeignMusicPrompts(projectData, projectId);
  if (foreignStripped) {
    // 服务端是**整列替换**：直接不带 musicPrompts 会把本项目**自己**已存的提示词一起抹掉。
    // → 回读服务端现值原样带回（只带回归属正确的，别项目的残留绝不带回）。
    await restoreServerMusicPrompts(projectId, category, projectData);
  }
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
    // 同上：服务端保存路径统一做归属校验，别项目的音乐提示词不写入
    stripForeignMusicPrompts(projectData, projectId);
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

  // ===== 载荷归属校验（2026-11-15，最关键的一道闸）=====
  // 目标行 id 是按**分集号**从 episodeIdMap 取的，载荷却来自 state。
  // 只要 state 里装的是别的分集的数据，就会把 A 集的载荷写进 B 集的行；
  // 若该载荷的 episodes 为空数组，后端会把 B 集的片段**物理删除**
  // （生产事故：第1集 12 个片段被第2集的空载荷删除）。
  // episodeDataOwner 由所有「装载分集数据」的路径写入（0 = 无归属，清库态）。
  const owner = (state as any).episodeDataOwner;
  if (typeof owner === 'number' && owner > 0 && owner !== episodeNumber) {
    console.error(
      `[saveEpisodeData] 拒绝跨集写入：载荷归属第${owner}集 ≠ 目标第${episodeNumber}集` +
      `（projectId=${projectId}）`,
    );
    return false;
  }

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
        // 关键：分集号清单必须同步补上——只补 id 映射会让「分集清单」永远缺这一集，
        // 分集 tab 里看不到它，而「新建分集」的分集号取自清单 → 下一个新集又把
        // 已存在的分集号用一遍，后端幂等接口返回旧行（重复数据）。
        const rawList = Array.isArray(episodeInfo.episodes) ? episodeInfo.episodes : [];
        const updatedList = Array.from(new Set([...rawList, episodeNumber])).sort(
          (a: number, b: number) => a - b,
        );
        userStorage.setItem(`shotlib_episode_list_${projectId}`, JSON.stringify({
          ...episodeInfo,
          episodes: updatedList,
          episodeIdMap: updatedIdMap,
        }));
        console.log(`[saveEpisodeData] 已补齐分集清单: episodes=${updatedList.join(',')}`);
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

    // ===== 片段数骤降拦截（2026-11-15，SaveGuard 的会话内补强）=====
    // SaveGuard 的快照是**全局单份 + 仅会话内**，刷新后即失效，
    // 于是「本该有 12 个片段的集，保存时却带着空数组」这种异常保存会被放行
    // （生产事故：第1集 12 个片段被空数组载荷删除）。
    // 这里按**项目+分集**记住「上次成功保存的片段数」：由 N>0 变 0 且没有显式清空意图
    // → 不发 episodes 段（服务端片段保持不动）。
    const fragCount = Array.isArray(episodeData.episodes) ? episodeData.episodes.length : 0;
    const knownCount = knownFragmentCounts.get(
      fragmentCountKey(projectId, episodeNumber),
    );
    const isClearIntent = episodeData.episodesIntent === 'clear';
    const fragmentDropBlocked =
      fragCount === 0 &&
      !isClearIntent &&
      typeof knownCount === 'number' &&
      knownCount > 0;
    if (fragmentDropBlocked) {
      console.error(
        `[saveEpisodeData] 拦截分集数据保存：第${episodeNumber}集片段数由 ${knownCount} 变为 0（无清空意图）` +
          `⇒ 不发 episodes 段（服务端片段保持不动）；本集其余内容（剧本/梗概）继续保存`,
      );
      // ⚠️ 只拦截 **episodes 段**，不连带跳过剧本保存（2026-11-21 复审 #5）：
      //   旧实现直接 `return false` ⇒ 连剧本/梗概也保存不了 ⇒ allSaved=false
      //   ⇒ 本地缓存也不写 ⇒ 用户在该集写的剧本/梗概**刷新即丢**。
      //   ⚠️ 但 episodeSaved 仍为 false ⇒ allSaved=false ⇒ **不写本地缓存**：
      //   本地缓存是导出链路的**优先源**（useWorkflowSync.ts:403 缓存优先、服务端兜底），
      //   写入 episodes:[] 会让导出丢掉服务端那 12 个片段。
      episodeSaved = false;
    } else {
      console.log('[导入诊断-E] saveEpisodeData', { episodeNumber, episodeId, dataEps: episodeData.episodes?.length, stateEps: state.episodes?.length, hasDerive: episodeData.episodes?.some((e:any)=>e.title?.includes('衍生')), titles: episodeData.episodes?.map((e:any)=>e.title) });
      const result = await saveWithRetry(
        '分集数据',
        () =>
          projectSyncApi.saveDramaEpisodeData(episodeId!, {
            data: episodeData,
            // 版本基准按分集取（2026-11-15）：全局单份基准会让「用第2集的版本号
            // 写第1集的行」必然 409，而 409 后的自动重试会把拦截变成盲写
            expectedVersion: getEpisodeDataVersion(episodeNumber),
          }),
        {
          // ⚠️ 404 = 服务端**权威确认**「该集已不存在」（别的端删了 / 本地 id 陈旧）
          //   ⇒ 登记 confirmed-gone ⇒ 后续对账从清单里剔除（#6）
          //   否则该集号永久留在 tab 栏 ⇒ 用户点进去 404、保存也 404
          //   ⇒ allSaved=false ⇒ 本地缓存不写 ⇒ **切集时内存里的编辑被整体覆盖，编辑彻底丢失**。
          onError: (err) => {
            const status = (err as any)?.status;
            if (status === 404) {
              markEpisodeConfirmedGone(projectId, episodeNumber);
            }
          },
          // 409 时先重新拉取服务端版本号再重试：新建分集后本地可能残留上一集的
          // 版本基准（如 v88 对服务端 v1），属于本地基准过期，刷新后即可保存成功；
          // 刷新后仍 409 才是真实跨端冲突，走 conflictCallback（自动保存来源静默抑制）
          retryOnConflict: true,
          silentConflict: options?.silentConflict,
          onBeforeRetry: async () => {
            // 重试前重新自证载荷归属：归属不符说明这次保存本来就不该发生，
            // 刷新版本号再重发只会把错误载荷写进别人的行（生产事故的一环）
            const liveOwner = (getWorkflowStoreSync()?.getState() as any)?.episodeDataOwner;
            if (typeof liveOwner === 'number' && liveOwner > 0 && liveOwner !== episodeNumber) {
              throw new Error(
                `[saveEpisodeData] 拒绝重试：载荷归属第${liveOwner}集 ≠ 目标第${episodeNumber}集`,
              );
            }
            const res = await projectSyncApi.getDramaEpisode(episodeId!);
            // 响应层级：unpack 后为 { success, data: { episode, episodeData, scenes } }
            const freshVersion =
              (res as any)?.data?.episodeData?.version ??
              (res as any)?.data?.data?.episodeData?.version;
            if (typeof freshVersion === 'number') {
              console.warn(
                `[saveEpisodeData] 409 后刷新版本基准: ${getEpisodeDataVersion(episodeNumber)} -> ${freshVersion}`,
              );
              setEpisodeDataVersion(freshVersion, episodeNumber);
            } else {
              console.warn(
                `[saveEpisodeData] 409 后未能取到服务端版本号（响应结构异常），不刷新基准`,
              );
            }
            // ===== 保护服务端「正在生成中」的片段（2026-11-18，关键）=====
            // 409 = 本页载荷已陈旧（另一标签页/另一端先保存过）。旧逻辑刷新版本号后
            // **原样重发陈旧载荷** → 静默覆盖对方的修改。实测形态（build 环境）：
            //   标签页A 点「重新生成」→ 服务端片段状态=生成中(视频URL已清空)；
            //   标签页B（同一集、内存是旧快照）保存 → 409 → 刷新版本号 → 原样重发
            //   → 服务端片段被覆盖回「旧视频 + 旧 videoTaskId」；
            //   标签页A 随后整集重载 → 旧视频复活 → 在途任务被 reconcile 用旧视频
            //   误判完成（用户观感：重新生成直接生成成功、另一个片段的任务也结束）。
            // 规则：服务端该片段处于生成中(videoTaskStatus='processing')而本地不是
            //   → 本次保存**不得改动**该片段的视频运行期字段，保留服务端版本。
            //   （只保护视频运行期字段，脚本/分镜等其他编辑仍按本页保存。）
            try {
              const serverEpisodeData =
                (res as any)?.data?.episodeData?.data ??
                (res as any)?.data?.data?.episodeData?.data;
              const serverEpisodes = Array.isArray(serverEpisodeData?.episodes)
                ? serverEpisodeData.episodes
                : [];
              const localEpisodes = Array.isArray(episodeData.episodes) ? episodeData.episodes : [];
              let protectedCount = 0;
              for (const srvEp of serverEpisodes) {
                if (!srvEp?.id) continue;
                if (srvEp.videoTaskStatus !== 'processing') continue; // 服务端不在生成中 → 无需保护
                const localEp = localEpisodes.find((e: any) => e?.id === srvEp.id);
                if (!localEp) continue; // 本地没有该片段：不凭空新增
                if (localEp.videoTaskStatus === 'processing') continue; // 本地也在生成中 → 以本地为准
                // ★ 本地已经是**同一任务**的完成结果 → 必须以本地为准（复核发现）：
                //   完成写回只清 videoTaskStatus、保留 videoTaskId → 本地(有视频+同一
                //   videoTaskId)与服务端的「生成中」快照指向同一次生成，本地是**更新的**结果。
                //   若此时用服务端的「生成中」覆盖本地 → 刚生成的视频被回滚成「生成中且无视频」
                //   → 产物丢失（服务端保存的是「生成中」状态，刷新后片段回到空视频）。
                const srvTaskId = srvEp.videoTaskId;
                const localTaskId = localEp.videoTaskId;
                if (
                  localEp.generatedVideoUrl &&
                  srvTaskId &&
                  localTaskId &&
                  srvTaskId === localTaskId
                ) {
                  console.warn(
                    `[saveEpisodeData] 409 重试：片段 ${srvEp.id} 本地已是同一任务(${String(srvTaskId).slice(0, 8)})的完成结果，保留本地视频（不回滚为服务端「生成中」）`,
                  );
                  continue;
                }
                localEp.generatedVideoUrl = srvEp.generatedVideoUrl;
                localEp.generatedVideoAssetId = srvEp.generatedVideoAssetId;
                localEp.videoTaskId = srvEp.videoTaskId;
                localEp.videoTaskStatus = srvEp.videoTaskStatus;
                localEp.videoTaskError = srvEp.videoTaskError;
                localEp.isGenerating = srvEp.isGenerating;
                localEp.videoGenerationProgress = srvEp.videoGenerationProgress;
                localEp.generatedVideos = Array.isArray(srvEp.generatedVideos)
                  ? srvEp.generatedVideos
                  : localEp.generatedVideos; // 服务端没有历史数组时保留本地（不因 undefined 抹掉历史）
                protectedCount++;
              }
              if (protectedCount > 0) {
                console.warn(
                  `[saveEpisodeData] 409 重试：保留服务端 ${protectedCount} 个「生成中」片段的视频运行期状态（防跨标签页旧快照覆盖正在生成的片段）`,
                );
              }
            } catch (mergeErr: any) {
              console.warn(`[saveEpisodeData] 生成中片段保护计算失败（不影响保存）: ${mergeErr?.message}`);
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
        setEpisodeDataVersion(savedVersion, episodeNumber);
      }
      // 记住本集「已保存的片段数」（会话内），供下一次保存做骤降拦截
      if (episodeSaved) {
        knownFragmentCounts.set(
          fragmentCountKey(projectId, episodeNumber),
          fragCount,
        );
      }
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
  const liveState = getWorkflowStoreSync()?.getState();
  const liveEpisode = liveState?.currentEpisodeNumber;
  if (liveEpisode && episodeNumber !== liveEpisode) {
    console.error(
      `[saveToServer] 阻止跨分集写入：目标第${episodeNumber}集 ≠ store当前第${liveEpisode}集`,
    );
    return false;
  }

  // 防线1b（载荷归属校验，2026-11-15）：
  // 「分集号」只是指针，「store 里装的是哪一集的数据」是另一件事 —— 两者会错位
  // （例如挂载期 React 的分集号还是初值 1，而 store 里留着上一轮会话的第2集数据）。
  // 错位时按分集号保存 = 把别集的载荷写进本集的行；若载荷的 episodes 为空数组，
  // 后端会**物理删除本集片段**（生产事故：第1集 12 个片段被删）。
  // episodeDataOwner 由所有装载分集数据的路径写入，与分集号不一致一律拒绝。
  const owner = (state as any).episodeDataOwner;
  if (typeof owner === 'number' && owner > 0 && owner !== episodeNumber) {
    console.error(
      `[saveToServer] 阻止跨集写入：载荷归属第${owner}集 ≠ 目标第${episodeNumber}集`,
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
  const episodeNumber = state.currentEpisodeNumber ?? 1;
  const episodeData = extractEpisodeData(state, episodeNumber);
  try {
    const saved = await projectSyncApi.saveDramaEpisodeData(episodeId, {
      data: episodeData,
      expectedVersion: getEpisodeDataVersion(episodeNumber),
    });
    // unpack 后 version 在 data 层（同 saveEpisodeData）
    const savedVersion = (saved as any)?.data?.version;
    if (typeof savedVersion === 'number') {
      setEpisodeDataVersion(savedVersion, episodeNumber);
    }
    markSaved();
  } catch (e) {
    console.error('[saveDramaEpisodeToServer] failed:', e);
  }
}
