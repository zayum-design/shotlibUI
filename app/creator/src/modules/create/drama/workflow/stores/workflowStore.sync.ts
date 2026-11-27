/**
 * workflowStore.sync.ts — 后端同步、自动保存、全局事件监听
 *
 * 此文件为聚合入口，实际逻辑已拆分到：
 * - workflowStore.sync.persist.ts — 本地持久化与保存前校验
 * - workflowStore.sync.load.ts     — 从后端加载数据
 * - workflowStore.sync.save.ts     — 后端保存与防抖保存
 * - workflowStore.sync.episode.ts  — 分集后端操作
 */
export {
  persistWorkflowState,
  hasValidWorkflowData,
  isUnsyncedImageUrl,
  hasUnsyncedImages,
} from './workflowStore.sync.persist';

export {
  loadWorkflowFromServer,
  isLoadingFromServer,
} from './workflowStore.sync.load';

export {
  saveToServer,
  saveProjectData,
  saveCharacterSceneAssets,
  saveEpisodeData,
  saveDramaEpisodeToServer,
  cancelDebouncedSave,
  debouncedSave,
  flush,
  getUnsavedChanges,
  markSaved,
  markUnsaved,
  setSaveConflictCallback,
} from './workflowStore.sync.save';

export {
  ensureDramaEpisode,
  loadDramaEpisodeFromServer,
  loadAllEpisodesFromServer,
} from './workflowStore.sync.episode';

// 静态导入用于 beforeunload 同步写 localStorage（纯函数，无循环依赖）
import { extractProjectData, extractEpisodeData, isEpisodeRecentlyDeleted } from './workflowStore.storage';
import { stripForeignMusicPrompts } from './workflowStore.ownership';
import { getProjectAssetsKey, getEpisodeDataKey, getScriptAssetKey } from '../utils/workflowUtils';
import { userStorage } from '@/shared/utils/userScopedStorage';

// ========== 自动保存机制 ==========
(async () => {
  const { useWorkflowStore } = await import('./workflowStore');
  const loadModule = await import('./workflowStore.sync.load');
  const { markUnsaved, debouncedSave } = await import('./workflowStore.sync.save');
  /** 重复片段探测:上次 episodes 的 id 签名(变化才检测,避免进度 tick 空转) */
  let duplicateProbePrevSig = '';

  useWorkflowStore.subscribe((state) => {
    // 使用模块命名空间引用，每次读取当前值，避免闭包捕获固定值
    if (loadModule.isLoadingFromServer) return;
    // 生成中跳过自动保存：视频进度计时器每秒 set() 更新进度会触发本订阅，
    // 生成期间等同于每秒一次防抖保存、版本号持续 +1——多标签页/多端共存时
    // 交替保存互相推高版本，后保存方连续 409 重试耗尽弹「保存冲突」
    //（视频完成时保存爆发竞争最激烈，表现为每次生成完成必弹 409）。
    // 完成/提交等关键节点有显式保存（saveToServer）兜底，跳过期间不丢数据。
    if (state.episodes?.some((e) => e.isGenerating)) return;
    // 重复片段探测:episodes 数组新增/重排时,同标题但不同 id 的条目即为
    // 「双任务/占位错串」的源头(两个 id 各提交一次)。打印完整调用栈定位创建点
    const sig = (state.episodes || []).map((e) => e.id).join(',');
    if (sig !== duplicateProbePrevSig) {
      duplicateProbePrevSig = sig;
      const byTitle = new Map<string, string[]>();
      for (const e of state.episodes || []) {
        const t = (e.title || '').trim();
        if (!t) continue;
        const list = byTitle.get(t) || [];
        list.push(e.id);
        byTitle.set(t, list);
      }
      for (const [t, ids] of byTitle) {
        if (ids.length > 1) {
          console.error(
            `[重复片段探测] 标题「${t}」有 ${ids.length} 个不同 id 条目: ${ids.join(' , ')}\n创建调用栈:`,
            new Error('stack').stack,
          );
        }
      }
    }
    markUnsaved();
    debouncedSave(loadModule.isLoadingFromServer);
  });
})();

// ========== 全局事件监听 ==========
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (event) => {
    // 先阻止默认行为，显示确认对话框
    event.preventDefault();
    // @ts-ignore
    event.returnValue = '';

    // beforeunload 是同步事件，不能使用 async/await
    // 同步写 localStorage 作为备份（使用与 persistWorkflowState 相同的字段结构）
    try {
      const state = (() => {
        try {
          const wfStore = (window as any).__shotlib_workflow_store;
          return wfStore?.getState?.();
        } catch {
          return null;
        }
      })();
      if (!state) return;
      const projectId = state.currentProjectId;
      const episodeNumber = state.currentEpisodeNumber ?? 1;
      if (projectId && projectId !== 'default') {
        try {
          const assetsData = extractProjectData(state);
          assetsData.characters = state.characters;
          assetsData.scenes = state.scenes;
          assetsData.props = state.props;
          // ★归属校验（2026-11-23）：beforeunload 备份也是一条**写路径** ——
          //   此前只挡了本地缓存与（新增的）服务端保存，备份路径漏了 ⇒
          //   别的项目的音乐提示词被写进本项目的缓存键，下次加载即串台。
          //   三条写路径共用同一份公共函数（workflowStore.ownership.ts）。
          stripForeignMusicPrompts(assetsData, projectId);
          // 同步写入 localStorage（beforeunload 中不能用 async/IndexedDB）
          // 必须用 userStorage（带用户前缀 sl_u{id}_），与读取方 loadProjectAssetsFromStorage 一致，
          // 否则备份写到无前缀裸 key 永远读不回来
          userStorage.setItem(getProjectAssetsKey(projectId), JSON.stringify(assetsData));
          // 关键：刚被删除的分集不再回写分集级缓存——
          // 删除流程的异步窗口内 store 还指向被删分集，此时关页会把旧数据写回缓存，
          // 该分集下次加载就会「复活」（删了又冒出来 / 重复数据）。
          if (isEpisodeRecentlyDeleted(projectId, episodeNumber)) {
            console.warn(
              `[workflowStore] beforeunload: 第${episodeNumber}集刚被删除，跳过分集缓存回写`,
            );
            return;
          }
          const episodeData = extractEpisodeData(state, episodeNumber);
          userStorage.setItem(getEpisodeDataKey(projectId, episodeNumber), JSON.stringify(episodeData));
          if (state.script) {
            userStorage.setItem(getScriptAssetKey(projectId, episodeNumber), JSON.stringify({ script: state.script }));
          }
        } catch (e) {
          console.error('[workflowStore] beforeunload localStorage backup failed:', e);
        }
      }
    } catch (e) {
      console.error('[workflowStore] beforeunload save failed:', e);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      // visibilitychange 是异步友好的，浏览器会等待微任务完成后才真正隐藏页面
      (async () => {
        try {
          const { useWorkflowStore } = await import('./workflowStore');
          const state = useWorkflowStore.getState();
          const projectId = state.currentProjectId;
          const episodeNumber = state.currentEpisodeNumber ?? 1;
          if (projectId && projectId !== 'default') {
            const { persistWorkflowState } = await import('./workflowStore.sync.persist');
            const { saveToServer } = await import('./workflowStore.sync.save');
            persistWorkflowState(projectId, episodeNumber, state);
            // origin=auto：切后台触发的自动保存，409 冲突静默抑制弹窗（用户不可见场景不打扰）
            saveToServer(state, episodeNumber, { origin: 'auto' });
          }
        } catch (e) {
          console.error('[workflowStore] visibilitychange save failed:', e);
        }
      })();
    }
  });
}
