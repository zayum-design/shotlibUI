/**
 * 手机扫码只读页数据加载 hook
 *
 * 镜像 WorkflowPage 的加载序列（loadModels → 分集列表 → loadWorkflowFromServer →
 * checkPendingVideoTasks），但只读：不做任何保存/导入/同步逻辑。
 * 手机浏览器无本地缓存，全部由后端数据重建生成所需状态（角色 hydration、
 * assetIdMap、videoModels）。
 *
 * PC→手机在途任务同步：手机与 PC 不共享 localStorage 任务队列，首屏一次性恢复
 * 无法感知 PC 端此后开始的生成，因此挂载后台轮询（见文件底部 mergeServerVideoState），
 * 只合并视频终态/在途任务标记，绝不回写、绝不清除本地在途任务。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useWorkflowStore, loadWorkflowFromServer } from '@/modules/create/drama/workflow/stores/workflowStore';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import type { Episode } from '@/shared/types';

/**
 * PC→手机在途任务同步合并（保守策略，只读原则）：
 * 每轮从后端拉当前分集片段数据，按片段 id 对齐后仅合并视频相关字段：
 * 1) 服务端有视频且本地无此视频（URL 不同）且本地无在途任务 → 采用服务端视频终态
 * 2) 服务端在途（videoTaskId + processing）且本地空闲无视频 → 接管在途标记，
 *    由调用方触发 checkPendingVideoTasks 启动既有 Bull/Phase2 轮询
 * 3) 服务端失败/超时且本地空闲无视频 → 采用失败状态展示
 * 绝不回写服务端、绝不清除本地在途任务（本地 isGenerating/videoTaskId 优先）。
 * @returns 是否接管了新的在途任务（调用方据此触发恢复轮询）
 */
function mergeServerVideoState(serverEpisodes: any[]): boolean {
  const state = useWorkflowStore.getState();
  const localById = new Map((state.episodes || []).map((e) => [e.id, e]));
  const updates = new Map<string, Partial<Episode>>();
  let adoptedPending = false;

  for (const se of serverEpisodes) {
    if (!se?.id) continue;
    const le = localById.get(se.id);
    if (!le) continue;
    const serverHasVideo = !!se.generatedVideoUrl || (se.generatedVideos?.length ?? 0) > 0;
    const localHasVideo = !!le.generatedVideoUrl || (le.generatedVideos?.length ?? 0) > 0;
    const localInFlight = !!le.isGenerating || !!le.videoTaskId;

    // 1) 服务端视频终态：同一视频不必处理；本地在途时不抢（交由本地轮询收尾）
    if (serverHasVideo) {
      const sameVideo = se.generatedVideoUrl && se.generatedVideoUrl === le.generatedVideoUrl;
      if (sameVideo || localInFlight) continue;
      updates.set(se.id, {
        generatedVideoUrl: se.generatedVideoUrl,
        generatedVideos: se.generatedVideos,
        generatedVideoAssetId: se.generatedVideoAssetId,
        isGenerating: false,
        videoTaskId: undefined,
        videoTaskNaming: undefined,
        videoTaskStatus: se.videoTaskStatus,
        videoTaskError: se.videoTaskError,
        videoGenerationProgress: 100,
      });
      console.log(`[mobile-sync] 采用服务端视频: episode=${se.id} title=${se.title}`);
      continue;
    }

    // 2) 接管 PC 端在途任务（本地必须完全空闲，避免竞态清掉本地刚提交的任务）
    if (se.videoTaskId && se.videoTaskStatus === 'processing' && !localInFlight && !localHasVideo) {
      updates.set(se.id, {
        videoTaskId: se.videoTaskId,
        videoTaskNaming: se.videoTaskNaming,
        videoTaskStatus: 'processing' as const,
        isGenerating: true,
      });
      adoptedPending = true;
      console.log(`[mobile-sync] 接管 PC 端在途任务: episode=${se.id} title=${se.title} taskId=${se.videoTaskId}`);
      continue;
    }

    // 3) 服务端失败/超时终态（本地空闲时展示，失败信息供卡片渲染）
    if (
      (se.videoTaskStatus === 'failed' || se.videoTaskStatus === 'timeout') &&
      !localInFlight && !localHasVideo
    ) {
      updates.set(se.id, {
        isGenerating: false,
        videoTaskStatus: se.videoTaskStatus,
        videoTaskError: se.videoTaskError,
        videoTaskId: se.videoTaskId,
        videoGenerationProgress: 0,
      });
      console.log(`[mobile-sync] 采用服务端失败状态: episode=${se.id} status=${se.videoTaskStatus}`);
    }
  }

  if (updates.size > 0) {
    useWorkflowStore.setState((s) => ({
      episodes: (s.episodes || []).map((e) => {
        const u = updates.get(e.id);
        return u ? { ...e, ...u } : e;
      }),
    }));
  }
  return adoptedPending;
}

export interface MobileDramaState {  loading: boolean;
  /** 加载失败信息（如 401 未登录由票据门拦截，这里主要是网络/项目不存在） */
  error: string | null;
  /** 项目名（projectData.projectName） */
  projectName: string;
  /** 后端分集号列表（升序） */
  episodeNumbers: number[];
  activeEpisode: number;
  /** 正在切换分集 */
  switching: boolean;
  /** 有片段处于生成中时锁定分集切换（防 store 覆盖导致轮询完成时 episode 失配丢 URL） */
  generatingLocked: boolean;
  loadEpisode: (episodeNumber: number) => Promise<void>;
}

export function useMobileDrama(projectId: string): MobileDramaState {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [projectName, setProjectName] = useState('');
  const [episodeNumbers, setEpisodeNumbers] = useState<number[]>([1]);
  const [activeEpisode, setActiveEpisode] = useState(1);
  const [switching, setSwitching] = useState(false);
  const mountedRef = useRef(true);

  const generatingLocked = useWorkflowStore((s) =>
    (s.episodes || []).some((e) => e.isGenerating),
  );

  // 供轮询读取最新值（避免 effect 依赖导致定时器重建）
  const activeEpisodeRef = useRef(activeEpisode);
  activeEpisodeRef.current = activeEpisode;
  const switchingRef = useRef(switching);
  switchingRef.current = switching;

  // PC→手机在途任务同步轮询：仅当前分集、页面可见、非分集切换中时执行；
  // 合并规则见 mergeServerVideoState（保守只读，绝不清本地在途任务）
  useEffect(() => {
    if (!projectId || loading) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const tick = async () => {
      if (stopped) return;
      if (document.visibilityState === 'visible' && !switchingRef.current) {
        try {
          const listRes = await projectSyncApi.getDramaEpisodes(projectId);
          const rows = (listRes.success && Array.isArray(listRes.data) ? listRes.data : []) as any[];
          const current = rows.find((r: any) => r.episode_number === activeEpisodeRef.current);
          if (current?.id) {
            const res = await projectSyncApi.getDramaEpisode(current.id);
            const serverEpisodes = res?.success ? res.data?.episodeData?.data?.episodes : null;
            if (Array.isArray(serverEpisodes) && serverEpisodes.length > 0) {
              const adoptedPending = mergeServerVideoState(serverEpisodes);
              if (adoptedPending) {
                // 接管在途任务后由既有恢复路由启动 Bull/Phase2 轮询
                useWorkflowStore.getState().checkPendingVideoTasks();
              }
            }
          }
        } catch (e) {
          // 静默失败：网络抖动下轮重试，不打扰用户
          console.warn('[useMobileDrama] PC 任务同步轮询失败（下轮重试）:', e);
        }
      }
      if (!stopped) timer = setTimeout(() => void tick(), 8000);
    };

    timer = setTimeout(() => void tick(), 8000);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [projectId, loading]);

  const applyLoadResult = useCallback(
    (result: NonNullable<Awaited<ReturnType<typeof loadWorkflowFromServer>>>, episodeNumber: number) => {
      useWorkflowStore.setState({
        ...result.projectData,
        characters: result.characters,
        scenes: result.scenes,
        props: result.props,
        ...result.episodeData,
        activePropIds: result.episodeData.activePropIds ?? [],
        // 显式覆盖 episodes：服务端没有该键时（该集无片段，服务端会删掉 episodes 键），
        // 浅合并不会覆盖 store 里上一集残留的片段 → 切集后旧片段泄漏到新分集
        episodes: (result.episodeData as any)?.episodes ?? [],
        script: result.script,
        currentProjectId: projectId,
        currentEpisodeNumber: episodeNumber,
        isSimplifiedMode: episodeNumber !== 1,
        previousEpisodeScript: episodeNumber === 1 ? '' : (result.episodeData.previousEpisodeScript ?? ''),
        previousEpisodeSummary: episodeNumber === 1 ? '' : (result.episodeData.previousEpisodeSummary ?? ''),
        isGeneratingScript: false,
        isParsingScript: false,
        isGeneratingEpisodes: false,
      });
    },
    [projectId],
  );

  const loadEpisode = useCallback(
    async (episodeNumber: number) => {
      if (!projectId) return;
      setSwitching(true);
      try {
        const result = await loadWorkflowFromServer(projectId, 'drama', episodeNumber);
        if (!mountedRef.current) return;
        if (result) {
          applyLoadResult(result, episodeNumber);
          setActiveEpisode(episodeNumber);
          // 恢复该分集未完成的视频生成轮询
          useWorkflowStore.getState().checkPendingVideoTasks();
        }
      } catch (e) {
        console.error('[useMobileDrama] 加载分集失败:', e);
      } finally {
        if (mountedRef.current) setSwitching(false);
      }
    },
    [projectId, applyLoadResult],
  );

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        // 模型列表（videoModels 等）——生成链路依赖
        await useWorkflowStore.getState().loadModels();
        if (cancelled) return;

        // 分集列表
        const res = await projectSyncApi.getDramaEpisodes(projectId);
        if (cancelled) return;
        const numbers =
          res.success && Array.isArray(res.data)
            ? (res.data as any[]).map((e) => e.episode_number as number).sort((a, b) => a - b)
            : [];
        if (numbers.length === 0) numbers.push(1);
        setEpisodeNumbers(numbers);

        // 首集数据
        const first = numbers[0];
        const result = await loadWorkflowFromServer(projectId, 'drama', first);
        if (cancelled) return;
        if (result) {
          applyLoadResult(result, first);
          setActiveEpisode(first);
          setProjectName(result.projectData?.projectName || '');
          useWorkflowStore.getState().checkPendingVideoTasks();
        } else {
          setError('项目不存在或加载失败');
        }
      } catch (e: any) {
        if (!cancelled) setError(e?.message || '加载失败，请检查网络后重试');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
  }, [projectId, applyLoadResult]);

  return { loading, error, projectName, episodeNumbers, activeEpisode, switching, generatingLocked, loadEpisode };
}
