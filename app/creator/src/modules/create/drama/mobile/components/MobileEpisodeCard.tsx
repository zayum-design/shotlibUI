/**
 * 手机端片段卡片：状态徽标 + 视频模型/分辨率选择 + 生成视频 + 完成后播放
 *
 * 模型/分辨率控件复刻 PC EpisodeCard 语义（同规则过滤、一处选定处处同步并持久化）
 *
 * 生成守卫复刻 EpisodeCard.handleGenerate 语义：
 * 1. 衍生片段：前一可见片段必须有 generatedVideoUrl，生成前自动截其末帧注入分镜1首帧参照
 * 2. 合规前置检查：存在未完成合规入库的图片 → 按钮置灰（手机端不移植 PC 合规对话框，
 *    需回电脑端完成审核）
 * 3. 通过后 generateEpisodeVideo，状态由 store 轮询驱动本卡片重渲染
 */
import React, { useMemo } from 'react';
import { Button, message, Select, Radio } from 'antd';
import { Play, Loader2, AlertCircle, Ban } from 'lucide-react';
import type { Episode } from '@/shared/types/index';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { findActiveVideoTask } from '@/shared/stores/taskQueueStore';
import { isEpisodeVideoChainActive } from '@/modules/create/drama/workflow/stores/workflowStore.episode.video';
import { checkEpisodeVideoCompliance } from '@/modules/create/drama/workflow/utils/videoComplianceCheck';
import { getVideoResolutionOptions } from '@/shared/utils/videoResolution';
import { ModelPriceTag } from '@/shared/utils/modelPrice';
import { supportsFirstLastFrameVideo } from '@/shared/utils/videoModelCapability';

interface MobileEpisodeCardProps {
  episode: Episode;
  /** 同分集全部片段（衍生守卫需找前一可见片段） */
  episodes: Episode[];
  index: number;
}

const STATUS_LABEL: Record<string, { text: string; cls: string }> = {
  pending: { text: '排队中', cls: 'bg-slate-500/15 text-slate-500' },
  processing: { text: '生成中', cls: 'bg-amber-500/15 text-amber-600' },
  completed: { text: '已完成', cls: 'bg-emerald-500/15 text-emerald-600' },
  failed: { text: '失败', cls: 'bg-red-500/15 text-red-600' },
  timeout: { text: '超时', cls: 'bg-red-500/15 text-red-600' },
};

export const MobileEpisodeCard: React.FC<MobileEpisodeCardProps> = ({ episode, episodes, index }) => {
  const characters = useWorkflowStore((s) => s.characters);
  const scenes = useWorkflowStore((s) => s.scenes);
  const videoModels = useWorkflowStore((s) => s.videoModels);
  const currentEpisodeNumber = useWorkflowStore((s) => s.currentEpisodeNumber);
  const generateEpisodeVideo = useWorkflowStore((s) => s.generateEpisodeVideo);
  const prepareDerivativeFirstFrame = useWorkflowStore((s) => s.prepareDerivativeFirstFrame);
  // 分辨率/模型一处选定处处同步（并持久化）：同步 action 作用于本集所有未删除片段
  const syncVideoSettingsToAllEpisodes = useWorkflowStore((s) => s.syncVideoSettingsToAllEpisodes);
  // 模型变更走统一入口(与 PC 单卡/批量档同源),不再本地复刻 patch 逻辑
  const applyVideoModelToAllEpisodes = useWorkflowStore((s) => s.applyVideoModelToAllEpisodes);
  const episodeMaxDuration = useWorkflowStore((s) => s.episodeMaxDuration) || 15;

  const totalDuration = useMemo(
    () => (episode.shots || []).reduce((sum, s) => sum + (s.duration || 0), 0),
    [episode.shots],
  );

  // 有效出片时长(2026-11-12):与提交侧同口径 = 分镜时长之和,按模型范围与项目上限夹一次。
  // 与 PC EpisodeCardVideoPanel 的 effectiveDuration 一致(定价口径统一)。
  const effectiveDuration = useMemo(() => {
    const modelCfg = videoModels.find((m) => m.id === episode.model)?.duration;
    const min = modelCfg?.min ?? 1;
    const max = modelCfg?.max ?? 15;
    return Math.min(Math.max(totalDuration || min, min), max, episodeMaxDuration);
  }, [totalDuration, videoModels, episode.model, episodeMaxDuration]);

  // 视频模型过滤与 PC EpisodeCard 同规则：禁用/超时长上限/按生成模式 supports 字段过滤
  const currentGenerationMode = episode.videoGenerationMode ?? 'reference_image';
  const filteredVideoModels = useMemo(
    () =>
      videoModels.filter((m) => {
        if (m.disabled) return false;
        if (episodeMaxDuration > 15 && ((m as any).duration?.max ?? 15) < episodeMaxDuration) return false;
        if (currentGenerationMode === 'reference_image') {
          return m.supports?.reference_image === true;
        }
        return supportsFirstLastFrameVideo(m.supports);
      }),
    [videoModels, episodeMaxDuration, currentGenerationMode],
  );

  // 若当前模型不在过滤后的列表中，回退到第一个可用模型（与 PC effectiveModelId 语义一致）
  const effectiveModelId = filteredVideoModels.some((m) => m.id === episode.model)
    ? episode.model!
    : (filteredVideoModels.find((m) => !m.disabled)?.id || videoModels.find((m) => !m.disabled)?.id || '');

  // 分辨率选项：按当前视频模型 model.json supports.resolutions 生成
  const resolutionOptions = useMemo(
    () => getVideoResolutionOptions(videoModels.find((m) => m.id === effectiveModelId)),
    [videoModels, effectiveModelId],
  );

  // 模型变化：同步到本集所有片段，并按新模型时长范围逐片段校正（复刻 PC handleVideoModelChange）
  // 模型变化：统一入口——全局 videoModel + 全部片段 model/时长校正/生成方式回退
  const handleVideoModelChange = (model: string) => {
    applyVideoModelToAllEpisodes(model);
  };


  // 前一可见片段（衍生守卫）
  const prevEpisode = useMemo(() => {
    const visible = (episodes || []).filter((e) => !e.deleted);
    const idx = visible.findIndex((e) => e.id === episode.id);
    return idx > 0 ? visible[idx - 1] : undefined;
  }, [episodes, episode.id]);

  // 合规预检（非合规模型直接放行；不缓存结果——合规状态可能刚在电脑端完成变更）
  const compliance = checkEpisodeVideoCompliance({
    episode,
    characters,
    scenes,
    videoModels,
    currentEpisodeNumber: currentEpisodeNumber ?? 1,
    // 形象照覆盖：选图口径与装配侧同源（审的图 = 提交的图）
    portraitOverrides: episode.portraitOverrides,
    unfilteredCharacters: characters,
  });
  const blockedByCompliance = compliance.needsCompliance && compliance.hasUncompliant;

  const derivativeBlocked = !!episode.isDerivative && !prevEpisode?.generatedVideoUrl;

  const isGenerating = !!episode.isGenerating || episode.videoTaskStatus === 'processing' || episode.videoTaskStatus === 'pending';
  const statusKey = isGenerating
    ? (episode.videoTaskStatus ?? 'processing')
    : episode.generatedVideoUrl
      ? 'completed'
      : (episode.videoTaskStatus === 'failed' || episode.videoTaskStatus === 'timeout')
        ? episode.videoTaskStatus
        : '';
  const status = statusKey ? STATUS_LABEL[statusKey] : null;

  const canGenerate = !isGenerating && !blockedByCompliance && !derivativeBlocked;

  const blockReason = blockedByCompliance
    ? '需先在电脑端完成合规审核'
    : derivativeBlocked
      ? '衍生片段：请先在电脑端生成上一片段视频'
      : '';

  const handleGenerate = async () => {
    if (!canGenerate) {
      if (blockReason) message.info(blockReason);
      return;
    }
    // 重复「重新生成」自检（2026-11-18，与 PC EpisodeCard 同口径）：
    // 该片段已有在途任务时再次提交会被后端防重 429 拦截，前端只能把在途旧任务
    // 接管成本次条目 → 界面显示「直接生成成功」（用的其实是上一轮的视频）。
    const activeVideoTask = findActiveVideoTask(episode.id);
    if (activeVideoTask && isEpisodeVideoChainActive(episode.id)) {
      const state = activeVideoTask.status === 'pending' ? '已排队，等待生成' : '已有生成任务在进行中';
      message.warning(`「${episode.title || '该片段'}」${state}，请等待完成后再重新生成`);
      return;
    }
    try {
      // 衍生片段：截上一视频末帧注入分镜1首帧参照（幂等；失败时中止）
      if (episode.isDerivative) {
        const prepared = await prepareDerivativeFirstFrame(episode.id);
        if (!prepared) return;
      }
      await generateEpisodeVideo(episode.id);
    } catch {
      // 错误已在 generateEpisodeVideo 中处理并提示
    }
  };

  return (
    <div className="rounded-xl border border-border bg-bg-secondary p-4 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm font-semibold text-text-primary truncate">
            {episode.title || `片段${index + 1}`}
          </span>
          {episode.isDerivative && (
            <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-purple-500/15 text-purple-500">衍生</span>
          )}
        </div>
        {status && (
          <span className={`shrink-0 flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full ${status.cls}`}>
            {isGenerating && <Loader2 size={11} className="animate-spin" />}
            {statusKey === 'failed' || statusKey === 'timeout' ? <AlertCircle size={11} /> : null}
            {status.text}
          </span>
        )}
      </div>

      <p className="text-xs text-text-muted">
        {(episode.shots || []).length} 个分镜{totalDuration > 0 ? ` · 约${totalDuration}s` : ''}
      </p>

      {/* 视频模型 + 分辨率选择（与 PC 端同规则：一处选定处处同步并持久化） */}
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Select
            className="flex-1 min-w-0"
            value={effectiveModelId}
            onChange={handleVideoModelChange}
            options={filteredVideoModels.map((m) => ({ value: m.id, label: m.name }))}
            size="middle"
            disabled={isGenerating}
            popupMatchSelectWidth={false}
          />
          <ModelPriceTag
            model={videoModels.find((m) => m.id === effectiveModelId)}
            duration={effectiveDuration}
            resolution={episode.videoResolution}
          />
        </div>
        <div className="flex items-center gap-2 overflow-x-auto">
          <span className="text-xs text-text-secondary whitespace-nowrap">分辨率:</span>
          <Radio.Group
            value={
              resolutionOptions.some((o) => o.value === (episode.videoResolution || '480p'))
                ? episode.videoResolution || '480p'
                : resolutionOptions[0].value
            }
            onChange={(e) => syncVideoSettingsToAllEpisodes(() => ({ videoResolution: e.target.value }))}
            size="small"
            disabled={isGenerating}
          >
            {resolutionOptions.map((o) => (
              <Radio.Button key={o.value} value={o.value}>{o.label}</Radio.Button>
            ))}
          </Radio.Group>
        </div>
      </div>

      {episode.generatedVideoUrl ? (
        <video
          src={episode.generatedVideoUrl}
          controls
          playsInline
          className="w-full h-auto rounded-lg bg-black"
        />
      ) : (
        <Button
          type="primary"
          block
          disabled={!canGenerate}
          icon={isGenerating ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
          onClick={handleGenerate}
        >
          {isGenerating ? '生成中，请稍候…' : '生成视频'}
        </Button>
      )}

      {blockReason && !isGenerating && (
        <p className="flex items-center gap-1.5 text-[11px] text-text-muted">
          <Ban size={11} />
          {blockReason}
        </p>
      )}
      {episode.videoTaskError && !isGenerating && (
        <p className="text-[11px] text-red-500">{episode.videoTaskError}</p>
      )}
    </div>
  );
};

export default MobileEpisodeCard;
