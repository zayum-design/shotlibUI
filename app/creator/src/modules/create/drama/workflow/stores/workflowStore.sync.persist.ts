/**
 * workflowStore.sync.persist.ts — 本地持久化与保存前校验
 */
import { saveGuard, SaveRiskLevel } from '../utils/workflowSaveGuard';
import {
  PROJECT_DATA_FIELDS,
  extractProjectData,
  extractEpisodeData,
  saveProjectAssetsToStorage,
  saveEpisodeDataToStorage,
  saveScriptToStorage,
} from './workflowStore.storage';
import type { WorkflowState } from './workflowStore';
import { stripForeignMusicPrompts } from './workflowStore.ownership';

// 延迟导入 useWorkflowStore 避免循环依赖
const getWorkflowStore = async () => {
  const { useWorkflowStore } = await import('./workflowStore');
  return useWorkflowStore;
};

/** 页面加载时间戳，用于防抖保存的冷却期 */
const pageLoadTime = Date.now();
const SAVE_COOLDOWN_MS = 3000;

/** 判断状态是否包含有效创作数据 */
export function hasValidWorkflowData(state: WorkflowState): boolean {
  const hasContent =
    (state.script && state.script.trim().length > 0) ||
    (state.characters && state.characters.length > 0) ||
    (state.scenes && state.scenes.length > 0) ||
    (state.episodes && state.episodes.length > 0) ||
    (state.topic && state.topic.trim().length > 0) ||
    (state.audioAssets && state.audioAssets.length > 0);
  console.log(`[debug001] hasValidWorkflowData: ${!!hasContent}, script=${state.script?.length ?? 0}, chars=${state.characters?.length ?? 0}, scenes=${state.scenes?.length ?? 0}, eps=${state.episodes?.length ?? 0}, topic=${state.topic?.length ?? 0}, audio=${state.audioAssets?.length ?? 0}`);
  return !!hasContent;
}

/**
 * OSS 自定义域名（构建期注入，必须与后端 OSS_CUSTOM_DOMAIN 一致）。
 * 绑定 CNAME 后 OSS 地址不再含 aliyuncs.com，需显式识别，否则已同步的素材
 * 会被误判为「未同步」，导致每次保存都把全部素材重新上传一遍。
 */
const OSS_CUSTOM_DOMAIN = (import.meta.env.VITE_OSS_CUSTOM_DOMAIN || '').trim();

/** 归一化站点根地址：去空白、去末尾斜杠、补 https:// 协议（与后端 normalizeCloudBaseUrl 同构） */
function normalizeCloudBaseUrl(raw: string): string {
  const value = (raw || '').trim();
  if (!value) return '';
  const withScheme = value.includes('://') ? value : `https://${value}`;
  return withScheme.replace(/\/+$/, '');
}

/**
 * 判断 URL 是否指向指定的自定义域名（与后端 isCustomDomainUrl 同构）：
 * hostname 精确比对（防 cdn.x.com.evil.com 这类后缀伪装），
 * 自定义域名带路径前缀时路径也必须命中该前缀——前后端口径必须一致，
 * 否则后端认得、前端不认，仍会退化成每次保存全量重传。
 */
function isCustomDomainUrl(url: string, domain: string): boolean {
  const base = normalizeCloudBaseUrl(domain);
  if (!base || !url) return false;
  let target: URL;
  let baseUrl: URL;
  try {
    target = new URL(url);
    baseUrl = new URL(base);
  } catch {
    return false;
  }
  if (target.hostname.toLowerCase() !== baseUrl.hostname.toLowerCase()) {
    return false;
  }
  const basePath = baseUrl.pathname.replace(/\/+$/, '');
  if (basePath && !target.pathname.startsWith(basePath)) {
    return false;
  }
  return true;
}

/** 判断 URL 是否为尚未同步到云端的临时地址 */
export function isUnsyncedImageUrl(url: string | undefined): boolean {
  if (!url || !url.startsWith('http')) return false;
  // 云存储地址已同步
  if (url.includes('aliyuncs.com')) return false;
  if (url.includes('amazonaws.com')) return false;
  if (url.includes('cos.')) return false;
  // OSS 自定义域名地址已同步（绑定 CNAME 后不再含 aliyuncs.com）
  if (isCustomDomainUrl(url, OSS_CUSTOM_DOMAIN)) return false;
  // 本地 uploads 目录 URL（来自 AiAssetProxyService.uploadToLocal）已可访问，无需同步
  if (url.includes('/uploads/ai-assets/')) return false;
  // workspace API URL 已可通过 WorkspaceController 访问，无需同步
  if (url.includes('/api/workspace/')) return false;
  return true;
}

/** 检查状态中是否存在尚未同步到云端的图片 */
export function hasUnsyncedImages(state: WorkflowState): boolean {
  for (const char of state.characters || []) {
    for (const img of char.avatarImages || []) {
      if (isUnsyncedImageUrl(img.imageUrl)) return true;
    }
    for (const img of char.multiViewImages || []) {
      if (isUnsyncedImageUrl(img.imageUrl)) return true;
    }
    for (const img of char.fullBodyImages || []) {
      if (isUnsyncedImageUrl(img.imageUrl)) return true;
    }
  }
  for (const scene of state.scenes || []) {
    for (const url of scene.imageUrls || []) {
      if (isUnsyncedImageUrl(url)) return true;
    }
  }
  for (const ep of state.episodes || []) {
    if (isUnsyncedImageUrl(ep.firstFrameImageUrl)) return true;
    if (isUnsyncedImageUrl(ep.lastFrameImageUrl)) return true;
    if (isUnsyncedImageUrl(ep.generatedVideoUrl)) return true;
    for (const shot of ep.shots || []) {
      if (isUnsyncedImageUrl(shot.referenceImageUrl)) return true;
    }
  }
  for (const asset of state.audioAssets || []) {
    if (isUnsyncedImageUrl(asset.audioUrl)) return true;
    if (isUnsyncedImageUrl(asset.coverUrl)) return true;
  }
  return false;
}

/** 持久化当前状态（项目资产 + 分集数据） */
export async function persistWorkflowState(
  projectId: string,
  episodeNumber: number,
  stateOverride?: WorkflowState
) {
  const useWorkflowStore = await getWorkflowStore();
  const state = stateOverride ?? useWorkflowStore.getState();

  const riskReport = saveGuard.validateSave(state);
  if (riskReport.level === SaveRiskLevel.BLOCKED) {
    console.warn('[workflowStore] persistWorkflowState: SaveGuard 阻止保存:', riskReport.message);
    return;
  }

  if (!hasValidWorkflowData(state)) {
    console.log('[workflowStore] persistWorkflowState: 状态无有效数据，跳过 localStorage 同步');
    return;
  }

  const assets = extractProjectData(state);

  // ★归属校验（项目级，2026-11-21）：音乐提示词若属于**别的项目**
  //   （切/新建项目时内存里残留着上一个项目的 musicPrompts），
  //   绝不能写进当前项目 —— 否则新建项目会被污染上一个项目的提示词，
  //   下次打开该项目就会看到不属于自己的音乐提示词。
  //   校验逻辑抽到公共函数（workflowStore.ownership.ts），
  //   本地缓存 / 服务端保存 / beforeunload 备份三条写路径共用同一份实现。
  stripForeignMusicPrompts(assets, projectId);

  // 归属校验（2026-11-15）：载荷归属的分集号与要写入的缓存键不一致时，
  // **不写分集缓存** —— 写下去就是把 A 集的载荷塞进 B 集的缓存键，
  // 下次加载会把串集数据当本集数据载入（生产事故链的一环：
  // 第1集缓存被写成第2集的数据，随后自动保存把第2集载荷写进第1集的行）。
  const owner = (state as any).episodeDataOwner;
  if (typeof owner === 'number' && owner > 0 && owner !== episodeNumber) {
    console.error(
      `[persistWorkflowState] 拒绝写分集缓存：载荷归属第${owner}集 ≠ 目标第${episodeNumber}集`,
    );
    return;
  }

  // 必须传 episodeNumber 覆盖：extractEpisodeData 默认用 state.currentEpisodeNumber，
  // 而下面写缓存用的是传入的 episodeNumber —— 两者不一致时会把 A 集的载荷
  // 写进 B 集的缓存键（切集/新建集窗口期），下次加载即读到串集的数据
  // （生产事故链的一环：第1集缓存被写成第2集的数据）。
  const episode = extractEpisodeData(state, episodeNumber);
  // 缓存归属标记：写缓存时记录「这份数据属于第几集」，读取时据此判定串集污染
  // （loadWorkflowFromCache 会丢弃归属不符的缓存）。
  episode.episodeDataOwner = episodeNumber;

  let category = 'drama';
  try {
    const { useProjectStore } = await import('@/shared/stores/projectStore');
    const project = useProjectStore.getState().getCurrentProject();
    if (project) category = project.category;
  } catch { /* ignore */ }
  const isDramaMode = ['drama', 'advertisement', 'novel'].includes(category);

  if (isDramaMode) {
    // 关键修复：characters/scenes 是项目级资产（episode_number=0），
    // 统一写入项目级 localStorage key，不再按分集存储。
    saveProjectAssetsToStorage(projectId, assets).catch(() => {});
  } else {
    saveProjectAssetsToStorage(projectId, assets).catch(() => {});
  }

  saveEpisodeDataToStorage(projectId, episodeNumber, episode).catch(() => {});
  saveScriptToStorage(projectId, episodeNumber, state.script || '').catch(() => {});

  saveGuard.recordSnapshot(state);
}
