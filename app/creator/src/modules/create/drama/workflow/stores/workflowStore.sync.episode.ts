/**
 * workflowStore.sync.episode.ts — 分集数据后端操作
 */
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { userStorage } from '@/shared/utils/userScopedStorage';
import { idbStorage } from '@/shared/utils/indexedDbStorage';
import { getEpisodeDataKey } from '../utils/workflowUtils';
import { isEpisodeTombstoned } from './workflowStore.storage';

/** 自动创建后端分集（如果不存在） */
export async function ensureDramaEpisode(
  projectId: string,
  episodeNumber: number
): Promise<string | null> {
  try {
    const listRes = await projectSyncApi.getDramaEpisodes(projectId);
    if (listRes.success && Array.isArray(listRes.data)) {
      const existing = (listRes.data as any[]).find((ep: any) => ep.episode_number === episodeNumber);
      if (existing?.id) {
        console.log(`[workflowStore] 分集已存在: episodeNumber=${episodeNumber}, id=${existing.id}`);
        return existing.id;
      }
    }

    // 关键：刚被删除的分集不得在此被重建。
    // 删除分集后它的 episodeId 会从分集清单移除，于是任何一次针对该分集的保存
    // 都会落到本函数（兜底自动创建）—— 若不拦一道，别的标签页停在被删分集上时
    // 其自动保存会把刚删掉的分集在后端重新建出来（删除后残留）。
    if (isEpisodeTombstoned(projectId, episodeNumber)) {
      console.warn(
        `[workflowStore] 第${episodeNumber}集已被删除（墓碑期内），拒绝自动重建（请切到其它分集）`,
      );
      return null;
    }

    const createRes = await projectSyncApi.createDramaEpisode({
      project_id: projectId,
      episode_number: episodeNumber,
      title: `第${episodeNumber}集`,
    });
    if (createRes.success && createRes.data?.id) {
      console.log(`[workflowStore] 自动创建分集成功: episodeNumber=${episodeNumber}, id=${createRes.data.id}`);
      return createRes.data.id;
    }
  } catch (e) {
    console.error('[workflowStore] ensureDramaEpisode failed:', e);
  }
  return null;
}

/** 从后端加载指定分集数据 */
export async function loadDramaEpisodeFromServer(episodeId: string): Promise<Record<string, any> | null> {
  if (!episodeId) return null;
  try {
    const response = await projectSyncApi.getDramaEpisode(episodeId);
    if (response.success && response.data?.episodeData) {
      return response.data.episodeData.data || {};
    }
  } catch (e) {
    console.error('[workflowStore] load drama episode data failed:', e);
  }
  return null;
}

/** 从后端加载所有分集数据到 localStorage */
export async function loadAllEpisodesFromServer(projectId: string): Promise<number> {
  if (!projectId || projectId === 'default') {
    console.log('[workflowStore] loadAllEpisodesFromServer: 无效 projectId');
    return 0;
  }
  let loadedCount = 0;
  try {
    const listRes = await projectSyncApi.getDramaEpisodes(projectId);
    if (!listRes.success || !Array.isArray(listRes.data)) {
      console.log('[workflowStore] 后端无分集数据，跳过全量加载');
      return 0;
    }
    const dramaEpisodes = listRes.data as any[];
    console.log(`[workflowStore] 开始加载 ${dramaEpisodes.length} 个分集数据...`);
    for (const ep of dramaEpisodes) {
      const epNumber = ep.episode_number;
      const epId = ep.id;
      if (!epId || typeof epNumber !== 'number') continue;
      try {
        const epData = await loadDramaEpisodeFromServer(epId);
        if (epData && Object.keys(epData).length > 0) {
          const epKey = getEpisodeDataKey(projectId, epNumber);
          const serialized = JSON.stringify(epData);
          // 与 saveEpisodeDataToStorage 同模式：IndexedDB 主写（配额大），
          // localStorage 仅作降级备份。此前只写 localStorage，单集数据超过
          // 剩余配额时 QuotaExceededError 导致该集缓存整体缺失，导出空白。
          let persisted = false;
          try {
            await idbStorage.setItem(epKey, epData);
            persisted = true;
          } catch (e) {
            console.warn(`[workflowStore] 第${epNumber}集 IndexedDB 缓存写入失败:`, e);
          }
          try {
            userStorage.setItem(epKey, serialized);
            persisted = true;
          } catch (e) {
            // 配额满只是降级备份失效，idb 主缓存仍在，不视为加载失败
            console.warn(
              `[workflowStore] 第${epNumber}集 localStorage 缓存写入失败(配额，${Math.round(serialized.length / 1024)}KB):`,
              e,
            );
          }
          if (persisted) loadedCount++;
        }
      } catch (e) {
        console.warn(`[workflowStore] 加载第${epNumber}集数据失败:`, e);
      }
    }
    console.log(`[workflowStore] 全量加载完成: ${loadedCount}/${dramaEpisodes.length} 个分集`);
  } catch (e) {
    console.error('[workflowStore] loadAllEpisodesFromServer failed:', e);
  }
  return loadedCount;
}
