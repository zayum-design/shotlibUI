/**
 * 手机扫码只读页数据加载 hook
 *
 * 镜像 WorkflowPage 的加载序列（loadModels → 分集列表 → loadWorkflowFromServer →
 * checkPendingVideoTasks），但只读：不做任何保存/导入/同步逻辑。
 * 手机浏览器无本地缓存，全部由后端数据重建生成所需状态（角色 hydration、
 * assetIdMap、videoModels），零新增轮询代码——生成状态由 store 既有轮询驱动。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useWorkflowStore, loadWorkflowFromServer } from '@/modules/create/drama/workflow/stores/workflowStore';
import { projectSyncApi } from '@/shared/services/projectSync.service';

export interface MobileDramaState {
  loading: boolean;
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

  const applyLoadResult = useCallback(
    (result: NonNullable<Awaited<ReturnType<typeof loadWorkflowFromServer>>>, episodeNumber: number) => {
      useWorkflowStore.setState({
        ...result.projectData,
        characters: result.characters,
        scenes: result.scenes,
        props: result.props,
        ...result.episodeData,
        activePropIds: result.episodeData.activePropIds ?? [],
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
