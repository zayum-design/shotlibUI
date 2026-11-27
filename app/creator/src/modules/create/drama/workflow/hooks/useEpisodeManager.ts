import { useState, useCallback, useRef } from 'react';
import { Modal } from 'antd';
import {
  useWorkflowStore,
  saveToServer,
  cancelDebouncedSave,
} from '@/modules/create/drama/workflow/stores/workflowStore';
import {
  flush as flushSave,
  setEpisodeDataVersion,
  getUnsavedChanges,
  clearKnownFragmentCount,
} from '@/modules/create/drama/workflow/stores/workflowStore.sync.save';
import {
  loadWorkflowFromServer,
  type WorkflowLoadResult,
} from '@/modules/create/drama/workflow/stores/workflowStore.sync.load';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { isEpisodeInRunningBatchQueue } from '@/modules/create/drama/workflow/stores/workflowStore.batchVideoQueue';
import {
  isProjectSwitched,
  resolveLoadedValue,
  resolveLoadedMusicPrompts,
} from '@/modules/create/drama/workflow/stores/workflowStore.ownership';
import { userStorage } from '@/shared/utils/userScopedStorage';
import {
  clearEpisodeStorage,
  markEpisodeDeleted,
  unmarkEpisodeDeleted,
  isEpisodeTombstoned,
  clearEpisodeConfirmedGone,
  getConfirmedGoneEpisodes,
  WORKFLOW_TAB_ID,
} from '@/modules/create/drama/workflow/stores/workflowStore.storage';
import { saveGuard } from '@/modules/create/drama/workflow/utils/workflowSaveGuard';
import { message } from '../../../../../shared/utils/message';

export interface EpisodeManagerOptions {
  setSearchParams?: (
    updater: (prev: URLSearchParams) => URLSearchParams,
    options?: { replace?: boolean },
  ) => void;
}

/** 判断错误是否为 404（分集已被别处删除 → 本地 episodeId 陈旧） */
function isNotFoundError(e: unknown): boolean {
  if (typeof e === 'object' && e !== null && (e as any).status === 404) return true;
  return e instanceof Error && e.message.includes('404');
}

/**
 * 按分集号回查后端的分集 id
 *
 * 本地 episodeIdMap 可能陈旧（分集在别处被删过/重建过），
 * 拿着陈旧 id 调删除接口会 404，该集就永远删不掉。
 */
async function findEpisodeIdByNumber(
  projectId: string,
  episodeNumber: number,
): Promise<string | null> {
  try {
    const listRes = await projectSyncApi.getDramaEpisodes(projectId);
    if (listRes.success && Array.isArray(listRes.data)) {
      const found = (listRes.data as any[]).find(
        (ep) => ep?.episode_number === episodeNumber,
      );
      return found?.id ?? null;
    }
  } catch (e) {
    console.warn('[useEpisodeManager] 按分集号回查后端失败:', e);
  }
  return null;
}

export function useEpisodeManager(
  projectId: string | undefined,
  options: EpisodeManagerOptions = {},
) {
  const { setSearchParams } = options;
  const [currentEpisode, setCurrentEpisode] = useState(1);
  const [episodeList, setEpisodeList] = useState<number[]>([1]);
  const [episodeIdMap, setEpisodeIdMap] = useState<Record<number, string>>({});
  const [isSwitchingEpisode, setIsSwitchingEpisode] = useState(false);

  // ========== 分集清单的「最新值」镜像 ==========
  // React 的 useCallback 闭包会捕获旧快照。分集清单的写回（切集/新建/删除/返回列表）
  // 都发生在异步流程里，一旦期间清单被刷新（对账后端、其它标签页广播），
  // 用闭包旧值写回就会把新分集从缓存里抹掉 —— 表现为「后端有 N 集，tab 只显示 M 集，
  // 刷新也不恢复」（生产事故：后端 10 集，页面长期只显示 8 集）。
  // 所有写回一律读 ref，保证写入的是最新清单。
  const episodeListRef = useRef<number[]>([1]);
  const episodeIdMapRef = useRef<Record<number, string>>({});
  const currentEpisodeRef = useRef<number>(1);
  episodeListRef.current = episodeList;
  episodeIdMapRef.current = episodeIdMap;
  currentEpisodeRef.current = currentEpisode;

  // 对账请求序号：并发的分集清单对账只接受最后一次发起的响应，
  // 否则「后到的旧响应」会用旧清单覆盖新清单（把新分集又抹掉）。
  const reconcileSeqRef = useRef(0);

  const { setCurrentEpisodeNumber } = useWorkflowStore();

  // 获取项目分集列表和当前分集信息
  const getProjectEpisodeInfo = useCallback((pid: string) => {
    try {
      const key = `shotlib_episode_list_${pid}`;
      const saved = userStorage.getItem(key);
      if (saved) {
        const parsed = JSON.parse(saved) as {
          episodes: number[];
          currentEpisode: number;
          episodeIdMap?: Record<number, string>;
        };
        // 去重：分集 tab 按 episodeList 渲染，列表里出现重复的分集号会渲染出
        // 两个「第N集」tab（React 还会报 duplicate key），且写回缓存后变成粘性重复
        if (Array.isArray(parsed.episodes)) {
          parsed.episodes = Array.from(new Set(parsed.episodes));
        }
        return parsed;
      }
    } catch (e) {
      console.error('Failed to read episode list:', e);
    }
    return null;
  }, []);

  const saveProjectEpisodeInfo = useCallback(
    (
      pid: string,
      episodes: number[],
      currentEp: number,
      idMap?: Record<number, string>,
    ) => {
      try {
        const key = `shotlib_episode_list_${pid}`;
        // 去重（所有写入方的唯一收口）：分集 tab 按分集号渲染，重复号会渲染出
        // 两个「第N集」，且写回缓存后变成粘性重复（每次刷新都重复）
        const uniqueEpisodes = Array.from(new Set(episodes || [])).sort((a, b) => a - b);
        userStorage.setItem(
          key,
          JSON.stringify({ episodes: uniqueEpisodes, currentEpisode: currentEp, episodeIdMap: idMap }),
        );
      } catch (e) {
        console.error('Failed to save episode list:', e);
      }
    },
    [],
  );

  // 保存指定分集的数据（完整保存：项目级 + 角色/场景 + 分集级）
  const saveEpisodeData = useCallback(
    async (pid: string, episodeNumber: number): Promise<boolean> => {
      const state = useWorkflowStore.getState();
      // 跨集写入防护：state 快照自身的分集号必须与目标分集号一致。
      // 此前这里先强行把 live store 的 currentEpisodeNumber 改成目标值再保存，
      // 等于把 store 里的旧分集数据塞进新分集号（同时绕过了 saveToServer 的
      // 跨集写入防线1）——React 的 currentEpisode 与 live store 在切集窗口期
      // 存在偏差，「第2集数据整体写进第1集」的根因。
      if ((state.currentEpisodeNumber ?? 1) !== episodeNumber || state.currentProjectId !== pid) {
        console.error(
          `[useEpisodeManager/saveEpisodeData] 阻止跨集写入：目标第${episodeNumber}集 ≠ store当前第${state.currentEpisodeNumber ?? 1}集（store 数据未保存）`,
        );
        message.warning('保存已取消：页面分集状态不一致（可能正在切换分集），请稍后重试');
        return false;
      }
      const success = await saveToServer(state, episodeNumber);
      if (!success) {
        console.warn(`[useEpisodeManager] 保存第${episodeNumber}集失败`);
      }
      return success;
    },
    [],
  );

  // 从后端加载项目分集列表，并与本地清单对账（后端是分集存在性的唯一事实源）
  //
  // 返回 { idMap, serverIdMap }：
  // · idMap       —— 合并后的清单与 id 映射（本地 + 服务端并集）
  // · serverIdMap —— **纯服务端**的分集 id 映射（用于判断「某集在后端是否真实存在」，
  //   合并后的 idMap 里含「只存在于本地」的集，不能拿它判断存在性）
  const loadDramaEpisodesFromServer = useCallback(
    async (pid: string): Promise<{ idMap: Record<number, string>; serverIdMap: Record<number, string> }> => {
      // 并发序列化：同一时刻可能有三处触发对账（页面加载 / 别的标签页新建 /
      // 别的标签页删除）。按响应到达顺序回写会让**过期的旧响应覆盖新结果**
      // （后到的旧快照把新分集又抹掉 —— 与原 bug 同构）。
      // 只接受最后一次发起的对账结果。
      const seq = ++reconcileSeqRef.current;
      try {
        const response = await projectSyncApi.getDramaEpisodes(pid);
        if (seq !== reconcileSeqRef.current) {
          console.log(
            `[useEpisodeManager] 忽略过期的分集清单响应（第${seq}次对账，已被第${reconcileSeqRef.current}次取代）`,
          );
          return { idMap: episodeIdMapRef.current, serverIdMap: {} };
        }
        if (response.success && Array.isArray(response.data)) {
          const dramaEpisodes = response.data as any[];
          const serverNumbers: number[] = [];
          const serverIdMap: Record<number, string> = {};
          // 按分集号去重：后端若存在同号多行（历史脏数据），分集 tab 会渲染出
          // 两个「第N集」，删除按钮也会挂两个——同号只保留第一行
          const seenNumbers = new Set<number>();
          for (const ep of dramaEpisodes) {
            const num = ep?.episode_number;
            if (typeof num !== 'number' || seenNumbers.has(num)) continue;
            seenNumbers.add(num);
            serverNumbers.push(num);
            serverIdMap[num] = ep.id;
          }
          serverNumbers.sort((a, b) => a - b);

          // ========== 与本地清单对账（关键修复） ==========
          // 旧行为：直接用后端清单覆盖本地。后端补建/别端新建的分集在本地缓存
          // 缺失时，页面 tab 就永久少显示，且因为「缓存优先」再也不会被纠正
          // （生产事故：后端 10 集，页面只显示 8 集）。
          // 新行为：并集 —— 后端有本地没有的补齐；本地有后端没有的保留
          // （导入场景清单先落本地、后端随后补建，不能被对账抹掉）。
          //
          // ★ 本地侧必须读 **localStorage** 而不是 React ref：
          //   · localStorage 才是**跨标签页共享**的那份清单。别的标签页删掉某集后
          //     会把精简后的清单写回 localStorage；本标签页若读自己的 React ref，
          //     拿到的是**陈旧快照**（还含已删集）→ 并集把已删集复活 → 删除被撤销
          //     （且幽灵集点进去 404、再点删除因后端 404 而删不掉）。
          //   · ref 只在渲染期更新，读它还依赖 React 提交时机（未提交时读到初值 [1]）
          //     → 后端一次抖动就可能把清单清空。
          const localInfo = getProjectEpisodeInfo(pid);
          const localNumbers: number[] = Array.isArray(localInfo?.episodes) ? localInfo.episodes : [];
          const localIdMap: Record<number, string> = localInfo?.episodeIdMap || {};

          // 墓碑过滤：刚被删除的分集（墓碑期内）不得因并集而复活。
          // 墓碑是跨标签页共享的 localStorage，删除方写墓碑 → 其它标签页对账时剔除。
          // 同号重建时 unmarkEpisodeDeleted 会解除墓碑，语义自洽。
          const tombstoned = new Set<number>(
            Array.from(new Set([...serverNumbers, ...localNumbers])).filter((n) =>
              isEpisodeTombstoned(pid, n),
            ),
          );
          if (tombstoned.size > 0) {
            console.warn(
              `[useEpisodeManager] 分集清单对账剔除已删除分集（墓碑）: [${Array.from(tombstoned).join(',')}]`,
            );
          }
          const mergedNumbers = Array.from(
            new Set([...serverNumbers, ...localNumbers]),
          )
            .filter((n) => !tombstoned.has(n))
            .sort((a, b) => a - b);
          // id 映射合并规则（**后端 id 权威**）：
          // · 后端清单里有的分集 → 一律用后端 id。本地 id 可能是「删除后重建」前的旧 id，
          //   用旧 id 保存/加载会 404（整集空白）且写进错误行。
          // · 后端还没有的分集 → 保留本地 id（导入场景：清单先落本地、后端随后补建）
          const mergedIdMap: Record<number, string> = { ...localIdMap };
          for (const num of serverNumbers) {
            if (serverIdMap[num]) {
              mergedIdMap[num] = serverIdMap[num];
            }
          }
          // 墓碑集的 id 一并剔除（否则幽灵 id 留在缓存里）
          for (const n of tombstoned) {
            delete mergedIdMap[n];
          }
          // ===== 「服务端已确认不存在」的集（2026-11-21 复审 #6 + S2）=====
          // 保存时后端 404 = 服务端**权威确认**「该集已不存在」⇒ 标记 ⇒ 这里剔除。
          //
          // ⚠️ **顺序陷阱**（S2）：上面对账循环已把服务端 id 写进 mergedIdMap，
          //   若无脑 `delete mergedIdMap[n]`，会把**服务端权威的 id 也删掉**
          //   ⇒ 清单里有这一集、但没有 id ⇒ 后续保存走 ensureDramaEpisode 兜底
          //   ⇒ 可能重复建行。
          // ⚠️ **更要紧的是不能无条件剔除**（复审 R2）：本机 id 陈旧时保存会 404，
          //   但服务端**可能仍有同号集**（别的端重建过）⇒ 无条件剔除会让用户
          //   失去一个**仍然存在**的分集。
          // ⇒ 只有「服务端清单里也没有」的集才算真删除；服务端有 ⇒ 保留并改用服务端新 id。
          const confirmedGone = getConfirmedGoneEpisodes(pid);
          const trulyGone = new Set(
            Array.from(confirmedGone).filter((n) => !serverIdMap[n]),
          );
          const rebuilt = Array.from(confirmedGone).filter((n) => serverIdMap[n]);
          if (rebuilt.length > 0) {
            console.warn(
              `[useEpisodeManager] 服务端已有同号集（别的端重建过）⇒ 保留并改用服务端 id: [${rebuilt.join(',')}]`,
            );
            // 服务端有 ⇒ 标记作废（该集又存在了）
            for (const n of rebuilt) clearEpisodeConfirmedGone(pid, n);
          }
          if (trulyGone.size > 0) {
            console.warn(
              `[useEpisodeManager] 分集清单对账剔除服务端已确认删除的集: [${Array.from(trulyGone).join(',')}]`,
            );
            for (const n of trulyGone) {
              const idx = mergedNumbers.indexOf(n);
              if (idx >= 0) mergedNumbers.splice(idx, 1);
              delete mergedIdMap[n];
            }
          }
          // 对账差异日志：本地缺集（后端有本地没有）= 分集"消失"的根因信号
          const missingLocal = serverNumbers.filter((n) => !localNumbers.includes(n));
          const extraLocal = localNumbers.filter((n) => !serverNumbers.includes(n));
          if (missingLocal.length > 0 || extraLocal.length > 0) {
            console.warn(
              `[useEpisodeManager] 分集清单对账：本地[${localNumbers.join(',')}] 后端[${serverNumbers.join(',')}] ` +
              `→ 合并[${mergedNumbers.join(',')}]（本地缺后端有的：${missingLocal.join(',') || '无'}；` +
              `本地多后端没有的：${extraLocal.join(',') || '无'}）`,
            );
          } else {
            console.log(
              `[useEpisodeManager] 分集清单对账一致：${mergedNumbers.length} 集 [${mergedNumbers.join(',')}]`,
            );
          }

          // 兜底：补建第 1 集。
          // 必须「后端没有**且**本地也没有第 1 集的 id」才补建：
          // 后端暂时返回空数组时若无条件补建，会用新建空行的 id 顶掉本地第 1 集
          // 仍然有效的 id → 第 1 集内容不可达（加载 404 / 保存打错行）。
          if (!serverIdMap[1] && !localIdMap[1]) {
            console.log('[useEpisodeManager] 后端与本地均无第1集，自动创建...');
            try {
              const createRes = await projectSyncApi.createDramaEpisode({
                project_id: pid,
                episode_number: 1,
                title: '第1集',
              });
              if (createRes.success && createRes.data?.id) {
                if (!mergedNumbers.includes(1)) mergedNumbers.unshift(1);
                mergedIdMap[1] = createRes.data.id;
              }
            } catch (createErr) {
              console.error('[useEpisodeManager] 自动创建第1集失败:', createErr);
            }
          } else if (!serverIdMap[1] && localIdMap[1]) {
            console.warn(
              '[useEpisodeManager] 后端未返回第1集但本地有 id，保留本地 id（不补建、不覆盖）',
            );
          }
          if (mergedNumbers.length > 0) {
            setEpisodeList(mergedNumbers);
            setEpisodeIdMap(mergedIdMap);
            saveProjectEpisodeInfo(pid, mergedNumbers, currentEpisodeRef.current, mergedIdMap);
            return { idMap: mergedIdMap, serverIdMap };
          }
        }
      } catch (e) {
        console.error('[useEpisodeManager] 从后端加载分集列表失败:', e);
      }
      // 关键：对账失败（后端不可达）时**不能清空本地分集清单**。
      // 本函数现在是无条件调用的对账入口，若这里把清单重置成 [1]，
      // 后端一次抖动就会让用户的分集 tab 全部消失（比陈旧更糟）。
      // 保留现有清单，仅在「本来就没有任何清单」时才兜底建第 1 集。
      // 判定读 **localStorage**（跨标签页共享的那份，且不依赖 React 渲染时机）。
      const fallbackInfo = getProjectEpisodeInfo(pid);
      const fallbackNumbers: number[] = Array.isArray(fallbackInfo?.episodes)
        ? fallbackInfo.episodes
        : [];
      const fallbackIdMap: Record<number, string> = fallbackInfo?.episodeIdMap || {};
      const localHasEpisodes =
        fallbackNumbers.length > 1 || Object.keys(fallbackIdMap).length > 0;
      if (localHasEpisodes) {
        console.warn(
          '[useEpisodeManager] 后端分集清单不可用，保留本地清单:',
          fallbackNumbers.join(','),
        );
        return { idMap: fallbackIdMap, serverIdMap: {} };
      }
      setEpisodeList([1]);
      setEpisodeIdMap({});
      try {
        const createRes = await projectSyncApi.createDramaEpisode({
          project_id: pid,
          episode_number: 1,
          title: '第1集',
        });
        if (createRes.success && createRes.data?.id) {
          const newIdMap = { 1: createRes.data.id };
          setEpisodeIdMap(newIdMap);
          saveProjectEpisodeInfo(pid, [1], 1, newIdMap);
          return { idMap: newIdMap, serverIdMap: { 1: createRes.data.id } };
        }
      } catch (createErr) {
        console.error('[useEpisodeManager] 自动创建第1集失败:', createErr);
      }
      saveProjectEpisodeInfo(pid, [1], 1, {});
      return { idMap: {}, serverIdMap: {} };
    },
    [saveProjectEpisodeInfo, getProjectEpisodeInfo],
  );

  // ========== 核心：根据实际数据校准 currentStep ==========
  function calibrateCurrentStep(
    currentStep: number,
    episodes: any[],
    activeCharacterIds: any[],
    activeSceneIds: any[],
    isSimplifiedMode: boolean,
  ): number {
    const hasEpisodes = Array.isArray(episodes) && episodes.length > 0;
    const hasActiveCharScene = (activeCharacterIds?.length ?? 0) > 0 || (activeSceneIds?.length ?? 0) > 0;
    const targetForEpisodes = isSimplifiedMode ? 2 : 3;
    const targetForSplit = isSimplifiedMode ? 1 : 2;

    let step = currentStep;
    if (hasEpisodes && step < targetForEpisodes) step = targetForEpisodes;
    else if (hasActiveCharScene && step < targetForSplit) step = targetForSplit;
    return step;
  }

  // ========== 核心：从 WorkflowLoadResult 构建 setState 数据 ==========
  function buildSetStateFromLoadResult(
    result: WorkflowLoadResult,
    pid: string,
    targetEpisode: number,
  ): Record<string, any> {
    // 记录分集数据版本号（保存时作为 expectedVersion 检测跨端冲突）
    // 版本基准按分集隔离（2026-11-15）：必须带分集号，否则第2集的基准会用到第1集
    setEpisodeDataVersion(result.episodeDataVersion, targetEpisode);
    const ep = result.episodeData;
    const isSimplified = ep.isSimplifiedMode ?? (targetEpisode !== 1);
    // ★项目切换判定（2026-11-23）：载入前 store 里的项目与本次载入的项目不一致
    //   ⇒ 视为切换 ⇒ 音乐提示词/音频资产不再沿用内存里的上个项目残留
    //   （分集切换是同项目，不受影响；跨项目时走这条兜底）。
    const prevState = useWorkflowStore.getState();
    const projectChanged = isProjectSwitched(pid, prevState.currentProjectId);
    return {
      // 项目级字段
      ...result.projectData,
      characters: result.characters,
      scenes: result.scenes,
      // 道具同为项目级资产，与角色/场景一同从服务端恢复（复用）
      props: result.props,
      // 项目切换时不沿用上个项目的残留（载荷里有的仍以载荷为准）
      audioAssets: resolveLoadedValue(
        (result.projectData as any)?.audioAssets,
        projectChanged,
        prevState.audioAssets,
        [],
      ),
      musicPrompts: resolveLoadedMusicPrompts(
        (result.projectData as any)?.musicPrompts,
        pid,
        projectChanged,
        prevState.musicPrompts,
      ),
      // 分集级字段（显式赋值，防止空 episodeData 时上一集数据残留）
      // currentStep 根据实际数据校准，避免有片段但 step 不可点击
      currentStep: calibrateCurrentStep(
        ep.currentStep ?? 0,
        ep.episodes ?? [],
        ep.activeCharacterIds ?? [],
        ep.activeSceneIds ?? [],
        isSimplified,
      ),
      topic: ep.topic ?? '',
      summary: ep.summary ?? '',
      previousEpisodeScript: targetEpisode === 1 ? '' : (ep.previousEpisodeScript ?? ''),
      previousEpisodeSummary: targetEpisode === 1 ? '' : (ep.previousEpisodeSummary ?? ''),
      previousEpisodeFragments: targetEpisode === 1 ? [] : (ep.previousEpisodeFragments ?? []),
      isEnding: ep.isEnding ?? false,
      isSimplifiedMode: isSimplified,
      activeCharacterIds: ep.activeCharacterIds ?? [],
      activeSceneIds: ep.activeSceneIds ?? [],
      activePropIds: ep.activePropIds ?? [],
      episodes: ep.episodes ?? [],
      composedVideoUrl: ep.composedVideoUrl ?? '',
      script: result.script ?? '',
      // 上下文标识
      currentProjectId: pid,
      currentEpisodeNumber: targetEpisode,
      // 载荷归属：本次装载的是第 targetEpisode 集的数据（保存时据此校验，杜绝跨集写入）
      episodeDataOwner: targetEpisode,
      // 装载即复位「主动清空片段」标记：新数据自带片段，不该再带 clear 意图
      episodesClearRequest: false,
      // 加载状态清零
      isGeneratingScript: false,
      isParsingScript: false,
      isGeneratingEpisodes: false,
    };
  }

  // ========== 核心：视频任务恢复 ==========
  function recoverVideoTasks(result: WorkflowLoadResult, projId: string) {
    if (result.episodesNeedRecovery.length === 0) return;
    console.log(`[episodeManager] 检测到 ${result.episodesNeedRecovery.length} 个片段有未完成的视频任务，自动恢复轮询`);

    // 整页全局遮罩（与生成剧本同款）：载入并恢复进行中的视频生成任务期间显示，
    // 恢复动作全部发起后自动关闭（内部 setTimeout 为 1s，留 1.5s 余量）
    void import('@/shared/stores/useLoadingStore').then(({ useLoadingStore }) => {
      useLoadingStore.getState().show({
        title: '正在载入视频生成任务',
        description: `${result.episodesNeedRecovery.length} 个片段的任务待恢复，正在查询…`,
      });
      setTimeout(() => useLoadingStore.getState().hide(), 1500);
    });

    // 不可恢复片段数（用于汇总提示）：这些 videoTaskId 多为历史错串残留、
    // 已从服务器历史还原的旧失败条目、或 ComfyUI 已不存在的任务——
    // 自动恢复只会制造幻影任务条目并轮询不属于本片段/已死的任务
    let unrecoverableCount = 0;
    // 恢复轮询的任务年龄上限：超过即视为死任务（历史残留），不再续轮询
    const TASK_RECOVERY_MAX_AGE_MS = 30 * 60 * 1000;

    for (const { id: epId, videoTaskId } of result.episodesNeedRecovery) {
      // 属于 running 批量队列的片段由队列自行管理（含脏 videoTaskId 清理与重新提交），
      // 恢复机制让位——否则队列确认续跑与恢复机制同时动同一批片段会互相打架：
      // 恢复把队列排队条目抢去轮询死 taskId，队列等接管失败 → 首片段熔断全灭
      if (isEpisodeInRunningBatchQueue(epId)) {
        console.log(`[episodeManager] 片段 ${epId} 属于运行中的批量队列，跳过恢复（由队列接管）`);
        continue;
      }
      setTimeout(async () => {
        const { useTaskQueueStore } = await import('@/shared/stores/taskQueueStore');
        const wfStore = useWorkflowStore;
        const ep = wfStore.getState().episodes.find((e) => e.id === epId);
        if (!ep || ep.videoTaskId !== videoTaskId || ep.generatedVideoUrl) return;

        // 标记片段失败（不落库、不写抽屉）。若任务实际仍在其他设备生成中，
        // 完成后刷新会带上 generatedVideoUrl 自愈；死任务则由用户重新生成
        const markUnrecoverable = () => {
          unrecoverableCount++;
          wfStore.setState((state) => ({
            episodes: state.episodes.map((e) =>
              e.id === epId
                ? { ...e, isGenerating: false, videoGenerationProgress: 0, videoTaskStatus: 'failed' as const, videoTaskError: '任务无法在本机恢复（任务记录丢失或已失效），请重新生成' }
                : e
            ),
          }));
          console.warn(`[episodeManager] 片段 ${ep.title || epId} 的 videoTaskId=${videoTaskId} 判定为不可恢复，跳过自动恢复（不创建任务条目）`);
          if (unrecoverableCount === 1) {
            message.warning('部分片段的视频任务无法在本机恢复（任务记录丢失或已失效），已标记为失败，请检查后重新生成');
          }
        };

        const tqState = useTaskQueueStore.getState();

        // 关键时序修复：正在生成的任务条目可能来自后端历史（loadBackendTasks 异步拉取），
        // 切集瞬间本地抽屉可能还没合并——若此时判「无本地条目」会把正在跑的任务误标失败。
        // 先等历史任务首次载入完成（historyLoaded）再做判定
        if (!useTaskQueueStore.getState().historyLoaded) {
          const deadline = Date.now() + 10000;
          while (!useTaskQueueStore.getState().historyLoaded && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 200));
          }
        }

        const existingTasks = useTaskQueueStore.getState().tasks.filter(
          (t) => t.type === 'episode-video' && (t.metadata?.episodeId === epId || t.metadata?.subId === epId),
        );
        let taskQueueTaskId: string | undefined;

        if (existingTasks.length === 0) {
          // 本地任务抽屉无对应条目（本浏览器从未提交过且历史也没有）：该 videoTaskId 属于
          // 历史错串残留/其他设备提交/已失效任务，不可盲目恢复——否则切个分集
          // tab 就会往历史任务里塞幻影条目并轮询不属于本片段的任务
          markUnrecoverable();
          return;
        }

        const latestTask = existingTasks.sort((a, b) => b.createdAt - a.createdAt)[0];
        const taskAge = Date.now() - latestTask.createdAt;
        if (latestTask.status === 'failed' && taskAge > TASK_RECOVERY_MAX_AGE_MS) {
          // 旧失败条目（含从服务器历史还原的"页面刷新，任务中断"）：底层任务早已死亡，
          // 恢复轮询只会卡轮询到超时，按不可恢复处理
          markUnrecoverable();
          return;
        }

        taskQueueTaskId = latestTask.id;
        if (latestTask.status === 'failed') {
          tqState.updateTask(taskQueueTaskId, { status: 'running', error: undefined });
        }

        wfStore.getState().pollVideoTaskStatus(epId, videoTaskId, taskQueueTaskId).catch((err: unknown) => {
          console.warn(`[episodeManager] 恢复片段 ${epId} 视频轮询失败:`, err instanceof Error ? err.message : err);
        });
      }, 1000);
    }
  }

  // ========== 切换分集：flush → load → 一次性替换 ==========
  const handleSwitchEpisode = useCallback(
    async (episodeNumber: number, options?: { skipFlush?: boolean }) => {
      if (useWorkflowStore.getState().isImporting) {
        message.warning('正在导入中，请稍候');
        return;
      }
      if (episodeNumber === currentEpisode || isSwitchingEpisode) return;

      const pid = projectId;
      if (!pid) return;

      // 冻结 UI
      setIsSwitchingEpisode(true);

      try {
        // 步骤 1：flush 当前分集数据
        // skipFlush：当前分集已被删除时用（其它标签页删了本分集）。
        // 此时 flush 会走 ensureDramaEpisode 兜底 → 把刚删的分集在后端重建出来，
        // 必须跳过（被删分集的数据本来就无处可存）。
        if (!options?.skipFlush) {
          const flushed = await flushSave();
          if (!flushed) {
            console.warn('[handleSwitchEpisode] flush 失败，继续切换');
          }
        }

        // 步骤 2：从后端加载目标分集数据
        const result = await loadWorkflowFromServer(pid, 'drama', episodeNumber);

        if (!result) {
          // 后端加载失败，设置空分集状态
          useWorkflowStore.setState({
            currentProjectId: pid,
            currentEpisodeNumber: episodeNumber,
            currentStep: 0,
            topic: '',
            script: '',
            summary: '',
            previousEpisodeScript: '',
            previousEpisodeSummary: '',
            episodes: [],
            // 加载失败：store 里是「空的本集数据」→ 归属仍是本集（保存会写空元数据，
            // 但 episodes 为空且无 clear 意图 → 后端保留服务端既有片段，不会误删）
            episodeDataOwner: episodeNumber,
            episodesClearRequest: false,
            composedVideoUrl: '',
            isEnding: false,
            isSimplifiedMode: episodeNumber !== 1,
            activeCharacterIds: [],
            activeSceneIds: [],
            activePropIds: [],
            isGeneratingScript: false,
            isParsingScript: false,
            isGeneratingEpisodes: false,
          });
        } else {
          // 步骤 3：一次性 setState 替换。
          // 先同步 React 的 currentEpisode 再改 store——缩小「React 分集号与 live store
          // 分集号不一致」的窗口，配合 saveEpisodeData 的跨集写入防护双保险
          setCurrentEpisode(episodeNumber);
          useWorkflowStore.setState(buildSetStateFromLoadResult(result, pid, episodeNumber));

          // 恢复视频任务
          recoverVideoTasks(result, pid);

          // 更新 episodeIdMap
          if (Object.keys(result.episodeIdMap).length > 0) {
            setEpisodeIdMap(result.episodeIdMap);
          }
        }

        // 更新本地状态
        setCurrentEpisodeNumber(episodeNumber);
        setCurrentEpisode(episodeNumber);
        // 写回分集清单必须用「最新值」，不能用本函数闭包捕获的旧快照：
        // 异步流程（flush → load）期间清单可能已被刷新（后端对账 / 其它标签页新建分集），
        // 用旧值写回会把新分集从缓存里抹掉 → 后端有的分集在 tab 里永久消失
        saveProjectEpisodeInfo(pid, episodeListRef.current, episodeNumber, episodeIdMapRef.current);

        // 同步 URL
        try {
          const url = new URL(window.location.href);
          if (episodeNumber === 1) {
            url.searchParams.delete('episode');
          } else {
            url.searchParams.set('episode', String(episodeNumber));
          }
          url.searchParams.set('step', '1');
          url.searchParams.delete('scene');
          url.searchParams.delete('shot');
          window.history.replaceState(window.history.state, '', url.toString());
        } catch (e) {
          console.warn('[handleSwitchEpisode] URL 更新失败:', e);
        }
        setSearchParams?.(
          () => {
            const next = new URLSearchParams(window.location.search);
            if (episodeNumber === 1) {
              next.delete('episode');
            } else {
              next.set('episode', String(episodeNumber));
            }
            next.set('step', '1');
            next.delete('scene');
            next.delete('shot');
            return next;
          },
          { replace: true },
        );

        // 清除 SaveGuard 快照
        saveGuard.clearSnapshot();
      } catch (e) {
        console.error('[handleSwitchEpisode] 切换分集失败:', e);
        message.error('切换分集失败，请重试');
      } finally {
        setTimeout(() => setIsSwitchingEpisode(false), 300);
      }
    },
    [
      currentEpisode,
      isSwitchingEpisode,
      projectId,
      saveProjectEpisodeInfo,
      setCurrentEpisodeNumber,
      setSearchParams,
    ],
  );

  // ========== 删除分集：后端软删除 + 重新加载 ==========
  const handleDeleteEpisode = useCallback(
    (episodeNumber: number) => {
      if (useWorkflowStore.getState().isImporting) {
        message.warning('正在导入中，请稍候');
        return;
      }
      if (episodeNumber === 1) {
        message.warning('第1集不能删除');
        return;
      }

      const pid = projectId;
      if (!pid) return;

      // 高危删除二次确认：第一层提醒 → 第二层最终确认
      Modal.confirm({
        title: `确认删除第${episodeNumber}集？`,
        content:
          '⚠️ 高危操作：将永久删除该分集及其所有片段、片段数据、剧本、分集图片、快照和生成任务记录，删除后无法恢复。',
        okText: '继续',
        okButtonProps: { danger: true },
        cancelText: '取消',
        onOk: () => {
          Modal.confirm({
            title: `再次确认删除第${episodeNumber}集？`,
            content: '这是最后一次确认，删除后该分集所有数据将无法恢复！',
            okText: '确认删除',
            okButtonProps: { danger: true },
            cancelText: '取消',
            onOk: async () => {
              setIsSwitchingEpisode(true);

              try {
                // flush 当前数据
                await flushSave();

                // 关键：取消待执行的防抖保存——删除流程有几百毫秒异步窗口
                // （后端删除 + 重新加载），期间任何一次自动保存都会：
                //   ① 把被删分集的数据写回本地缓存（beforeunload/切页回写同理）；
                //   ② 在 episodeIdMap 被清掉后走 ensureDramaEpisode 兜底，
                //      在后端把刚删掉的分集重新建出来（删除后残留）。
                cancelDebouncedSave();

                // 登记删除墓碑（跨标签页共享）：必须早于「移除 id 映射」，
                // 否则两者之间存在窗口 —— 别的标签页此时保存会走 ensureDramaEpisode
                // 兜底，在后端把刚删掉的分集重新建出来（删除后残留）。
                // 墓碑让兜底路径识别出「这个分集被删过」，拒绝重建。
                markEpisodeDeleted(pid, episodeNumber);

                // 后端彻底删除（分集/片段/片段数据/剧本/分集图片/快照/生成任务）
                // episodeId 优先取本地映射；本地映射陈旧时按分集号回查后端，
                // 保证「删得掉」——否则后端旧行残留，新建同号分集时会被幂等接口捞回来
                let eid = episodeIdMapRef.current[episodeNumber];
                let serverLookupOk = true;
                if (!eid) {
                  const found = await findEpisodeIdByNumber(pid, episodeNumber);
                  if (found) {
                    eid = found;
                    console.log(
                      `[handleDeleteEpisode] 本地映射缺少第${episodeNumber}集，已按分集号回查后端: ${eid}`,
                    );
                  } else {
                    // 回查失败（网络/接口异常）与「后端确实没有这一集」要区分：
                    // 前者必须中止（不能盲删），后者可以继续做本地清理。
                    serverLookupOk = false;
                    try {
                      const listRes = await projectSyncApi.getDramaEpisodes(pid);
                      serverLookupOk = !!(listRes.success && Array.isArray(listRes.data));
                    } catch {
                      serverLookupOk = false;
                    }
                  }
                }
                if (eid) {
                  try {
                    await projectSyncApi.deleteDramaEpisode(eid);
                    console.log(`[handleDeleteEpisode] 后端分集已删除: ${eid}`);
                  } catch (e) {
                    // 本地映射的 id 可能是「陈旧 id」（指向已被别处删掉的行），
                    // 这时后端返回 404 → 按分集号回查一次，用真实 id 重删，
                    // 否则该集会永远删不掉（每次都报「后端分集删除失败」）。
                    const stale = isNotFoundError(e);
                    if (!stale) {
                      // 真正的删除失败必须中止：否则本地已移除而后端残留，
                      // 新建同号分集时后端幂等接口会返回旧行，旧数据借服务端复活
                      console.error('[handleDeleteEpisode] 后端分集删除失败:', e);
                      // ⚠️ 墓碑必须**回滚**（2026-11-21 复审 #7）：
                      //   markEpisodeDeleted 是在调用后端删除**之前**登记的；
                      //   删除失败后不回滚 ⇒ 墓碑把该集永久剔除出清单
                      //   （墓碑 TTL 30 分钟，但清单已被对账改写成不含该集 ⇒ 不可逆）
                      //   ⇒ 该集从 tab 消失、后端数据还在 ⇒ 孤儿。
                      unmarkEpisodeDeleted(pid, episodeNumber);
                      message.error('后端分集删除失败，已取消删除，请重试');
                      return;
                    }
                    console.warn(
                      `[handleDeleteEpisode] 本地 id ${eid} 已失效（404），按分集号回查重试`,
                    );
                    const retryId = await findEpisodeIdByNumber(pid, episodeNumber);
                    if (!retryId) {
                      console.log(
                        `[handleDeleteEpisode] 后端已无第${episodeNumber}集，继续本地清理`,
                      );
                    } else {
                      try {
                        await projectSyncApi.deleteDramaEpisode(retryId);
                        console.log(`[handleDeleteEpisode] 后端分集已删除: ${retryId}`);
                      } catch (e2) {
                        console.error('[handleDeleteEpisode] 后端分集删除失败:', e2);
                        // ⚠️ 墓碑回滚（2026-11-21 复审 #7）——同上
                        unmarkEpisodeDeleted(pid, episodeNumber);
                        message.error('后端分集删除失败，已取消删除，请重试');
                        return;
                      }
                    }
                  }
                } else if (!serverLookupOk) {
                  // 既没有本地映射、又没能回查后端（网络/接口异常）——无法确认后端
                  // 是否还有该分集，必须中止：否则只是本地移除，后端旧行仍在，
                  // 新建同号分集时会被幂等接口捞回来（旧数据复活）
                  console.error('[handleDeleteEpisode] 无法确认后端分集状态，已中止删除');
                  message.error('无法确认该分集的后端记录，已取消删除，请网络恢复后重试');
                  return;
                }
                // else：后端确认该分集已不存在（其他端已删），继续做本地清理即可

                // 清除该集的本地缓存（IndexedDB + localStorage：分集数据/剧本/分集资产）
                // + 清除分集列表里的 episodeIdMap[本集]（残留 id 会让后续保存
                //   写进已删除的分集，或触发 ensureDramaEpisode 把它重建出来）
                try {
                  await clearEpisodeStorage(pid, episodeNumber);
                } catch (e) {
                  console.error('删除分集缓存失败:', e);
                }
                // 清除「上次成功保存的片段数」基准（#5）：
                //   不清 ⇒ 同号重建的新集会被旧基准判成「片段数由 N 变为 0」⇒ 静默拒存
                clearKnownFragmentCount(pid, episodeNumber);
                // 清除「服务端已确认不存在」标记（#6）：本机删的集不该再带这个标记
                clearEpisodeConfirmedGone(pid, episodeNumber);
                // 广播「分集已删除」：其它标签页/窗口据此清本地缓存 + 刷新分集清单，
                // 否则它们的旧缓存仍在，刷新后旧分集内容会复活。
                // 跨标签页由 projectTabGuard 转 BroadcastChannel（window 事件只在
                // 当前 document 派发，其它标签页收不到）。
                try {
                  window.dispatchEvent(
                    new CustomEvent('shotlib:episode-deleted', {
                      detail: {
                        projectId: pid,
                        episodeNumber,
                        origin: WORKFLOW_TAB_ID,
                      },
                    }),
                  );
                } catch { /* ignore */ }

                // 更新分集列表（用最新值，不用闭包快照——异步流程期间清单可能已变）
                const latestList = episodeListRef.current;
                const latestIdMap = episodeIdMapRef.current;
                const newIdMap = { ...latestIdMap };
                delete newIdMap[episodeNumber];
                setEpisodeIdMap(newIdMap);

                const newEpisodeList = latestList.filter((ep) => ep !== episodeNumber);
                setEpisodeList(newEpisodeList);

                // 切换到前一集
                const prevEpisode = latestList.filter((ep) => ep < episodeNumber).pop() || 1;

                // 从后端重新加载目标分集
                const result = await loadWorkflowFromServer(pid, 'drama', prevEpisode);
                if (result) {
                  useWorkflowStore.setState(buildSetStateFromLoadResult(result, pid, prevEpisode));
                  recoverVideoTasks(result, pid);
                } else {
                  useWorkflowStore.setState({
                    currentProjectId: pid,
                    currentEpisodeNumber: prevEpisode,
                    currentStep: 0,
                    topic: '',
                    script: '',
                    summary: '',
                    previousEpisodeScript: '',
                    previousEpisodeSummary: '',
                    episodes: [],
                    episodeDataOwner: prevEpisode,
                    episodesClearRequest: false,
                    composedVideoUrl: '',
                    isEnding: false,
                    isSimplifiedMode: prevEpisode !== 1,
                    activeCharacterIds: [],
                    activeSceneIds: [],
                    activePropIds: [],
                    isGeneratingScript: false,
                    isParsingScript: false,
                    isGeneratingEpisodes: false,
                  });
                }

                setCurrentEpisode(prevEpisode);
                setCurrentEpisodeNumber(prevEpisode);
                saveProjectEpisodeInfo(pid, newEpisodeList, prevEpisode, newIdMap);
                saveGuard.clearSnapshot();
                message.success(`第${episodeNumber}集已删除`);
              } catch (e) {
                console.error('[handleDeleteEpisode] 删除分集失败:', e);
                message.error('删除分集失败');
              } finally {
                setTimeout(() => setIsSwitchingEpisode(false), 300);
              }
            },
          });
        },
      });
    },
    [
      projectId,
      saveProjectEpisodeInfo,
      setCurrentEpisodeNumber,
    ],
  );

  // ========== 新建分集：isEnding 校验 + flush → 创建 → 加载 ==========
  const handleCreateNewEpisode = useCallback(async () => {
    if (useWorkflowStore.getState().isImporting) {
      message.warning('正在导入中，请稍候');
      return;
    }
    const pid = projectId;
    if (!pid) {
      message.warning('请先选择项目');
      return;
    }

    const currentState = useWorkflowStore.getState();

    // isEnding 前置校验
    if (currentState.isEnding) {
      message.warning('大结局后不能新建分集');
      return;
    }

    setIsSwitchingEpisode(true);

    try {
      // 步骤 1：flush 当前分集数据
      const flushed = await flushSave();
      if (!flushed) {
        console.warn('[handleCreateNewEpisode] flush 失败，继续创建');
      }

      // 步骤 2：计算新分集号
      //
      // 关键：新分集号必须以后端分集列表为准，不能用本地缓存的 episodeList。
      // 本地列表可能陈旧（例如某集在别处被创建/删除后没同步过来），
      // 用陈旧列表算出的分集号会撞上后端已存在的分集——后端创建接口是幂等的
      // （同号返回已有行），于是「新建」变成把旧分集重新打开，旧数据整份复活，
      // 用户看到的就是「新建同号分集后出现重复数据」。
      //
      // 同时把服务端清单留下来（步骤 6 更新本地清单用）——前端清单必须与后端一致，
      // 否则「用旧清单写回缓存」会把后端已有分集抹掉（分集 tab 永久缺集）。
      const localListBefore = episodeListRef.current;
      let serverNumbers: number[] = [];
      let serverIdMap: Record<number, string> = {};
      let newEpisodeNumber = Math.max(...localListBefore, 0) + 1;
      try {
        const listRes = await projectSyncApi.getDramaEpisodes(pid);
        if (listRes.success && Array.isArray(listRes.data)) {
          serverNumbers = (listRes.data as any[])
            .map((ep) => ep?.episode_number)
            .filter((n): n is number => typeof n === 'number');
          for (const ep of listRes.data as any[]) {
            if (typeof ep?.episode_number === 'number' && ep?.id) {
              serverIdMap[ep.episode_number] = ep.id;
            }
          }
          if (serverNumbers.length > 0) {
            const serverMax = Math.max(...serverNumbers);
            const localMax = Math.max(...localListBefore, 0);
            if (serverMax !== localMax) {
              console.warn(
                `[handleCreateNewEpisode] 本地分集清单与服务端不一致（本地最大 ${localMax} / 服务端最大 ${serverMax}），以服务端为准`,
              );
            }
            newEpisodeNumber = serverMax + 1;
          }
        }
      } catch (e) {
        console.warn('[handleCreateNewEpisode] 获取服务端分集列表失败，回退本地清单:', e);
      }

      // 步骤 2.6：续写上下文以服务端为准，而非 currentState（store 可能处于部分加载态：
      // 片段已加载但 script/summary 为空——如后端重启后资源未加载完整。直接采信 store
      // 会把空的 previousEpisodeScript/Summary 写进新分集，续集生成丢失上下文变成新故事
      // （生产事故：第7集创建时 store 剧本为空，生成时发给模型的只剩裸话题）。
      // 仅当服务端上一集数据非空才覆盖；为空/拉取失败回退 store 现值（保持旧行为）
      let prevContextScript = currentState.script || '';
      let prevContextSummary = currentState.summary || '';
      let prevContextFragments: Array<{ title: string; description: string }> = (
        currentState.episodes || []
      )
        .filter((e: { deleted?: boolean }) => !e?.deleted)
        .map((e: { title?: string; description?: string }) => ({
          title: e?.title || '',
          description: e?.description || '',
        }));
      try {
        const prevResult = await loadWorkflowFromServer(pid, 'drama', newEpisodeNumber - 1);
        const prevEp = prevResult?.episodeData as Record<string, any> | undefined;
        const prevScriptText = prevResult?.script || '';
        const prevSummaryText = (prevEp?.summary as string) || '';
        const prevEpisodes = (prevEp?.episodes as any[]) || [];
        if (
          prevScriptText.trim().length > 0 ||
          prevSummaryText.trim().length > 0 ||
          prevEpisodes.length > 0
        ) {
          prevContextScript = prevScriptText;
          prevContextSummary = prevSummaryText;
          prevContextFragments = prevEpisodes
            .filter((e: { deleted?: boolean }) => !e?.deleted)
            .map((e: { title?: string; description?: string }) => ({
              title: e?.title || '',
              description: e?.description || '',
            }));
          console.log(
            `[handleCreateNewEpisode] 续写上下文取自服务端第${newEpisodeNumber - 1}集: ` +
              `script=${prevContextScript.length}, summary=${prevContextSummary.length}, fragments=${prevContextFragments.length}`,
          );
        } else {
          console.warn(
            `[handleCreateNewEpisode] 服务端第${newEpisodeNumber - 1}集无续写上下文，回退 store 现值 ` +
              `(script=${prevContextScript.length}, summary=${prevContextSummary.length}, fragments=${prevContextFragments.length})`,
          );
        }
      } catch (e) {
        console.warn('[handleCreateNewEpisode] 拉取上一集数据失败，回退 store 现值:', e);
      }

      // 步骤 2.5：清除该分集号的本地缓存。删除末尾分集后再新建会复用同一分集号，
      // 旧缓存（片段/活跃ID/剧本/梗概）若不清理，会经 smartMerge 保护与「后端缺失键不覆盖缓存」
      // 机制在新分集中复活（生产事故：删除第3集重建后剧本分解直接出现旧内容）
      try {
        await clearEpisodeStorage(pid, newEpisodeNumber);
      } catch (e) {
        console.warn('[handleCreateNewEpisode] 清除分集缓存失败（继续创建）:', e);
      }

      // 步骤 3：后端创建新分集
      let newEpisodeId = '';
      try {
        const response = await projectSyncApi.createDramaEpisode({
          project_id: pid,
          episode_number: newEpisodeNumber,
          title: `第${newEpisodeNumber}集`,
        });
        if (response.success && response.data?.id) {
          newEpisodeId = response.data.id;
        } else {
          message.error(`创建分集失败: ${response.message || '未知错误'}`);
          return;
        }
      } catch (e) {
        console.error('[handleCreateNewEpisode] 后端分集创建失败:', e);
        message.error('创建分集失败，请检查网络');
        return;
      }

      // 步骤 4：从后端加载新分集数据（可能是空的）
      const result = await loadWorkflowFromServer(pid, 'drama', newEpisodeNumber);

      // 关键：新建分集必须重置版本基准（新分集无数据行，版本为 undefined），
      // 否则残留上一集的版本号，首次保存会 409（本地 vN+ 对服务端 v1）
      setEpisodeDataVersion(result?.episodeDataVersion, newEpisodeNumber);

      if (result) {
        // 一次性 setState 替换
        // 关键：新建分集时不加载 characters/scenes 到 store
        // 角色和场景应在剧本生成→剧本解析后，从资产库匹配或新建
        useWorkflowStore.setState({
          // 项目级字段（保持不变）
          ...result.projectData,
          characters: result.characters,
          scenes: result.scenes,
          // 道具同为项目级资产，新建分集时从服务端恢复（复用）
          props: result.props,
          // 分集级字段初始化
          currentProjectId: pid,
          currentEpisodeNumber: newEpisodeNumber,
          currentStep: 0,
          topic: '',
          script: result.script || '',
          summary: '',
          // 续写上下文：优先服务端第 N-1 集真实数据（见步骤 2.6），store 部分加载态不采信
          previousEpisodeSummary: prevContextSummary,
          previousEpisodeScript: prevContextScript,
          previousEpisodeFragments: prevContextFragments,
          episodes: [],  // 新建分集无片段数据，强制为空
          episodeDataOwner: newEpisodeNumber,
          episodesClearRequest: false,
          composedVideoUrl: '',
          isEnding: false,
          isSimplifiedMode: true,
          activeCharacterIds: [],
          activeSceneIds: [],
          activePropIds: [],
          isGeneratingScript: false,
          isParsingScript: false,
          isGeneratingEpisodes: false,
        });
      } else {
        // 加载失败，手动构建初始状态
        useWorkflowStore.setState({
          currentProjectId: pid,
          currentEpisodeNumber: newEpisodeNumber,
          currentStep: 0,
          topic: '',
          script: '',
          summary: '',
          // 续写上下文：优先服务端第 N-1 集真实数据（见步骤 2.6），store 部分加载态不采信
          previousEpisodeSummary: prevContextSummary,
          previousEpisodeScript: prevContextScript,
          previousEpisodeFragments: prevContextFragments,
          episodes: [],
          episodeDataOwner: newEpisodeNumber,
          episodesClearRequest: false,
          composedVideoUrl: '',
          isEnding: false,
          isSimplifiedMode: true,
          activeCharacterIds: [],
          activeSceneIds: [],
          activePropIds: [],
          isGeneratingScript: false,
          isParsingScript: false,
          isGeneratingEpisodes: false,
        });
      }

      // 步骤 5：保存新分集的初始数据到后端
      // 必须先清 SaveGuard 快照再保存：快照仍是上一集数据（片段数 N），新建分集片段数为 0，
      // 片段数下降检测会把它误判为「疑似数据清空」BLOCKED 掉这次创建保存——
      // 保存被静默拦截而前端照常提示「创建成功」，续写上下文只留在易失的 store/缓存里，
      // 一次页面重载就全部丢失（生产事故：第7集续写上下文丢失致生成新故事）
      saveGuard.clearSnapshot();
      // 解除「该集刚被删除」标记：新建同号分集后它不再是「已删除」，
      // 否则 beforeunload 会跳过它的缓存回写（刷新后新分集数据丢失）
      unmarkEpisodeDeleted(pid, newEpisodeNumber);
      // 同号重建 ⇒ 清除「服务端已确认不存在」标记（#6）与「上次成功保存的片段数」基准（#5）：
      //   否则同号新集会被旧基准判成「片段数由 N 变为 0」⇒ 静默拒存（#5）
      clearEpisodeConfirmedGone(pid, newEpisodeNumber);
      clearKnownFragmentCount(pid, newEpisodeNumber);
      const newState = useWorkflowStore.getState();
      try {
        await saveToServer(newState, newEpisodeNumber);
      } catch (saveErr) {
        // 保存失败不能连累清单更新：后端分集**已经创建成功**，
        // 若此处抛出导致步骤 6 被跳过，新集就不在本地清单里 → tab 里看不到它
        // （下一次对账虽能补回来，但当前会话就该可见）
        console.error(
          '[handleCreateNewEpisode] 新分集初始数据保存失败（分集已创建，清单照常更新）:',
          saveErr,
        );
      }

      // 步骤 6：更新本地状态和 localStorage
      // 关键：本地分集清单必须与后端一致（以后端清单为准 + 新集），
      // 不能用「本地旧清单 + 新集」——本地清单陈旧时会把后端已有分集挤掉，
      // 下一次任何一次「用清单写回缓存」都会把那些分集永久抹掉（tab 里消失）。
      // 但也不能只取服务端清单：本地有、后端还没有的分集（导入场景：清单先落本地、
      // 后端随后补建）必须保留，否则新建一次分集就把它们从 tab 里挤掉。
      // 规则与加载时的对账一致：服务端 ∪ 本地 ∪ 新集。
      const mergedList = Array.from(
        new Set([...serverNumbers, ...localListBefore, newEpisodeNumber]),
      ).sort((a, b) => a - b);
      const newIdMap = {
        ...episodeIdMapRef.current,
        ...serverIdMap,
        [newEpisodeNumber]: newEpisodeId,
      };
      const newEpisodeList = mergedList;
      setEpisodeList(newEpisodeList);
      setCurrentEpisode(newEpisodeNumber);
      setEpisodeIdMap(newIdMap);
      setCurrentEpisodeNumber(newEpisodeNumber);
      saveProjectEpisodeInfo(pid, newEpisodeList, newEpisodeNumber, newIdMap);

      // 广播「新建分集」：其它标签页的 tab 栏要立刻出现新集（否则它们仍显示旧清单，
      // 后续保存时还会用旧清单覆盖缓存）
      try {
        window.dispatchEvent(
          new CustomEvent('shotlib:episode-created', {
            detail: {
              projectId: pid,
              episodeNumber: newEpisodeNumber,
              origin: WORKFLOW_TAB_ID,
            },
          }),
        );
      } catch { /* ignore */ }

      // 步骤 7：同步 URL
      try {
        const url = new URL(window.location.href);
        url.searchParams.set('episode', String(newEpisodeNumber));
        url.searchParams.set('step', '1');
        url.searchParams.delete('scene');
        url.searchParams.delete('shot');
        window.history.replaceState(window.history.state, '', url.toString());
      } catch (e) {
        console.warn('[handleCreateNewEpisode] URL 更新失败:', e);
      }

      saveGuard.clearSnapshot();
      message.success(`第${newEpisodeNumber}集创建成功`);
    } catch (e) {
      console.error('[handleCreateNewEpisode] 创建分集失败:', e);
      message.error('创建分集失败');
    } finally {
      setTimeout(() => setIsSwitchingEpisode(false), 300);
    }
  }, [
    projectId,
    saveProjectEpisodeInfo,
    setCurrentEpisodeNumber,
  ]);

  // ========== 静默刷新当前分集(多标签页协同:其他标签页保存后同步最新数据) ==========
  const refreshCurrentEpisode = useCallback(async () => {
    const pid = projectId;
    if (!pid) return;
    // 生成/导入/切换进行中不打断,跳过本次刷新(下次广播再同步)
    const st = useWorkflowStore.getState();
    if (
      st.isImporting ||
      st.isGeneratingScript ||
      st.isParsingScript ||
      st.isGeneratingEpisodes ||
      st.isReviewingScript
    ) {
      return;
    }
    const ep = st.currentEpisodeNumber ?? currentEpisode;
    const result = await loadWorkflowFromServer(pid, 'drama', ep);
    if (!result) return;
    // 恢复乐观锁版本基准（同 WorkflowPage 初始加载，防止刷新/同步后盲写）
    if (typeof result.episodeDataVersion === 'number') {
      setEpisodeDataVersion(result.episodeDataVersion, ep);
    }
    // 刷新前再次确认无未保存修改且上下文未变,避免覆盖用户刚输入的内容
    const latest = useWorkflowStore.getState();
    if (getUnsavedChanges() || latest.currentProjectId !== pid || latest.currentEpisodeNumber !== ep) {
      return;
    }
    useWorkflowStore.setState(buildSetStateFromLoadResult(result, pid, ep));
    console.log('[episodeManager] 已同步其他标签页保存的最新数据');
  }, [projectId, currentEpisode]);

  // ========== 用「最新」分集清单写回缓存 ==========
  // 供页面级异步流程（如「返回项目列表」先 await 保存再写清单）调用：
  // 那类流程里组件渲染值可能是 await 之前的旧快照，直接用它写回会把
  // 后端已有分集从缓存里抹掉。
  const persistLatestEpisodeList = useCallback(
    (pid: string, currentEp?: number) => {
      saveProjectEpisodeInfo(
        pid,
        episodeListRef.current,
        currentEp ?? currentEpisodeRef.current,
        episodeIdMapRef.current,
      );
    },
    [saveProjectEpisodeInfo],
  );

  return {
    currentEpisode,
    setCurrentEpisode,
    episodeList,
    setEpisodeList,
    episodeIdMap,
    setEpisodeIdMap,
    isSwitchingEpisode,
    loadDramaEpisodesFromServer,
    saveEpisodeData,
    handleSwitchEpisode,
    handleDeleteEpisode,
    handleCreateNewEpisode,
    getProjectEpisodeInfo,
    saveProjectEpisodeInfo,
    persistLatestEpisodeList,
    refreshCurrentEpisode,
  };
}
