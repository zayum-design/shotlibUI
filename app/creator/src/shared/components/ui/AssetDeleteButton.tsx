/**
 * AssetDeleteButton —— 场景/道具的「删除」按钮（含引用检查）
 *
 * 规则（2026-11-21 用户明确要求）：
 * **片段已生成并引用了该场景/道具 → 不允许删除**；
 * 还没被任何片段引用（没生成/没引用）→ 可以删除。
 *
 * 为什么必须做跨分集检查：场景/道具是**项目级**资产（所有分集共享同一条），
 * 当前集没引用不代表别的集没引用 —— 第 1 集生成的片段引用了场景 X，
 * 在第 2 集删掉 X 会让第 1 集的片段失去场景参考图（画面元素缺失）。
 *
 * 引用判定口径见 utils/assetUsageCount.ts（与装配层 subjectStillUsed 对齐）。
 */
import React, { useCallback, useState } from 'react';
import { Modal, Spin, Tooltip } from 'antd';
import { Trash2 } from 'lucide-react';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import {
  countSceneUsage,
  countPropUsage,
  countCharacterUsage,
  type AssetUsage,
} from '@/modules/create/drama/workflow/utils/assetUsageCount';
import { loadEpisodeDataFromStorage } from '@/modules/create/drama/workflow/stores/workflowStore.storage';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { userStorage } from '@/shared/utils/userScopedStorage';
import { message } from '@/shared/utils/message';

type AssetKind = 'character' | 'scene' | 'prop';

interface AssetDeleteButtonProps {
  kind: AssetKind;
  assetId: string;
  assetName: string;
  /** 按钮样式（与所在按钮行保持一致） */
  className?: string;
}

interface UsageState {
  loading: boolean;
  usage: AssetUsageWithFailure;
}

const EMPTY: AssetUsage = { episodeCount: 0, shotCount: 0 };

/**
 * usage + 「引用检查失败」标记
 *
 * 为什么要区分「确认无引用」与「检查失败」：
 * 检查失败时引用计数偏小（读不到的那集没参与统计），
 * 若仍按 0 引用放行删除 ⇒ 可能删掉**别的分集正在引用**的场景/道具（画面元素凭空消失）。
 * 故失败时必须按「有引用」处理：禁止删除，并如实告知用户「无法确认」，
 * 不能编造「正被 1 个片段引用」这种假事实。
 */
interface AssetUsageWithFailure extends AssetUsage {
  /** 引用检查失败（部分分集读取失败）——无法确认是否被引用 */
  failed?: boolean;
}

/** collectAllEpisodes 的返回：片段集合 + 是否有分集读失败 */
interface CollectedEpisodes {
  episodes: any[];
  /** 是否有分集读取失败（该集未参与引用统计 ⇒ 计数偏小） */
  hadFailure: boolean;
}

/**
 * 收集本项目**所有分集**的片段（当前集从 store 取，其余集从缓存取、缓存缺失回退后端）
 */
async function collectAllEpisodes(
  projectId: string | undefined,
  currentEpisodeNumber: number | undefined,
  currentEpisodes: any[] | undefined,
): Promise<CollectedEpisodes> {
  const all: any[] = Array.isArray(currentEpisodes) ? [...currentEpisodes] : [];
  let hadFailure = false;
  if (!projectId || projectId === 'default') return { episodes: all, hadFailure };
  /** 按片段 id 去重（当前集与缓存可能重复命中同一片段） */
  const seenIds = new Set<string>(all.map((e) => e?.id).filter(Boolean));

  let epNumbers: number[] = [];
  let episodeIdMap: Record<string, string> = {};
  try {
    const raw = userStorage.getItem(`shotlib_episode_list_${projectId}`);
    if (raw) {
      const info = JSON.parse(raw);
      if (Array.isArray(info?.episodes)) epNumbers = info.episodes;
      if (info?.episodeIdMap && typeof info.episodeIdMap === 'object') {
        episodeIdMap = info.episodeIdMap;
      }
    }
  } catch (e) {
    console.warn('[AssetDeleteButton] 读取分集清单失败:', e);
    // 分集清单都读不到 ⇒ 其它集是否有引用完全不可知
    hadFailure = true;
  }

  for (const epNumber of epNumbers) {
    if (!Number.isFinite(Number(epNumber))) continue;
    const n = Number(epNumber);
    // 当前集已从 store 取过，跳过避免重复计数
    if (n === currentEpisodeNumber) continue;
    try {
      // 先读本地缓存（idb 优先，快）
      let eps: any[] | undefined;
      const cached = await loadEpisodeDataFromStorage(projectId, n);
      if (cached && Array.isArray(cached.episodes)) {
        eps = cached.episodes;
      } else {
        // 缓存缺失（没打开过该集）→ 回退后端，避免漏判「无引用」而误删
        const epId = episodeIdMap[String(n)];
        if (epId) {
          const epRes = await projectSyncApi.getDramaEpisode(epId);
          const data = epRes?.success ? epRes.data?.episodeData?.data : null;
          if (data && Array.isArray(data.episodes)) eps = data.episodes;
        } else {
          // 既无缓存又无 episodeId → 这一集读不到 ⇒ 无法确认是否有引用
          console.warn(`[AssetDeleteButton] 第${n}集无本地缓存且无 episodeId，无法检查引用`);
          hadFailure = true;
        }
      }
      if (Array.isArray(eps)) {
        for (const ep of eps) {
          const epId = ep?.id;
          if (epId && seenIds.has(epId)) continue;
          if (epId) seenIds.add(epId);
          all.push(ep);
        }
      }
    } catch (e) {
      // 读失败不能静默跳过：跳过 ⇒ 引用计数偏小 ⇒ 误判「无引用」而放行删除
      console.warn(`[AssetDeleteButton] 读取第${n}集片段失败:`, e);
      hadFailure = true;
    }
  }

  return { episodes: all, hadFailure };
}

export const AssetDeleteButton: React.FC<AssetDeleteButtonProps> = ({
  kind,
  assetId,
  assetName,
  className = '',
}) => {
  const { episodes, currentProjectId, currentEpisodeNumber, removeCharacter, removeScene, removeProp } =
    useWorkflowStore();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<UsageState>({ loading: true, usage: EMPTY });

  const label = kind === 'character' ? '角色' : kind === 'scene' ? '场景' : '道具';

  /** 打开弹窗并检查全分集引用 */
  const handleOpen = useCallback(async () => {
    setOpen(true);
    setState({ loading: true, usage: EMPTY });
    try {
      const { episodes: all, hadFailure } = await collectAllEpisodes(
        currentProjectId,
        currentEpisodeNumber,
        episodes,
      );
      const usage =
        kind === 'character'
          ? countCharacterUsage(assetId, all)
          : kind === 'scene'
            ? countSceneUsage(assetId, all)
            : countPropUsage(assetId, assetName, all);
      // 任一分集读失败 ⇒ 计数偏小、不能按「无引用」放行 ⇒ 标记失败，弹窗按「有引用」处理
      setState({ loading: false, usage: { ...usage, failed: hadFailure || undefined } });
    } catch (e) {
      console.error('[AssetDeleteButton] 引用检查失败:', e);
      // 检查失败时**保守处理**：当作有引用，禁止删除（宁可删不掉，也不要误删）
      // ⚠️ 不能伪造「正被 1 个片段引用」——那是编造的事实；如实告知「检查失败」
      setState({ loading: false, usage: { episodeCount: 0, shotCount: 0, failed: true } });
    }
  }, [assetId, assetName, currentEpisodeNumber, currentProjectId, episodes, kind]);

  const handleClose = useCallback(() => setOpen(false), []);

  const handleConfirm = useCallback(() => {
    // 引用检查失败时禁止删除（保守处理）
    if (state.usage.failed) return;
    if (kind === 'character') removeCharacter(assetId);
    else if (kind === 'scene') removeScene(assetId);
    else removeProp(assetId);
    setOpen(false);
    message.success(`已删除${label}「${assetName}」`);
  }, [assetId, assetName, kind, label, removeCharacter, removeProp, removeScene, state.usage.failed]);

  /** 引用检查失败：无法确认是否被引用 ⇒ 禁止删除 */
  const checkFailed = !state.loading && !!state.usage.failed;
  const hasUsage = !state.loading && !state.usage.failed && state.usage.episodeCount > 0;

  return (
    <>
      <Tooltip title={`删除${label}`}>
        <button
          onClick={handleOpen}
          className={className || 'flex items-center px-2 py-2 border border-border text-text-secondary rounded-lg hover:border-red-500 hover:text-red-500 transition-colors'}
          aria-label={`删除${label}`}
        >
          <Trash2 size={14} />
        </button>
      </Tooltip>

      <Modal
        open={open}
        title={`删除${label}「${assetName}」`}
        onCancel={handleClose}
        maskClosable={false}
        footer={
          hasUsage ? (
            <button
              onClick={handleClose}
              className="px-4 py-2 rounded-lg bg-bg-tertiary text-text-primary border border-border hover:bg-bg-tertiary/80 transition-colors text-sm"
            >
              知道了
            </button>
          ) : (
            <div className="flex justify-end gap-2">
              <button
                onClick={handleClose}
                className="px-4 py-2 rounded-lg bg-bg-tertiary text-text-primary border border-border hover:bg-bg-tertiary/80 transition-colors text-sm"
              >
                取消
              </button>
              <button
                onClick={handleConfirm}
                disabled={state.loading || checkFailed}
                className="px-4 py-2 rounded-lg bg-red-500 text-white border border-red-500/30 hover:bg-red-500/80 transition-colors disabled:opacity-50 disabled:cursor-not-allowed text-sm"
              >
                删除
              </button>
            </div>
          )
        }
      >
        {state.loading ? (
          <div className="flex items-center gap-2 py-4 text-sm text-text-secondary">
            <Spin size="small" />
            正在检查各分集引用…
          </div>
        ) : checkFailed ? (
          <div className="space-y-2">
            <p className="text-sm text-red-600">
              引用检查失败，无法确认是否被引用，请稍后重试。
            </p>
            <p className="text-xs text-text-secondary">
              部分分集的数据读取失败，引用统计不完整。为避免删除后其它分集失去{label}参考
              （画面元素缺失），本次已暂停删除操作。
            </p>
          </div>
        ) : hasUsage ? (
          <div className="space-y-2">
            <p className="text-sm text-red-600">
              该{label}正被 {state.usage.episodeCount} 个片段
              {state.usage.shotCount > 0 ? `、${state.usage.shotCount} 个分镜` : ''}
              引用，不能删除。
            </p>
            <p className="text-xs text-text-secondary">
              片段已经生成并引用了它，删除后这些片段会失去{label}参考（画面元素缺失）。
              如需删除，请先删除引用它的片段。
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-sm">确认删除该{label}？删除后不可恢复。</p>
            <p className="text-xs text-text-secondary">
              {label}是项目级资产（所有分集共享），删除后本项目内所有分集都不能再使用它；
              已生成的视频不受影响。{label}图仍保留在项目资产库中。
            </p>
          </div>
        )}
      </Modal>
    </>
  );
};
