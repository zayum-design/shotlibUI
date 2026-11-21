import React, { useEffect, useMemo, useState } from 'react';
import { Button, Modal, Table, Tooltip } from 'antd';
import type { TableColumnsType } from 'antd';
import { RefreshCw, TriangleAlert } from 'lucide-react';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { resolveSegmentVideoUrl } from '../utils/workflowUtils';
import {
  formatDuration,
  formatGeneratedAt,
  getCachedVideoDuration,
  probeVideoDuration,
} from '../utils/videoDurationUtils';

interface EpisodeStatsDialogProps {
  open: boolean;
  onClose: () => void;
  projectId?: string;
}

/** 每集统计行（由分集数据派生，不含时长探测结果） */
interface EpisodeStatRow {
  key: string;
  episodeNumber: number;
  title: string;
  /** 片段总数（已剔除软删除片段） */
  segmentTotal: number;
  /** 成功生成视频的片段数 */
  successCount: number;
  /** 视频任务失败/超时的片段数 */
  failedCount: number;
  /** 未生成（含生成中）的片段数 */
  pendingCount: number;
  /** 成功视频 URL 列表（按片段顺序，可重复——合并成片也是按片段顺序拼接） */
  videoUrls: string[];
  /** 历史视频条数（含重出版本） */
  historyCount: number;
  /** 正在重新生成中的片段数（提交瞬间会清空 generatedVideoUrl，此刻统计到的是上一版） */
  regeneratingCount: number;
  /** 首次生成中的片段数（既无当前视频也无历史） */
  generatingCount: number;
  /** 最新一条成功视频的产出时间（unix ms） */
  latestGeneratedAt?: number;
  /** 该集数据异常说明（片段数据缺失等），有值时在行内标注 */
  loadNote?: string;
}

/** 统计行 + 时长探测结果 */
interface EpisodeStatView extends EpisodeStatRow {
  /** 已探测到的时长合计（秒） */
  durationSum: number;
  /** 已探测成功的视频数 */
  durationResolved: number;
  /** 探测失败（URL 失效/格式不支持）的视频数 */
  durationFailed: number;
  /** 仍在探测中的视频数 */
  durationPending: number;
}

/** 资产行创建时间与历史归档时间相差超过该值 → 判定为「导入/转存时新建的行」（时间是导入时刻） */
const IMPORT_ASSET_TIME_GAP_MS = 24 * 60 * 60 * 1000;

/** 视频时长探测并发数（每个请求只拉文件头，不下载整个视频） */
const PROBE_CONCURRENCY = 4;
/** 分集明细取数并发数（分集多时避免串行等待过久） */
const DETAIL_CONCURRENCY = 3;

/**
 * 构建「视频资产 id → 产出时间」映射
 *
 * 资产行 created_at ≈ 该视频的出片时刻（资产在视频产出后落库）。
 * 例外：**批量导入/转存**会在导入时刻新建一批资产行，此时 created_at 是「导入时刻」
 * 而不是出片时刻 —— 用「同一秒 ≥5 条」识别这类批次并剔除（有批次时这些行不作为时间来源，
 * 由历史时间戳兜底）。
 */
const buildAssetTimeMap = (assets: any[]): Map<string, number> => {
  const map = new Map<string, number>();
  const bySecond = new Map<number, number>();
  for (const a of assets) {
    if (!a?.id || !a?.created_at) continue;
    const t = Date.parse(a.created_at);
    if (!Number.isFinite(t)) continue;
    map.set(a.id, t);
    const sec = Math.floor(t / 1000);
    bySecond.set(sec, (bySecond.get(sec) || 0) + 1);
  }
  // 正常生成是分钟级散布，不会同秒；同一秒 ≥5 条 = 批量导入/转存
  const bulkSeconds = new Set<number>();
  for (const [sec, n] of bySecond) {
    if (n >= 5) bulkSeconds.add(sec);
  }
  if (bulkSeconds.size > 0) {
    for (const [id, t] of Array.from(map.entries())) {
      if (bulkSeconds.has(Math.floor(t / 1000))) map.delete(id);
    }
  }
  return map;
};

/** 取历史视频条目上的时间戳（unix ms） */
const pickVideoTimestamp = (v: any): number => {
  if (typeof v?.timestamp === 'number' && Number.isFinite(v.timestamp)) return v.timestamp;
  if (v?.createdAt) {
    const parsed = Date.parse(v.createdAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
};

/**
 * 取片段当前视频的产出时间
 *
 * 主口径：**视频资产行的 created_at**（资产在视频产出后落库，创建时间≈出片时刻）
 * —— 片段项里的 generatedVideos 只存「上一版」快照（当前版本从不入历史，
 * 且快照时间戳写的是「下一次生成提交时刻」），不能当当前视频的产出时间。
 *
 * 例外：导入/转存项目里资产行是**导入时刻**新建的（created_at 远晚于视频本身
 * 的产出时间），此时改用历史归档时间（更接近原始出片时刻）。
 *
 * 兜底：历史里最新的时间戳（旧数据没有资产行时，≈最近一次重新生成的提交时刻）
 */
const resolveVideoGeneratedAt = (
  ep: any,
  assetCreatedAt: Map<string, number>,
): number | undefined => {
  const history: any[] = Array.isArray(ep?.generatedVideos) ? ep.generatedVideos : [];
  let historyMax: number | undefined;
  for (const v of history) {
    const t = pickVideoTimestamp(v);
    if (t > 0 && (historyMax === undefined || t > historyMax)) historyMax = t;
  }

  const assetId = ep?.generatedVideoAssetId;
  const assetTime = assetId ? assetCreatedAt.get(assetId) : undefined;
  if (assetTime === undefined) return historyMax;
  // 资产行创建时间远晚于历史归档时间 → 多半是导入/转存时新建的行（时间是导入时刻）
  if (historyMax !== undefined && assetTime - historyMax > IMPORT_ASSET_TIME_GAP_MS) {
    return historyMax;
  }
  return assetTime;
};

/**
 * 由分集原始数据派生统计行
 * @param rawEpisodes 分集数据里的片段数组（含视频 URL / 历史版本 / 软删除标记）
 * @param fallbackScenes 片段元数据行（后端 scenes），仅在片段明细缺失时用于兜底计数
 * @param assetCreatedAt 视频资产 id → 产出时间（资产行 created_at）
 */
const buildStatRow = (
  episodeNumber: number,
  title: string,
  rawEpisodes: any[],
  fallbackScenes: any[] | undefined,
  assetCreatedAt: Map<string, number>,
): EpisodeStatRow => {
  const segments = (Array.isArray(rawEpisodes) ? rawEpisodes : []).filter(
    (ep) => ep && !ep.deleted,
  );
  const videoUrls: string[] = [];
  let failedCount = 0;
  let pendingCount = 0;
  let latestGeneratedAt: number | undefined;
  let historyCount = 0;
  let regeneratingCount = 0;
  let generatingCount = 0;

  for (const ep of segments) {
    const history: any[] = Array.isArray(ep?.generatedVideos) ? ep.generatedVideos : [];
    historyCount += history.length;

    const taskStatus = ep?.videoTaskStatus;
    // 判定顺序很重要：**失败/超时优先于「有没有视频」**
    // 重出失败时 generatedVideoUrl 不会被还原（仍是空），历史回退能取到某一版旧视频；
    // 若先判 url，会把「重出失败的片段」算成成功（成功数/时长/时间三项一起失真）。
    if (taskStatus === 'failed' || taskStatus === 'timeout') {
      failedCount++;
      continue;
    }

    const url = resolveSegmentVideoUrl(ep);
    if (url) {
      videoUrls.push(url);
      // 重出中：提交瞬间清空了 generatedVideoUrl，此刻统计到的是上一版视频
      if (taskStatus === 'processing') regeneratingCount++;
      const at = resolveVideoGeneratedAt(ep, assetCreatedAt);
      if (at !== undefined && (latestGeneratedAt === undefined || at > latestGeneratedAt)) {
        latestGeneratedAt = at;
      }
    } else if (taskStatus === 'processing') {
      // 首出生成中：既没视频也没历史 —— 不能算「待生成」（用户会重复生成）
      generatingCount++;
    } else {
      pendingCount++;
    }
  }

  // 兜底：片段明细缺失（episode_data 无 episodes）但后端有片段元数据行时，
  // 用 status 统计成功数（completed = 该片段已出片），此时拿不到视频 URL → 时长无法统计
  let loadNote: string | undefined;
  if (segments.length === 0 && Array.isArray(fallbackScenes) && fallbackScenes.length > 0) {
    const completed = fallbackScenes.filter((s) => s?.status === 'completed').length;
    loadNote = '片段明细缺失（总数含已删除片段），时长未计入';
    return {
      key: String(episodeNumber),
      episodeNumber,
      title,
      segmentTotal: fallbackScenes.length,
      successCount: completed,
      failedCount: 0,
      pendingCount: fallbackScenes.length - completed,
      videoUrls: [],
      historyCount: 0,
      regeneratingCount: 0,
      generatingCount: 0,
      latestGeneratedAt: undefined,
      loadNote,
    };
  }

  return {
    key: String(episodeNumber),
    episodeNumber,
    title,
    segmentTotal: segments.length,
    successCount: videoUrls.length,
    failedCount,
    pendingCount,
    videoUrls,
    historyCount,
    regeneratingCount,
    generatingCount,
    latestGeneratedAt,
    loadNote,
  };
};

/**
 * 生成统计弹窗
 *
 * 列出项目内**每一集**的：
 * - 成功生成的视频数量（成功 / 片段总数，失败数单独标注）
 * - 视频合集的合计时长（按实际出片时长统计：逐个读视频元数据累加）
 * - 最新一条视频的产出时间
 *
 * 数据来源：后端分集清单、分集数据与视频资产（数据库为唯一真相源）；
 * 时长探测结果按视频 URL 缓存，二次打开弹窗秒出。
 */
export const EpisodeStatsDialog: React.FC<EpisodeStatsDialogProps> = ({
  open,
  onClose,
  projectId,
}) => {
  const [rows, setRows] = useState<EpisodeStatRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  /** 已探测到的视频时长：URL → 秒 */
  const [durationMap, setDurationMap] = useState<Map<string, number>>(() => new Map());
  /** 探测失败的视频 URL */
  const [failedUrls, setFailedUrls] = useState<Set<string>>(() => new Set());
  /** 重新加载的触发器（点「刷新」自增） */
  const [reloadToken, setReloadToken] = useState(0);

  // 打开弹窗时加载全部分集数据（后端为权威清单）
  useEffect(() => {
    if (!open) return;
    if (!projectId || projectId === 'default') {
      setRows([]);
      setError('未找到项目 ID，无法加载统计');
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError('');
    // 先清空上一轮数据，避免重开时先闪一屏旧数字
    setRows([]);

    (async () => {
      try {
        // 视频资产行：created_at ≈ 该视频的产出时刻（当前版本不入片段历史，只能靠它）
        // 分集清单与资产列表并行拉取
        const [listRes, assetRes] = await Promise.all([
          projectSyncApi.getDramaEpisodes(projectId),
          projectSyncApi
            .listProjectAssets(projectId, 'video_asset')
            .catch((e) => {
              console.warn(
                '[EpisodeStatsDialog] 视频资产时间加载失败（时间列退回历史兜底）:',
                e,
              );
              return { success: false, data: [] as any[] };
            }),
        ]);
        if (cancelled) return;

        const assetCreatedAt = buildAssetTimeMap(
          assetRes.success && Array.isArray(assetRes.data) ? assetRes.data : [],
        );

        if (!listRes.success) {
          setError(listRes.message || '分集清单加载失败');
          setRows([]);
          return;
        }
        const list = Array.isArray(listRes.data)
          ? [...listRes.data].sort((a, b) => a.episode_number - b.episode_number)
          : [];

        // 分集明细限并发取数：单集失败只影响该集，不阻断其它集
        const collected = new Array<EpisodeStatRow>(list.length);
        let cursor = 0;
        const worker = async () => {
          while (!cancelled) {
            const idx = cursor++;
            if (idx >= list.length) return;
            const ep = list[idx];
            let rawEpisodes: any[] = [];
            let scenes: any[] | undefined;
            let loadFailed = false;
            try {
              const detail = await projectSyncApi.getDramaEpisode(ep.id);
              if (detail.success && detail.data?.episodeData?.data) {
                rawEpisodes = detail.data.episodeData.data.episodes || [];
              } else {
                loadFailed = true;
              }
              if (Array.isArray(detail.data?.scenes)) scenes = detail.data.scenes;
            } catch (e) {
              // 单集取数失败不影响其它集，控制台留痕 + 该集标注
              console.warn(`[EpisodeStatsDialog] 第${ep.episode_number}集数据加载失败:`, e);
              loadFailed = true;
            }
            if (cancelled) return;
            const row = buildStatRow(
              ep.episode_number,
              ep.title || `第${ep.episode_number}集`,
              rawEpisodes,
              scenes,
              assetCreatedAt,
            );
            // 取数失败不能显示成「0 / 0」（会被误读成该集没片段）
            if (loadFailed) row.loadNote = '该集数据加载失败';
            collected[idx] = row;
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(DETAIL_CONCURRENCY, list.length) }, () => worker()),
        );
        if (cancelled) return;
        setRows(collected.filter(Boolean));
      } catch (e) {
        if (!cancelled) {
          console.error('[EpisodeStatsDialog] 统计加载失败:', e);
          setError(e instanceof Error ? e.message : '统计加载失败');
          setRows([]);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      // 关闭/重载时复位加载态（避免关窗时请求在途导致按钮永久禁用）
      setLoading(false);
    };
  }, [open, projectId, reloadToken]);

  // 逐个探测成功视频的实际时长（限并发），结果渐进回填
  useEffect(() => {
    if (!open || rows.length === 0) return;

    const allUrls: string[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      for (const url of row.videoUrls) {
        if (!seen.has(url)) {
          seen.add(url);
          allUrls.push(url);
        }
      }
    }
    const pending = allUrls.filter((u) => getCachedVideoDuration(u) === undefined);
    if (pending.length === 0) return;

    let cancelled = false;
    let cursor = 0;

    const worker = async () => {
      while (!cancelled) {
        const idx = cursor++;
        if (idx >= pending.length) return;
        const url = pending[idx];
        // 重试前先把「探测失败」标记摘掉，避免重试期间被显示成「未计入」
        setFailedUrls((prev) => {
          if (!prev.has(url)) return prev;
          const next = new Set(prev);
          next.delete(url);
          return next;
        });
        const seconds = await probeVideoDuration(url);
        if (cancelled) return;
        if (seconds !== null) {
          setDurationMap((prev) => {
            const next = new Map(prev);
            next.set(url, seconds);
            return next;
          });
        } else {
          setFailedUrls((prev) => {
            const next = new Set(prev);
            next.add(url);
            return next;
          });
        }
      }
    };

    void Promise.all(
      Array.from({ length: Math.min(PROBE_CONCURRENCY, pending.length) }, () => worker()),
    );

    return () => {
      cancelled = true;
    };
  }, [open, rows]);

  // 汇总每集的时长结果
  const viewRows: EpisodeStatView[] = useMemo(
    () =>
      rows.map((row) => {
        let durationSum = 0;
        let durationResolved = 0;
        let durationFailed = 0;
        let durationPending = 0;
        for (const url of row.videoUrls) {
          const seconds = durationMap.get(url) ?? getCachedVideoDuration(url);
          if (seconds !== undefined) {
            durationSum += seconds;
            durationResolved++;
          } else if (failedUrls.has(url)) {
            durationFailed++;
          } else {
            durationPending++;
          }
        }
        return { ...row, durationSum, durationResolved, durationFailed, durationPending };
      }),
    [rows, durationMap, failedUrls],
  );

  const columns: TableColumnsType<EpisodeStatView> = [
    {
      title: '分集',
      dataIndex: 'episodeNumber',
      width: 150,
      render: (_, row) => (
        <div className="min-w-0">
          <div className="text-text-primary text-sm font-medium">第{row.episodeNumber}集</div>
          {row.title && row.title !== `第${row.episodeNumber}集` && (
            <div className="text-text-muted text-xs truncate">{row.title}</div>
          )}
        </div>
      ),
    },
    {
      title: '成功视频',
      dataIndex: 'successCount',
      width: 160,
      render: (_, row) => (
        <div className="flex items-center gap-1.5 flex-wrap">
          <Tooltip
            title={
              row.historyCount > row.successCount
                ? `含 ${row.historyCount} 条历史版本视频（重出）`
                : undefined
            }
          >
            <span className="text-text-primary text-sm">
              <span className="font-medium">{row.successCount}</span>
              <span className="text-text-muted"> / {row.segmentTotal}</span>
            </span>
          </Tooltip>
          {row.failedCount > 0 && (
            <Tooltip title={`${row.failedCount} 个片段视频生成失败或超时`}>
              <span className="inline-flex items-center gap-0.5 text-[10px] px-1 rounded bg-red-500/10 text-red-500 border border-red-500/20 cursor-help">
                <TriangleAlert size={10} />
                失败 {row.failedCount}
              </span>
            </Tooltip>
          )}
          {row.generatingCount > 0 && (
            <Tooltip title="这些片段的视频正在生成中">
              <span className="text-[10px] px-1 rounded bg-accent-primary/10 text-accent-primary border border-accent-primary/20 cursor-help">
                生成中 {row.generatingCount}
              </span>
            </Tooltip>
          )}
          {row.pendingCount > 0 && (
            <span className="text-[10px] px-1 rounded bg-bg-tertiary text-text-muted border border-border">
              待生成 {row.pendingCount}
            </span>
          )}
          {row.regeneratingCount > 0 && (
            <Tooltip title="该片段的落库状态是「生成中」（可能是中断遗留），此刻统计到的是历史版本视频；与 Step5 合并预览同口径">
              <span className="text-[10px] px-1 rounded bg-accent-primary/10 text-accent-primary border border-accent-primary/20 cursor-help">
                生成中 {row.regeneratingCount}
              </span>
            </Tooltip>
          )}
          {row.loadNote && (
            <Tooltip title={row.loadNote}>
              <span className="text-[10px] px-1 rounded bg-amber-500/10 text-amber-600 border border-amber-500/20 cursor-help">
                数据不全
              </span>
            </Tooltip>
          )}
        </div>
      ),
    },
    {
      title: '合计时长',
      key: 'durationSum',
      width: 190,
      render: (_, row) => {
        if (row.successCount === 0 || row.videoUrls.length === 0) {
          return <span className="text-text-muted text-sm">—</span>;
        }
        const total = row.durationResolved + row.durationFailed + row.durationPending;
        // 一个都没探到时显示「—」（显示「0秒」会被当成这集真的没有时长）
        if (row.durationResolved === 0 && row.durationPending === 0 && row.durationFailed > 0) {
          return (
            <Tooltip title="视频地址失效、格式不支持或探测超时，未能读到时长">
              <span className="text-text-muted text-sm cursor-help">—（全部未计入）</span>
            </Tooltip>
          );
        }
        // 未探测完时主数字只是「已探测部分的和」，必须弱化并加 ≈，不能当最终值看
        const partial = row.durationPending > 0;
        return (
          <div className="flex items-baseline gap-1.5 flex-wrap">
            <span
              className={
                partial
                  ? 'text-text-muted text-sm'
                  : 'text-text-primary text-sm font-medium'
              }
            >
              {partial ? '≈' : ''}
              {formatDuration(row.durationSum)}
            </span>
            {partial && (
              <span className="text-text-muted text-xs">
                计算中 {row.durationResolved}/{total}
              </span>
            )}
            {row.durationFailed > 0 && (
              <Tooltip title="视频地址失效、格式不支持或探测超时，未计入合计时长">
                <span className="text-text-muted text-xs cursor-help">
                  {row.durationFailed} 个未计入
                </span>
              </Tooltip>
            )}
          </div>
        );
      },
    },
    {
      title: '最新生成时间',
      dataIndex: 'latestGeneratedAt',
      width: 130,
      render: (_, row) => (
        <Tooltip
          title={
            row.latestGeneratedAt === undefined
              ? '没有可用的时间记录（该集视频没有资产行，也没有历史时间戳）'
              : '视频资产行的创建时间（≈该视频出片时刻）；无资产行时退到历史归档时间（≈最近一次重出的提交时刻）'
          }
        >
          <span className="text-text-secondary text-sm">
            {formatGeneratedAt(row.latestGeneratedAt)}
          </span>
        </Tooltip>
      ),
    },
  ];

  const totalSuccess = viewRows.reduce((sum, r) => sum + r.successCount, 0);
  const totalDuration = viewRows.reduce((sum, r) => sum + r.durationSum, 0);
  const totalFailed = viewRows.reduce((sum, r) => sum + r.durationFailed, 0);
  const probing = viewRows.some((r) => r.durationPending > 0);

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      centered
      destroyOnHidden
      width={760}
      title={
        <div className="flex items-center justify-between gap-3">
          <span>生成统计</span>
          <Button
            size="small"
            icon={<RefreshCw size={14} className={loading ? 'animate-spin' : undefined} />}
            onClick={() => setReloadToken((t) => t + 1)}
            disabled={loading}
          >
            刷新
          </Button>
        </div>
      }
    >
      {error ? (
        <div className="py-6 text-center text-sm text-red-500">{error}</div>
      ) : (
        <>
          <Table<EpisodeStatView>
            rowKey="key"
            size="small"
            columns={columns}
            dataSource={viewRows}
            loading={loading}
            pagination={false}
            scroll={{ y: 420 }}
          />
          <div className="mt-3 flex items-center justify-between gap-3 text-xs text-text-muted">
            <span>
              共 {viewRows.length} 集 · 成功视频 {totalSuccess} 个 ·{' '}
              {probing
                ? `时长统计中（已累计 ${formatDuration(totalDuration)}）`
                : `合计 ${formatDuration(totalDuration)}${
                    totalFailed > 0 ? `（不含 ${totalFailed} 个失效视频）` : ''
                  }`}
            </span>
            <span>数据来源：后端分集数据（数据库为准）</span>
          </div>
        </>
      )}
    </Modal>
  );
};
