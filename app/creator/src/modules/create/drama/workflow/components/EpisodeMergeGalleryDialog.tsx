import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Modal, Tooltip } from 'antd';
import { Clapperboard, Combine, ListVideo, Loader2, Sparkles, Video } from 'lucide-react';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { composeEpisodeVideosApi } from '../api/episodeApi';
import { useWorkflowStore } from '../stores/workflowStore';
import { getCurrentProjectAspectRatio, resolveSegmentVideoUrl } from '../utils/workflowUtils';
import {
  formatDuration,
  getCachedVideoDuration,
  probeVideoDuration,
} from '../utils/videoDurationUtils';

interface EpisodeMergeGalleryDialogProps {
  open: boolean;
  onClose: () => void;
  projectId?: string;
}

/** 单集的合并状态 */
type MergeStatus = 'idle' | 'partial' | 'merging' | 'done' | 'failed' | 'skipped';

/** 合并列表里的一集 */
interface MergeRow {
  episodeNumber: number;
  episodeId: string;
  title: string;
  /** 全部分集数（含未出片片段） */
  totalSegments: number;
  /** 已出片片段（按时间线顺序） */
  segments: { id: string; url: string; title: string; index: number }[];
  /** 生成失败/超时的片段数（这些片段用的是上一版视频，合并后仍是旧画面） */
  failedCount: number;
  /** 该集成片 URL（已有则直接展示） */
  composedVideoUrl: string;
  status: MergeStatus;
  error?: string;
}

const aspectClass = (r: string) =>
  r === '9:16' ? 'aspect-[9/16]' : r === '1:1' ? 'aspect-square' : 'aspect-video';

/** 右侧成片预览宽度：竖屏用窄宽度，横屏才用宽预览 */
const previewWidthClass = (r: string) => (r === '9:16' ? 'lg:w-[300px]' : r === '1:1' ? 'lg:w-[420px]' : 'lg:w-[560px]');

/** 分集详情取数并发数 */
const DETAIL_CONCURRENCY = 3;

/**
 * 全集合并成片弹窗
 *
 * 罗列项目内**每一集**片段合并后的成片：
 * - 已有成片的直接展示；**没有成片的自动合并**（逐集串行，避免并发转码打爆后端）
 * - 样式与 Step5「视频合成」一致：左侧片段时间线轨道 + 右侧成片预览
 * - 右上角：合并预览（连续播放各集成片）/ 合并视频（合并待合并的集）
 */
export const EpisodeMergeGalleryDialog: React.FC<EpisodeMergeGalleryDialogProps> = ({
  open,
  onClose,
  projectId,
}) => {
  const [rows, setRows] = useState<MergeRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  /** 合并预览弹窗 */
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewIdx, setPreviewIdx] = useState(0);
  /** 正在执行合并的队列数（>0 时按钮 loading；用计数而非布尔，避免两个队列互相提前解锁） */
  const [mergingCount, setMergingCount] = useState(0);
  /** 已探测到的片段时长：URL → 秒（独立 state，避免回写 rows 形成回环） */
  const [durationMap, setDurationMap] = useState<Map<string, number>>(() => new Map());
  /** 探测失败的视频 URL（显示「N 个未计入」） */
  const [failedUrls, setFailedUrls] = useState<Set<string>>(() => new Set());
  /** 加载完成计数：每次加载完成 +1，用于触发「自动合并」（避免用旧 rows 触发） */
  const [loadedToken, setLoadedToken] = useState(0);
  /**
   * 自动合并的幂等键：**已自动合并过的加载令牌**
   * 用令牌而不是布尔量 —— 布尔量在「重新打开弹窗」时会先被复位，
   * 导致合并 effect 拿着**上一轮的旧 rows** 就开跑（合成旧片段），
   * 还会吃掉本轮触发（新出现的待合并集永远合不上）。
   */
  const autoMergedTokenRef = useRef(0);
  /** 正在合并中的分集号（防止关窗重开时对同一集重复转码） */
  const mergingEpsRef = useRef<Set<number>>(new Set());
  /** 合并队列是否已在跑（自动队列与手动队列互斥，避免后端并发多路转码） */
  const queueRunningRef = useRef(false);
  /** 当前项目 id（合并过程中切换项目时，丢弃旧项目的合并结果） */
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  const aspectRatio = getCurrentProjectAspectRatio();

  // 加载全部分集：片段清单 + 已有成片
  useEffect(() => {
    if (!open) return;
    if (!projectId || projectId === 'default') {
      setRows([]);
      setError('未找到项目 ID，无法加载成片');
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError('');
    setRows([]);

    (async () => {
      try {
        const listRes = await projectSyncApi.getDramaEpisodes(projectId);
        if (cancelled) return;
        if (!listRes.success) {
          setError(listRes.message || '分集清单加载失败');
          return;
        }
        const list = Array.isArray(listRes.data)
          ? [...listRes.data].sort((a, b) => a.episode_number - b.episode_number)
          : [];

        const collected = new Array<MergeRow>(list.length);
        let cursor = 0;
        const worker = async () => {
          while (!cancelled) {
            const idx = cursor++;
            if (idx >= list.length) return;
            const ep = list[idx];
            let rawEpisodes: any[] = [];
            let composedVideoUrl = '';
            try {
              const detail = await projectSyncApi.getDramaEpisode(ep.id);
              const data = detail.data?.episodeData?.data;
              if (data) {
                rawEpisodes = Array.isArray(data.episodes) ? data.episodes : [];
                composedVideoUrl = typeof data.composedVideoUrl === 'string' ? data.composedVideoUrl : '';
              }
            } catch (e) {
              console.warn(`[EpisodeMergeGallery] 第${ep.episode_number}集数据加载失败:`, e);
            }
            if (cancelled) return;

            // 与 Step5 同口径：过滤软删除 + 按 id 去重 + 取当前可用视频
            const seen = new Set<string>();
            const segments = rawEpisodes
              .filter((e) => e && !e.deleted && e.id && !seen.has(e.id) && seen.add(e.id))
              .map((e, i) => ({
                id: e.id,
                url: resolveSegmentVideoUrl(e),
                title: e.title || `片段 ${i + 1}`,
                index: i,
              }));
            const readySegments = segments.filter((s) => s.url);
            // 重出失败/超时的片段：没有当前视频，用的是上一版 —— 合并进去仍是旧画面
            const failedCount = rawEpisodes.filter(
              (e) =>
                e &&
                !e.deleted &&
                (e.videoTaskStatus === 'failed' || e.videoTaskStatus === 'timeout'),
            ).length;

            collected[idx] = {
              episodeNumber: ep.episode_number,
              episodeId: ep.id,
              title: ep.title || `第${ep.episode_number}集`,
              totalSegments: segments.length,
              segments: readySegments,
              failedCount,
              composedVideoUrl,
              status: composedVideoUrl
                ? 'done'
                : readySegments.length === 0
                  ? 'skipped'
                  : readySegments.length < segments.length
                    ? 'partial'
                    : 'idle',
            };
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(DETAIL_CONCURRENCY, list.length) }, () => worker()),
        );
        if (cancelled) return;
        setRows(collected.filter(Boolean));
        setLoadedToken((t) => t + 1);
      } catch (e) {
        if (!cancelled) {
          console.error('[EpisodeMergeGallery] 成片列表加载失败:', e);
          setError(e instanceof Error ? e.message : '成片列表加载失败');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      // 复位加载态（关闭时请求在途 → 否则 loading 卡在 true，按钮/占位状态不对）
      setLoading(false);
    };
  }, [open, projectId]);

  // 探测各集片段时长（与 Step5 同口径，走共享缓存）
  // 注意：结果放独立 state，不回写 rows —— rows 是本 effect 的依赖，
  // 回写会形成「改依赖 → 触发 effect → 再改依赖」的回环（无限重渲染）
  useEffect(() => {
    if (!open || rows.length === 0) return;
    const urls: string[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      for (const s of row.segments) {
        if (!seen.has(s.url)) {
          seen.add(s.url);
          urls.push(s.url);
        }
      }
    }
    const pending = urls.filter((u) => getCachedVideoDuration(u) === undefined);
    if (pending.length === 0) return;

    let cancelled = false;
    const worker = async () => {
      while (!cancelled) {
        const url = pending.shift();
        if (!url) return;
        const sec = await probeVideoDuration(url);
        if (cancelled) return;
        if (sec !== null) {
          // 每探到一个就回填一次（渐进显示）
          setDurationMap((prev) => {
            const next = new Map(prev);
            next.set(url, sec);
            return next;
          });
        } else {
          // 探测失败：计入「未计入」，否则该集的合计时长永远算不出来
          setFailedUrls((prev) => {
            if (prev.has(url)) return prev;
            const next = new Set(prev);
            next.add(url);
            return next;
          });
        }
      }
    };
    void Promise.all(
      Array.from({ length: Math.min(4, pending.length) }, () => worker()),
    );
    return () => {
      cancelled = true;
    };
  }, [open, rows]);

  /** 派生：每集片段时长合计（秒）与未探完/失败的数量 */
  const rowsWithDuration = useMemo(
    () =>
      rows.map((row) => {
        let sum = 0;
        let pending = 0;
        let failed = 0;
        for (const s of row.segments) {
          const sec = durationMap.get(s.url) ?? getCachedVideoDuration(s.url);
          if (sec !== undefined) sum += sec;
          else if (failedUrls.has(s.url)) failed++;
          else pending++;
        }
        return {
          ...row,
          durationSum: row.segments.length > 0 ? sum : null,
          durationPending: pending,
          durationFailed: failed,
        };
      }),
    [rows, durationMap, failedUrls],
  );

  /**
   * 把合并结果写回该集数据
   *
   * 统一走**定向保存**：载荷不带 `episodes` → 后端 resolveEpisodesIntent 判 `keep`
   * → 保留既有片段引用、不重写/不删除 scene 行。
   *
   * 为什么当前分集也不能用 store 的全量保存：全量保存的载荷带 store 的 `episodes`
   * → 后端判 `replace` → **物理删除**服务端存在、而本地 store 没有的片段行
   * （另一端刚生成的片段会被删掉）。弹窗是「打开即写」的路径，不能冒这个险。
   * 当前分集额外更新 store 内存态：让 store 之后的保存带上新的成片 URL。
   */
  const persistComposedUrl = async (
    row: MergeRow,
    url: string,
  ): Promise<boolean> => {
    try {
      // 最多两次：409（其它端刚存过这一集）时用最新版本号重试一次
      for (let attempt = 0; attempt < 2; attempt++) {
        const detail = await projectSyncApi.getDramaEpisode(row.episodeId);
        const data = detail.data?.episodeData?.data;
        const version = (detail.data?.episodeData as any)?.version;
        if (typeof version !== 'number') {
          // 拿不到版本号就不盲写（expectedVersion 缺失 = 后端跳过版本校验 + 整行覆盖）
          console.warn(
            `[EpisodeMergeGallery] 第${row.episodeNumber}集拿不到版本号，跳过落库（成片 URL 未持久化）`,
          );
          return false;
        }
        const { episodes: _segments, ...rest } = (data || {}) as Record<string, any>;
        void _segments;
        try {
          const saved = await projectSyncApi.saveDramaEpisodeData(row.episodeId, {
            data: { ...rest, composedVideoUrl: url },
            expectedVersion: version,
          });
          if (saved.success) {
            // 当前分集：同步 store 内存态（store 后续保存会带上这个成片 URL）
            const store = useWorkflowStore.getState();
            const owner = (store as any).episodeDataOwner as number | undefined;
            if (owner && owner === row.episodeNumber) {
              useWorkflowStore.setState({ composedVideoUrl: url });
            }
            return true;
          }
          console.warn(
            `[EpisodeMergeGallery] 第${row.episodeNumber}集成片 URL 落库失败:`,
            saved.message,
          );
          return false;
        } catch (e: any) {
          if (e?.status !== 409 || attempt === 1) {
            console.warn(
              `[EpisodeMergeGallery] 第${row.episodeNumber}集成片 URL 落库失败:`,
              e,
            );
            return false;
          }
          console.warn(
            `[EpisodeMergeGallery] 第${row.episodeNumber}集保存冲突（409），刷新版本号重试`,
          );
        }
      }
      return false;
    } catch (e) {
      console.warn(`[EpisodeMergeGallery] 第${row.episodeNumber}集成片 URL 落库失败:`, e);
      return false;
    }
  };

  /** 合并单集：取该集已出片片段 → 调后端 FFmpeg 拼接 → 回填并落库 */
  const mergeOne = async (row: MergeRow): Promise<string | null> => {
    const targetProjectId = projectIdRef.current;
    // 同一集已在合并中 → 跳过（关窗重开时避免重复转码），但要把状态标出来，
    // 否则该集会一直停在「待合并」，用户以为没合
    if (mergingEpsRef.current.has(row.episodeNumber)) {
      setRows((prev) =>
        prev.map((r) =>
          r.episodeNumber === row.episodeNumber ? { ...r, status: 'merging' } : r,
        ),
      );
      return null;
    }
    mergingEpsRef.current.add(row.episodeNumber);
    try {
      // 该集片段以**服务端清单 + store 合并**为准（按 id 合并，store 更新鲜）
      // 并同步刷新行内时间线，保证「展示的片段」与「合成的片段」是同一批
      const store = useWorkflowStore.getState();
      const owner = (store as any).episodeDataOwner as number | undefined;
      // 服务端清单（row.segments）为准 + store 补充/更新（**按 id 合并**）
      // ⚠️ 旧实现用 store 的片段**整体覆盖**服务端清单（2026-11-21 复审 M14）：
      //   store 中该集片段比服务端少（另一端刚新增 / store 未刷新）⇒
      //   合成出**缺片成片**并被落库（persistComposedUrl 写成该集成片、行状态显示 done）
      //   ⇒ 用户拿到**永久缺片**的成片，且与弹窗自己「只合全部片段就绪的集」的规则自相矛盾。
      let segments = row.segments.map((s) => s.url).filter(Boolean);
      if (owner && owner === row.episodeNumber) {
        const seen = new Set<string>();
        const storeSegments = (store.episodes || [])
          .filter((ep) => ep && !ep.deleted && ep.id && !seen.has(ep.id) && seen.add(ep.id))
          .map((ep, i) => ({
            id: ep.id,
            url: resolveSegmentVideoUrl(ep),
            title: ep.title || `片段 ${i + 1}`,
            index: i,
          }))
          .filter((s) => !!s.url);
        if (storeSegments.length > 0) {
          // 按 id 合并两侧：服务端为准，store 补充/更新（URL 以 store 为准——更新鲜）
          const byId = new Map<string, { id: string; url: string; title: string; index: number }>();
          for (const s of row.segments) byId.set(s.id, s);
          for (const s of storeSegments) {
            const prev = byId.get(s.id);
            byId.set(s.id, prev ? { ...prev, url: s.url, title: s.title } : s);
          }
          const merged = Array.from(byId.values()).sort((a, b) => a.index - b.index);
          segments = merged.map((s) => s.url).filter(Boolean);
          setRows((prev) =>
            prev.map((r) =>
              r.episodeNumber === row.episodeNumber
                ? // 时间线换成**合并后**的片段（与实际合成的一致）
                  {
                    ...r,
                    segments: merged,
                    // 总数 = 两侧的片段总数（服务端总片数 ∪ store 片数）
                    totalSegments: Math.max(r.totalSegments, merged.length),
                  }
                : r,
            ),
          );
        }
      }
      if (segments.length === 0) {
        setRows((prev) =>
          prev.map((r) =>
            r.episodeNumber === row.episodeNumber
              ? { ...r, status: 'skipped', error: '没有已出片的片段' }
              : r,
          ),
        );
        return null;
      }

      setRows((prev) =>
        prev.map((r) =>
          r.episodeNumber === row.episodeNumber
            ? { ...r, status: 'merging', error: undefined }
            : r,
        ),
      );
      try {
        const res = await composeEpisodeVideosApi(
          segments.map((videoUrl) => ({ videoUrl })),
          targetProjectId,
        );
        if (!res.success || !res.data?.videoUrl) {
          throw new Error(res.message || '合并失败');
        }
        const url = res.data.videoUrl;
        // 合并期间可能切换了项目 → 旧项目的成片不能写进新项目的同号行
        if (projectIdRef.current !== targetProjectId) {
          console.warn(
            `[EpisodeMergeGallery] 合并期间项目已切换，丢弃第${row.episodeNumber}集的合并结果`,
          );
          return null;
        }
        setRows((prev) =>
          prev.map((r) =>
            r.episodeNumber === row.episodeNumber
              ? { ...r, composedVideoUrl: url, status: 'done', error: undefined }
              : r,
          ),
        );
        // ── F3：落库失败必须让用户看见（否则 UI 显示「已合并」但服务端没有该 URL）──
        const saved = await persistComposedUrl(row, url);
        if (!saved) {
          setRows((prev) =>
            prev.map((r) =>
              r.episodeNumber === row.episodeNumber
                ? {
                    ...r,
                    status: 'failed',
                    error: '成片已生成，但未能保存到服务器（点「合并视频」可重试）',
                  }
                : r,
            ),
          );
        }
        return url;
      } catch (e) {
        const msg = e instanceof Error ? e.message : '合并失败';
        console.error(`[EpisodeMergeGallery] 第${row.episodeNumber}集合并失败:`, e);
        setRows((prev) =>
          prev.map((r) =>
            r.episodeNumber === row.episodeNumber ? { ...r, status: 'failed', error: msg } : r,
          ),
        );
        return null;
      }
    } finally {
      mergingEpsRef.current.delete(row.episodeNumber);
    }
  };

  /** 串行合并一批分集（逐集转码，并发会打爆后端 CPU） */
  const runMergeQueue = async (targets: MergeRow[]) => {
    if (targets.length === 0) return;
    // 互斥：自动队列在跑时，手动点击不再起第二个队列（后端并发多路转码会打爆 CPU）
    if (queueRunningRef.current) {
      console.log('[EpisodeMergeGallery] 已有合并队列在跑，忽略本次触发');
      return;
    }
    queueRunningRef.current = true;
    setMergingCount((c) => c + 1);
    try {
      for (const target of targets) {
        await mergeOne(target);
      }
    } finally {
      queueRunningRef.current = false;
      setMergingCount((c) => Math.max(0, c - 1));
    }
  };

  // 打开弹窗后自动合并「还没合并」的集（每次加载完成跑一轮）
  useEffect(() => {
    if (!open || loadedToken === 0) return;
    // 幂等键用加载令牌：布尔量在重开弹窗时会先复位，导致拿旧 rows 开跑并吃掉本轮触发
    if (autoMergedTokenRef.current === loadedToken) return;
    autoMergedTokenRef.current = loadedToken;
    const need = rows.filter(
      (r) =>
        !r.composedVideoUrl &&
        r.status !== 'failed' &&
        r.segments.length > 0 &&
        // 只自动合「全部片段就绪」的集：半集就绪时合成出来的是**残缺成片**，
        // 落库后反而会让人以为这一集已经合完了
        r.segments.length === r.totalSegments,
    );
    if (need.length === 0) return;
    console.log(`[EpisodeMergeGallery] 自动合并 ${need.length} 集`);
    void runMergeQueue(need);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, loadedToken, rows]);

  /** 有成片的集（按分集序），用于合并预览 */
  const mergedRows = useMemo(
    () => rowsWithDuration.filter((r) => r.composedVideoUrl),
    [rowsWithDuration],
  );
  /** 待合并的集数（全部片段就绪 + 尚无成片） */
  const pendingCount = rows.filter(
    (r) => !r.composedVideoUrl && r.segments.length > 0 && r.segments.length === r.totalSegments,
  ).length;

  /**
   * 可合并的集：**全部片段都已就绪**的集
   *
   * 半集就绪时合成出来的是残缺成片，落库后这一集会被判为「已合并」，
   * 等缺的片段出片了也不会再自动重合成 → 用户拿到的是**永久缺片**的成片。
   * 需要合半集请用 Step5（它合的是当前分集已就绪的片段）。
   */
  const mergeableRows = useMemo(
    () => rows.filter((r) => r.segments.length > 0 && r.segments.length === r.totalSegments),
    [rows],
  );
  /** 待合并的：无成片，或上一轮落库失败需要重试 */
  const mergeTargets = useMemo(
    () => mergeableRows.filter((r) => !r.composedVideoUrl || r.status === 'failed'),
    [mergeableRows],
  );

  const handleMergeClick = () => {
    // 有待合并的先合并待合并的；全部已合并则整批重新合并
    const targets = mergeTargets.length > 0 ? mergeTargets : mergeableRows;
    void runMergeQueue(targets);
  };

  const handleClose = () => {
    // 主弹窗关闭时一并关掉合并预览（否则预览窗会留在屏幕上，重开时变成空白）
    setPreviewOpen(false);
    onClose();
  };

  const openPreview = () => {
    setPreviewIdx(0);
    setPreviewOpen(true);
  };

  // 预览索引兜底：合并完成后 mergedRows 变多/变少时都可能出现越界
  const safePreviewIdx =
    mergedRows.length === 0 ? 0 : Math.min(previewIdx, mergedRows.length - 1);

  return (
    <>
      <Modal
        open={open}
        onCancel={handleClose}
        footer={null}
        destroyOnHidden
        width="100%"
        style={{ top: 0, paddingBottom: 0, maxWidth: '100vw' }}
        styles={{ body: { height: 'calc(100vh - 110px)', overflowY: 'auto' } }}
        title={
          <div className="flex items-center justify-between gap-3 pr-8">
            <div className="flex items-center gap-2">
              <Combine size={18} className="text-accent-primary" />
              <span>全集合并成片</span>
              <span className="text-xs text-text-muted font-normal">
                共 {rowsWithDuration.length} 集，已合并 {mergedRows.length} 集
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Button
                icon={<ListVideo size={14} />}
                onClick={openPreview}
                disabled={mergedRows.length === 0}
                className="border-border"
              >
                合并预览
              </Button>
              <Button
                type="primary"
                icon={<Sparkles size={14} />}
                onClick={handleMergeClick}
                loading={mergingCount > 0}
                disabled={
                  mergingCount > 0 ||
                  rows.length === 0 ||
                  rows.every(
                    (r) => r.segments.length === 0 || r.segments.length !== r.totalSegments,
                  )
                }
                className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
              >
                {pendingCount > 0
                  ? `合并视频（${pendingCount} 集待合并）`
                  : `重新合并（${mergeableRows.length} 集）`}
              </Button>
            </div>
          </div>
        }
      >
        {error ? (
          <div className="py-6 text-center text-sm text-red-500">{error}</div>
        ) : (
          <div className="space-y-5">
            {loading && rowsWithDuration.length === 0 && (
              <div className="py-10 flex items-center justify-center gap-2 text-sm text-text-muted">
                <Loader2 size={16} className="animate-spin" />
                正在加载各集成片…
              </div>
            )}
            {rowsWithDuration.map((row) => (
              <div key={row.episodeNumber} className="flex flex-col lg:flex-row gap-4">
                {/* 片段时间线：与 Step5 同一套结构 */}
                <div className="flex-1 min-w-0 rounded-xl border border-border bg-bg-tertiary/30 p-4">
                  <div className="flex items-center justify-between mb-3">
                    <div className="flex items-center gap-2 text-text-primary">
                      <Clapperboard size={18} className="text-accent-primary" />
                      <span className="text-sm font-medium">
                        第{row.episodeNumber}集（共 {row.totalSegments} 个片段，已就绪{' '}
                        {row.segments.length} 个
                        {row.durationSum != null && row.segments.length > 0
                          ? `，合计时长 ${
                              row.durationPending > 0 ? '≈' : ''
                            }${formatDuration(row.durationSum)}${
                              row.durationFailed > 0
                                ? `（${row.durationFailed} 个未计入）`
                                : ''
                            }`
                          : ''}
                        ）
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      {row.status === 'merging' && (
                        <span className="inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded bg-accent-primary/10 text-accent-primary border border-accent-primary/20">
                          <Loader2 size={11} className="animate-spin" />
                          合并中
                        </span>
                      )}
                      {row.status === 'done' && row.composedVideoUrl && (
                        <Tooltip title="成片是合并时刻的快照；片段之后重新生成过的话，需要点「重新合并」刷新">
                          <span className="text-[11px] px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 border border-emerald-500/20 cursor-help">
                            已合并
                          </span>
                        </Tooltip>
                      )}
                      {row.status === 'idle' && (
                        <span className="text-[11px] px-1.5 py-0.5 rounded bg-bg-tertiary text-text-muted border border-border">
                          待合并
                        </span>
                      )}
                      {row.failedCount > 0 && (
                        <Tooltip
                          title={`${row.failedCount} 个片段最近一次生成失败/超时，合并进成片的是它们的上一版`}
                        >
                          <span className="text-[11px] px-1.5 py-0.5 rounded bg-red-500/10 text-red-500 border border-red-500/20 cursor-help">
                            失败 {row.failedCount}
                          </span>
                        </Tooltip>
                      )}
                      {row.status === 'partial' && (
                        <Tooltip title="该集还有片段未出片，自动合并不会处理；可点右上角「合并视频」用已就绪片段合成">
                          <span className="text-[11px] px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-600 border border-amber-500/20 cursor-help">
                            待出片完成 {row.segments.length}/{row.totalSegments}
                          </span>
                        </Tooltip>
                      )}
                      {row.status === 'failed' && (
                        <Tooltip title={row.error || '合并失败'}>
                          <span className="text-[11px] px-1.5 py-0.5 rounded bg-red-500/10 text-red-500 border border-red-500/20 cursor-help">
                            合并失败
                          </span>
                        </Tooltip>
                      )}
                      {row.status === 'skipped' && (
                        <span className="text-[11px] px-1.5 py-0.5 rounded bg-bg-tertiary text-text-muted border border-border">
                          无可合并片段
                        </span>
                      )}
                    </div>
                  </div>

                  {/* 片段缩略图轨道 */}
                  {row.segments.length === 0 ? (
                    <div className="py-6 text-center text-sm text-text-muted">
                      该集还没有已出片的片段
                    </div>
                  ) : (
                    <div className="flex gap-2 overflow-x-auto pb-2">
                      {row.segments.map((seg) => (
                        <div
                          key={seg.id}
                          className="flex-shrink-0 w-32 rounded-lg overflow-hidden border-2 border-transparent"
                        >
                          <div className={`${aspectClass(aspectRatio)} bg-bg-tertiary relative`}>
                            <video
                              src={seg.url}
                              muted
                              playsInline
                              preload="metadata"
                              className="w-full h-full object-cover"
                            />
                            <span className="absolute top-1 left-1 px-1 rounded bg-black/60 text-white text-[10px]">
                              #{seg.index + 1}
                            </span>
                          </div>
                          <div className="px-1.5 py-1 bg-bg-secondary text-center">
                            <span className="text-[10px] text-text-muted block truncate">
                              {seg.title}
                            </span>
                            <span className="text-[10px] text-text-muted">✓ 就绪</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* 右侧成片预览 */}
                <div
                  className={`w-full ${previewWidthClass(aspectRatio)} flex-shrink-0 rounded-xl border border-border bg-bg-tertiary/30 p-4`}
                >
                  <p className="text-xs text-text-muted mb-2">第{row.episodeNumber}集成片</p>
                  {row.composedVideoUrl ? (
                    <div className={`${aspectClass(aspectRatio)} w-full rounded overflow-hidden bg-black`}>
                      <video
                        key={row.composedVideoUrl}
                        src={row.composedVideoUrl}
                        controls
                        preload="metadata"
                        className="w-full h-full object-contain"
                      />
                    </div>
                  ) : (
                    <div
                      className={`${aspectClass(aspectRatio)} w-full rounded bg-bg-tertiary flex flex-col items-center justify-center gap-2 text-text-muted`}
                    >
                      {row.status === 'merging' ? (
                        <>
                          <Loader2 size={22} className="animate-spin" />
                          <span className="text-xs">合并中…</span>
                        </>
                      ) : (
                        <>
                          <Video size={22} />
                          <span className="text-xs">
                            {row.segments.length > 0 ? '尚未合并' : '无可合并片段'}
                          </span>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            ))}
            {rowsWithDuration.length === 0 && !loading && (
              <div className="py-10 text-center text-sm text-text-muted">该项目还没有分集</div>
            )}
          </div>
        )}
      </Modal>

      {/* 合并预览：按分集顺序连续播放各集成片 */}
      <Modal
        open={open && previewOpen}
        onCancel={() => setPreviewOpen(false)}
        footer={null}
        centered
        destroyOnHidden
        width={aspectRatio === '9:16' ? 480 : aspectRatio === '1:1' ? 768 : 1248}
        title={`合并预览（${safePreviewIdx + 1} / ${mergedRows.length}）`}
      >
        {mergedRows[safePreviewIdx] && (
          <div className="space-y-3">
            <div className={`${aspectClass(aspectRatio)} w-full rounded overflow-hidden bg-black`}>
              <video
                key={mergedRows[safePreviewIdx].composedVideoUrl}
                src={mergedRows[safePreviewIdx].composedVideoUrl}
                controls
                autoPlay
                className="w-full h-full object-contain"
                onEnded={() => {
                  if (safePreviewIdx < mergedRows.length - 1) setPreviewIdx(safePreviewIdx + 1);
                }}
              />
            </div>
            <div className="flex items-center justify-between">
              <span className="text-xs text-text-muted truncate">
                第{mergedRows[safePreviewIdx].episodeNumber}集
                {mergedRows[safePreviewIdx].title !== `第${mergedRows[safePreviewIdx].episodeNumber}集`
                  ? `（${mergedRows[safePreviewIdx].title}）`
                  : ''}
              </span>
              <div className="flex items-center gap-2">
                <Button size="small" disabled={safePreviewIdx === 0} onClick={() => setPreviewIdx(safePreviewIdx - 1)}>
                  上一集
                </Button>
                <Button
                  size="small"
                  disabled={safePreviewIdx >= mergedRows.length - 1}
                  onClick={() => setPreviewIdx(safePreviewIdx + 1)}
                >
                  下一集
                </Button>
              </div>
            </div>
          </div>
        )}
      </Modal>
    </>
  );
};
