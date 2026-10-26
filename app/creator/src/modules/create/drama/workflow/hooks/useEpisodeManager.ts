import { useState, useCallback } from 'react';
import { Modal } from 'antd';
import {
  useWorkflowStore,
  saveToServer,
} from '@/modules/create/drama/workflow/stores/workflowStore';
import {
  flush as flushSave,
  setEpisodeDataVersion,
  getUnsavedChanges,
} from '@/modules/create/drama/workflow/stores/workflowStore.sync.save';
import {
  loadWorkflowFromServer,
  type WorkflowLoadResult,
} from '@/modules/create/drama/workflow/stores/workflowStore.sync.load';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { isEpisodeInRunningBatchQueue } from '@/modules/create/drama/workflow/stores/workflowStore.batchVideoQueue';
import { userStorage } from '@/shared/utils/userScopedStorage';
import { clearEpisodeStorage } from '@/modules/create/drama/workflow/stores/workflowStore.storage';
import { saveGuard } from '@/modules/create/drama/workflow/utils/workflowSaveGuard';
import { message } from '../../../../../shared/utils/message';

export interface EpisodeManagerOptions {
  setSearchParams?: (
    updater: (prev: URLSearchParams) => URLSearchParams,
    options?: { replace?: boolean },
  ) => void;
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

  const { setCurrentEpisodeNumber } = useWorkflowStore();

  // 获取项目分集列表和当前分集信息
  const getProjectEpisodeInfo = useCallback((pid: string) => {
    try {
      const key = `shotlib_episode_list_${pid}`;
      const saved = userStorage.getItem(key);
      if (saved) {
        return JSON.parse(saved) as {
          episodes: number[];
          currentEpisode: number;
          episodeIdMap?: Record<number, string>;
        };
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
        userStorage.setItem(
          key,
          JSON.stringify({ episodes, currentEpisode: currentEp, episodeIdMap: idMap }),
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

  // 从后端加载项目分集列表
  const loadDramaEpisodesFromServer = useCallback(
    async (pid: string): Promise<Record<number, string>> => {
      try {
        const response = await projectSyncApi.getDramaEpisodes(pid);
        if (response.success && Array.isArray(response.data)) {
          const dramaEpisodes = response.data as any[];
          const newEpisodeList: number[] = [];
          const newIdMap: Record<number, string> = {};
          for (const ep of dramaEpisodes) {
            newEpisodeList.push(ep.episode_number);
            newIdMap[ep.episode_number] = ep.id;
          }
          if (!newIdMap[1]) {
            console.log('[useEpisodeManager] 后端无第1集，自动创建...');
            try {
              const createRes = await projectSyncApi.createDramaEpisode({
                project_id: pid,
                episode_number: 1,
                title: '第1集',
              });
              if (createRes.success && createRes.data?.id) {
                newEpisodeList.unshift(1);
                newIdMap[1] = createRes.data.id;
              }
            } catch (createErr) {
              console.error('[useEpisodeManager] 自动创建第1集失败:', createErr);
            }
          }
          if (newEpisodeList.length > 0) {
            setEpisodeList(newEpisodeList);
            setEpisodeIdMap(newIdMap);
            saveProjectEpisodeInfo(pid, newEpisodeList, currentEpisode, newIdMap);
            return newIdMap;
          }
        }
      } catch (e) {
        console.error('[useEpisodeManager] 从后端加载分集列表失败:', e);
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
          return newIdMap;
        }
      } catch (createErr) {
        console.error('[useEpisodeManager] 自动创建第1集失败:', createErr);
      }
      saveProjectEpisodeInfo(pid, [1], 1, {});
      return {};
    },
    [currentEpisode, saveProjectEpisodeInfo],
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
    setEpisodeDataVersion(result.episodeDataVersion);
    const ep = result.episodeData;
    const isSimplified = ep.isSimplifiedMode ?? (targetEpisode !== 1);
    return {
      // 项目级字段
      ...result.projectData,
      characters: result.characters,
      scenes: result.scenes,
      // 道具同为项目级资产，与角色/场景一同从服务端恢复（复用）
      props: result.props,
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
    async (episodeNumber: number) => {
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
        const flushed = await flushSave();
        if (!flushed) {
          console.warn('[handleSwitchEpisode] flush 失败，继续切换');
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
        saveProjectEpisodeInfo(pid, episodeList, episodeNumber, episodeIdMap);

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
      episodeList,
      episodeIdMap,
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

                // 后端彻底删除（分集/片段/片段数据/剧本/分集图片/快照/生成任务）
                const eid = episodeIdMap[episodeNumber];
                if (eid) {
                  try {
                    await projectSyncApi.deleteDramaEpisode(eid);
                    console.log(`[handleDeleteEpisode] 后端分集已删除: ${eid}`);
                  } catch (e) {
                    // 后端删除失败必须中止：否则本地已移除而后端残留，
                    // 新建同号分集时后端幂等接口会返回旧行，旧数据借服务端复活
                    console.error('[handleDeleteEpisode] 后端分集删除失败:', e);
                    message.error('后端分集删除失败，已取消删除，请重试');
                    return;
                  }
                }

                // 清除该集的本地缓存（IndexedDB + localStorage：分集数据/剧本/分集资产）
                try {
                  await clearEpisodeStorage(pid, episodeNumber);
                } catch (e) {
                  console.error('删除分集缓存失败:', e);
                }

                // 更新分集列表
                const newIdMap = { ...episodeIdMap };
                delete newIdMap[episodeNumber];
                setEpisodeIdMap(newIdMap);

                const newEpisodeList = episodeList.filter((ep) => ep !== episodeNumber);
                setEpisodeList(newEpisodeList);

                // 切换到前一集
                const prevEpisode = episodeList.filter((ep) => ep < episodeNumber).pop() || 1;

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
      episodeList,
      episodeIdMap,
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
      const newEpisodeNumber = Math.max(...episodeList, 0) + 1;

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
      setEpisodeDataVersion(result?.episodeDataVersion);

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
      const newState = useWorkflowStore.getState();
      await saveToServer(newState, newEpisodeNumber);

      // 步骤 6：更新本地状态和 localStorage
      const newIdMap = { ...episodeIdMap, [newEpisodeNumber]: newEpisodeId };
      const newEpisodeList = [...episodeList, newEpisodeNumber];
      setEpisodeList(newEpisodeList);
      setCurrentEpisode(newEpisodeNumber);
      setEpisodeIdMap(newIdMap);
      setCurrentEpisodeNumber(newEpisodeNumber);
      saveProjectEpisodeInfo(pid, newEpisodeList, newEpisodeNumber, newIdMap);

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
    episodeList,
    episodeIdMap,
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
      setEpisodeDataVersion(result.episodeDataVersion);
    }
    // 刷新前再次确认无未保存修改且上下文未变,避免覆盖用户刚输入的内容
    const latest = useWorkflowStore.getState();
    if (getUnsavedChanges() || latest.currentProjectId !== pid || latest.currentEpisodeNumber !== ep) {
      return;
    }
    useWorkflowStore.setState(buildSetStateFromLoadResult(result, pid, ep));
    console.log('[episodeManager] 已同步其他标签页保存的最新数据');
  }, [projectId, currentEpisode]);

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
    refreshCurrentEpisode,
  };
}
