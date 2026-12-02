import React, { useEffect, useMemo, useState } from 'react';
import { Button, Spin, Tabs, Checkbox, Popconfirm, Tooltip } from 'antd';
import { Edit3, Plus, Trash2, Film, Image as ImageIcon, ZoomIn, Wand2 } from 'lucide-react';
import type { Episode, Shot, Character, Scene } from '../../types';
import { generateShotPrompt, renderVisualPrompt, filterCharacterPortraitsByEpisode } from '@/modules/create/drama/workflow/utils/workflowUtils';
import { stripSubjectDetails } from '@/modules/create/drama/workflow/utils/subjectManifest';
import { SubjectManifestPanel } from '@/modules/create/drama/workflow/components/SubjectManifestPanel';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { PROMPT_INVALIDATE_FIELDS } from '@/modules/create/drama/workflow/stores/workflowStore.episode';
import { buildUniversalReferenceRequest } from '@/modules/create/drama/workflow/stores/workflowStore.episode.utils';
import { getVideoPromptFormatter } from '@/modules/create/drama/workflow/providers/video-prompt-factory';
import { IrDetailDialog } from '@/modules/create/drama/workflow/components/IrDetailDialog';
import {
  PromptAiRewriteButton,
  buildEpisodeRewriteContext,
} from '@/modules/create/drama/workflow/components/PromptAiRewrite';
import { fetchEpisodeIrDetailApi, type EpisodeIrDetail } from '@/modules/create/drama/workflow/api/episodeApi';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { HoverImagePreview } from './HoverImagePreview';
import type { HoverPreviewState } from './HoverImagePreview';

interface EpisodeShotListSectionProps {
  episode: Episode;
  shots: Shot[];
  totalDuration: number;
  remainingDuration: number;
  aspectRatioClass: string;
  characters: Character[];
  scenes: Scene[];

  openShotModal: (shot?: Shot) => void;
  openImagePreview: (url: string, title: string) => void;
  handlePromptClick: (e: React.MouseEvent) => void;
  handleGenerateShotReference: (index: number) => void;
  handleDeleteShot: (shotId: string) => void;
  updateEpisode: (id: string, data: Partial<Episode>) => void;
  sanitizeHtml: (html: string) => string;
}

/**
 * 全能参考生成 Tab 内容：分镜列表
 *
 * 所有分镜的提示词统一放在「分镜」Tab，所有分镜的参考图统一放在「参考图」Tab。
 */
export const EpisodeShotListSection: React.FC<EpisodeShotListSectionProps> = ({
  episode,
  shots,
  totalDuration,
  remainingDuration,
  aspectRatioClass,
  characters,
  scenes,
  openShotModal,
  openImagePreview,
  handlePromptClick,
  handleGenerateShotReference,
  handleDeleteShot,
  updateEpisode,
  sanitizeHtml,
}) => {
  const currentEpisodeNumber = useWorkflowStore((state) => state.currentEpisodeNumber);
  const [activeTabKey, setActiveTabKey] = useState('shot');
  // 分镜参考图 hover 悬浮预览态
  const [hoverPreview, setHoverPreview] = useState<HoverPreviewState | null>(null);
  // IR 优化详情弹窗(2026-10-30 入口移至「增加分镜」左侧按钮):参考图列表打开时按提交口径现算
  const [irDetailOpen, setIrDetailOpen] = useState(false);
  const [irReferenceImages, setIrReferenceImages] = useState<string[]>([]);
  // 按钮旁状态:undefined=查询中(不展示),null=无记录/未优化;输入变化或后台任务完成后自动刷新
  const [irButtonDetail, setIrButtonDetail] = useState<EpisodeIrDetail | null | undefined>(undefined);
  const videoModels = useWorkflowStore((state) => state.videoModels);
  // 道具清单：渲染分镜提示词里的【道具:名】标记用（2026-11-13）
  const workflowProps = useWorkflowStore((state) => state.props);
  const isH3IrModel = useMemo(
    () =>
      // IR 能力按**模型能力位**判定(supports.context_ir),与后端 isH3IrModel 同口径。
      // 旧实现硬编码 model id 含 'minimax-h3':后端其实按能力位判定(新增 H3 族模型如
      // Pika H3 Flex 照样跑 IR),但前端整块 UI(IR 优化详情入口/参考图计数)对这类模型
      // 静默消失 —— 用户看到的就是「选了 Pika,没有 IR 优化」。
      videoModels.find((m) => m.id === episode.model)?.supports?.context_ir === true,
    [videoModels, episode.model],
  );
  // 输入失效字段与 updateEpisode 共用同一份清单,避免提示词/首末帧变更后按钮仍显示旧成功态
  const irInputsVersion = JSON.stringify(
    Object.fromEntries(PROMPT_INVALIDATE_FIELDS.map((field) => [field, episode[field as keyof Episode]])),
  );
  // 自动预热或关闭弹窗后的后台重优化完成时,也要刷新按钮状态
  const completedIrTaskAt = useTaskQueueStore((state) =>
    state.tasks.reduce(
      (latest, task) =>
        task.type === 'minimaxh3-ir' &&
        task.metadata?.episodeId === episode.id &&
        task.status === 'completed'
          ? Math.max(latest, task.updatedAt)
          : latest,
      0,
    ),
  );

  useEffect(() => {
    if (!isH3IrModel) return;
    let active = true;
    setIrButtonDetail(undefined);
    fetchEpisodeIrDetailApi(episode.id)
      .then((res) => {
        if (!active) return;
        const detail = res.data ?? null;
        setIrButtonDetail(detail);
        console.log(
          `[EpisodeShotListSection] IR 按钮状态 episode=${episode.id.slice(0, 8)} processed=${detail?.irProcessed === true} backend=${detail?.backend || '(无记录)'}`,
        );
      })
      .catch((e) => {
        // 查询失败不冒充「未优化」,保持不展示;详情弹窗仍可手动重试加载
        if (active) {
          console.warn(`[EpisodeShotListSection] IR 按钮状态加载失败 episode=${episode.id.slice(0, 8)}:`, e);
        }
      });
    return () => {
      active = false;
    };
  }, [episode.id, isH3IrModel, irInputsVersion, completedIrTaskAt]);

  /**
   * 当前片段的参考图数量(H3 硬上限 9,超出会挤掉参考图 → 角色/场景绑定错位)。
   * 与 handleOpenIrDetail 同口径(复用 buildUniversalReferenceRequest,不复刻计数逻辑)。
   * 装配失败(角色/场景数据未加载)时返回 null —— 不因提示信息本身阻断或误报。
   * null = 计数未知(不显示任何标识,避免把「算不出来」误报成「0 张」或「正常」);
   * 0 = 确实没有参考图(纯文生视频),此时显示绿色 ✔️ 是有效信息。
   */
  const refImageCount = useMemo<number | null>(() => {
    try {
      const state = useWorkflowStore.getState();
      const cnum = state.currentEpisodeNumber ?? 1;
      const episodeCharacters = filterCharacterPortraitsByEpisode(characters, cnum);
      const refData = buildUniversalReferenceRequest(
        episode,
        episodeCharacters,
        scenes,
        state.videoModels || [],
        getVideoPromptFormatter,
        undefined,
        characters,
        state.episodeMaxDuration || 15,
        state.props,
        '',
        cnum,
        [state.subStyleHint || undefined, state.artStylePromptHint || undefined],
        // 预览用途：抑制装配诊断日志，避免每次渲染刷屏
        true,
        undefined,
        // 「首帧进 IR」打开时首帧图占参考图1位 → 计数需与实际提交同口径
        episode.irIncludeFirstFrame === true ? { includeFirstFrameInIr: true } : undefined,
      );
      return (refData.referenceImages || []).length;
    } catch {
      return null;
    }
  }, [episode, characters, scenes]);

  /** 参考图上限(模型能力位 supports.reference_image_max_count,H3 = 9) */
  const refImageLimit = useMemo(() => {
    const state = useWorkflowStore.getState();
    const m = (state.videoModels || []).find((x: any) => x.id === episode.model);
    const max = Number(m?.supports?.reference_image_max_count);
    return Number.isFinite(max) && max > 0 ? max : 9;
  }, [episode.model]);

  /** 参考图超限警告(H3 节点 ref_images 硬上限 9) */
  const refImageOverflow = refImageCount !== null && refImageCount > refImageLimit;

  /** 打开 IR 详情弹窗;现算 [图片N] 对照用的参考图列表(与提交侧 buildUniversalReferenceRequest 同口径) */
  const handleOpenIrDetail = () => {
    setIrReferenceImages([]);
    setIrDetailOpen(true);
    try {
      const state = useWorkflowStore.getState();
      const cnum = state.currentEpisodeNumber ?? 1;
      const episodeCharacters = filterCharacterPortraitsByEpisode(characters, cnum);
      const refData = buildUniversalReferenceRequest(
        episode,
        episodeCharacters,
        scenes,
        state.videoModels || [],
        getVideoPromptFormatter,
        undefined,
        characters,
        state.episodeMaxDuration || 15,
        state.props,
        '',
        cnum,
        [state.subStyleHint || undefined, state.artStylePromptHint || undefined],
        false,
        undefined,
        // 「首帧进 IR」打开时参考图数组首位是首帧图 → 图片编号整体前移一位,
        // 必须与 IR 实际输入同口径,否则弹窗里 图片N ↔ 参考图 对照错位
        episode.irIncludeFirstFrame === true ? { includeFirstFrameInIr: true } : undefined,
      );
      // referenceImages 顺序即提交提示词 [图片N] 编号顺序(下标 N-1 = 图片N)
      setIrReferenceImages(refData.referenceImages || []);
    } catch (e) {
      console.warn('[EpisodeShotListSection] IR 详情参考图现算失败(仅影响图片对照,不阻塞弹窗):', e);
    }
  };

  /** 弹窗「重新 IR 优化」:返回任务条目ID,由弹窗订阅真实终态;旧缓存重置后按钮立即改为未优化
   *  「首帧进 IR」开关随本次调用传入(片段级 episode.irIncludeFirstFrame,与弹窗 checkbox 同一事实源) */
  const handleIrReoptimize = () => {
    setIrButtonDetail((current) => (current ? { ...current, irProcessed: false } : null));
    return useWorkflowStore.getState().retryIrTask(episode.id, {
      includeFirstFrameInIr: episode.irIncludeFirstFrame === true,
    });
  };

  /** 「首帧进 IR」勾选变化:写回片段级开关(片段对象整体持久化,无需后端 DTO 改动) */
  const handleIrFirstFrameChange = (checked: boolean) => {
    updateEpisode(episode.id, { irIncludeFirstFrame: checked });
    // 开关改变 IR 的参考图输入 → 已有产物与新输入失配 → 按钮立即回退「未优化」
    // (与改提示词同口径:updateEpisode 会异步重置后端 IR 行,这里先本地回退避免用户误以为已优化)
    setIrButtonDetail((current) => (current ? { ...current, irProcessed: false } : null));
    console.log(
      `[EpisodeShotListSection] 「首帧进IR」开关=${checked} episode=${episode.id.slice(0, 8)} title=${episode.title}`,
    );
  };

  /**
   * 「首帧进 IR」开关的可用性(禁用时给出真实原因,不静默吞掉):
   * - 非 IR 模型:没有 IR 环节,开关无意义
   * - 非「衍生片段·首帧参考」方式:参考图模式下本就没有可并入的首帧图
   *   (首尾帧模式的首帧本就进 IR,无需开关)
   * - 衍生片段但还没有首帧图:需先生成上一片段视频(尾帧截图)才会有
   */
  const firstFrameDisabledReason = useMemo(() => {
    if (!isH3IrModel) return '当前视频模型不支持 IR 优化';
    const isDerivativeFirstFrame =
      episode.isDerivative === true && (episode.derivativeRefMode ?? 'first_frame') === 'first_frame';
    if (!isDerivativeFirstFrame) {
      return '仅「衍生片段·首帧参考」方式的首帧图可并入 IR（首尾帧模式的首帧本就进 IR）';
    }
    if (!episode.firstFrameImageUrl) {
      return '该片段暂无首帧图：需先生成上一片段视频（截取尾帧）才会有';
    }
    return undefined;
  }, [isH3IrModel, episode.isDerivative, episode.derivativeRefMode, episode.firstFrameImageUrl]);

  // 计算分镜起始时间
  const getShotStartTime = (index: number) =>
    shots.slice(0, index).reduce((sum, s) => sum + s.duration, 0);

  // 时间轴段位（与后端 SHOT_LANGUAGE 镜头合同一致）,随片段时长上限(15s/30s)等比缩放:
  // 15s: 0-3s 建立 / 3-6s 引入 / 6-9s 发展 / 9-12s 高潮 / 12-15s 落点留钩
  // 30s: 0-6s 建立 / 6-12s 引入 / 12-18s 发展 / 18-24s 高潮 / 24-30s 落点留钩
  const maxDuration = useWorkflowStore((s) => s.episodeMaxDuration) || 15;
  const segment = maxDuration / 5;
  const TIMELINE_DUTIES: Array<{ maxStart: number; label: string; className: string }> = [
    { maxStart: segment, label: '建立', className: 'text-sky-400 border-sky-400/40 bg-sky-400/10' },
    { maxStart: segment * 2, label: '引入', className: 'text-cyan-400 border-cyan-400/40 bg-cyan-400/10' },
    { maxStart: segment * 3, label: '发展', className: 'text-amber-400 border-amber-400/40 bg-amber-400/10' },
    { maxStart: segment * 4, label: '高潮', className: 'text-red-400 border-red-400/40 bg-red-400/10' },
    { maxStart: Infinity, label: '落点/留钩', className: 'text-purple-400 border-purple-400/40 bg-purple-400/10' },
  ];
  const getTimelineDuty = (startTime: number) =>
    TIMELINE_DUTIES.find((d) => startTime < d.maxStart) ?? TIMELINE_DUTIES[TIMELINE_DUTIES.length - 1];

  // 空状态：添加分镜入口
  const renderEmptyState = () => (
    <div
      onClick={() => openShotModal()}
      className="bg-bg-tertiary rounded-lg p-4 text-center cursor-pointer hover:bg-bg-tertiary/80 transition-colors"
    >
      <p className="text-sm text-text-muted">点击添加分镜（总时长{maxDuration}秒）</p>
    </div>
  );

  // 单个分镜的操作按钮
  const renderShotActions = (shot: Shot, index: number) => (
    <div className="flex items-center gap-1 ml-2 opacity-0 group-hover:opacity-100 transition-opacity">
      <PromptAiRewriteButton
        label={`分镜${index + 1} 提示词`}
        kind="shot"
        value={shot.prompt || ''}
        buildContext={() => buildEpisodeRewriteContext('shot', episode, shot, index)}
        onApply={(next) => {
          updateEpisode(episode.id, {
            shots: shots.map((s) => (s.id === shot.id ? { ...s, prompt: next } : s)),
          });
        }}
      />
      <Button
        size="small"
        type="text"
        onClick={() => openShotModal(shot)}
        icon={<Edit3 size={12} />}
        className="text-text-muted hover:text-accent-primary"
      />
      <Popconfirm
        title="确定删除此分镜？"
        onConfirm={() => handleDeleteShot(shot.id)}
        okText="确定"
        cancelText="取消"
      >
        <Button
          size="small"
          type="text"
          icon={<Trash2 size={12} />}
          className="text-text-muted hover:text-red-500"
        />
      </Popconfirm>
    </div>
  );

  return (
    <div className="space-y-4">
      {/* 分镜设定头部 */}
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-2">
          <Film size={14} className="text-text-muted" />
          <span className="text-xs text-text-muted">分镜设定</span>
          {shots.length > 0 && (
            <span className={`text-xs ${totalDuration > maxDuration ? 'text-red-500 font-medium' : 'text-accent-primary'}`}>
              ({shots.length}个镜头 · {totalDuration}s / {maxDuration}s{totalDuration > maxDuration ? ' · 超限！请压缩分镜时长' : ''})
            </span>
          )}
        </div>
      </div>

      {/* 主体清单(角色/场景/道具 + 参考图 + 前置提示词编辑入口) */}
      <SubjectManifestPanel episode={episode} characters={characters} scenes={scenes} />

      {/* 分镜 / 参考图 外层 Tabs */}
      <Tabs
        size="small"
        type="card"
        activeKey={activeTabKey}
        onChange={setActiveTabKey}
        defaultActiveKey="shot"
        className="episode-shot-tabs"
        tabBarExtraContent={
          activeTabKey === 'shot' ? (
            <div className="flex items-center gap-1">
              {/* IR 优化详情入口:仅 MiniMax H3 模型片段有 IR 缓存(后端 isH3IrModel 同口径) */}
              {isH3IrModel && (
                <>
                  {/* 参考图数量:显示实际张数(未超限=绿色 ✔️;超限=橙色 ⚠️ 警告)。
                      计数未知(装配失败,如数据未加载)→ 不显示,避免误报。
                      H3 节点 ref_images 硬上限 9,超出会挤掉参考图 → 角色/场景与 <Picture N>
                      绑定错位(2026-11-06 实证 base=9 时尾帧被整张挤掉)。 */}
                  {refImageCount !== null && (
                    <Tooltip
                      title={
                        refImageOverflow
                          ? `当前片段有 ${refImageCount} 张参考图，超出模型上限 ${refImageLimit} 张；提交时超出部分会被丢弃，可能导致角色/场景与参考图绑定错位。请减少参考图或拆分镜头。`
                          : `当前片段有 ${refImageCount} 张参考图（模型上限 ${refImageLimit} 张）`
                      }
                    >
                      <span
                        className={`text-[10px] whitespace-nowrap ${refImageOverflow ? 'text-amber-500' : 'text-green-500'}`}
                      >
                        {refImageOverflow
                          ? `⚠️ 参考图 ${refImageCount} 张超上限 ${refImageLimit}`
                          : `✔️ 参考图 ${refImageCount} 张`}
                      </span>
                    </Tooltip>
                  )}
                  <Button
                    size="small"
                    type="text"
                    onClick={handleOpenIrDetail}
                    icon={<Wand2 size={12} />}
                    className="border-0"
                  >
                    IR 优化详情
                  </Button>
                  {irButtonDetail !== undefined && (
                    <span
                      className={`text-[10px] whitespace-nowrap ${irButtonDetail?.irProcessed ? 'text-green-500' : 'text-amber-500'}`}
                    >
                      {irButtonDetail?.irProcessed
                        ? `✅ ${irButtonDetail.backend || 'official'}`
                        : '⚠️ 未优化'}
                    </span>
                  )}
                </>
              )}
              <Button
                size="small"
                type="text"
                onClick={() => openShotModal()}
                icon={<Plus size={12} />}
                disabled={remainingDuration <= 0}
                className="border-0"
              >
                增加分镜
              </Button>
            </div>
          ) : null
        }
        items={[
          {
            key: 'shot',
            label: '分镜',
            children: (
              <div className="space-y-2">
                {shots.length > 0 ? (
                  <div className="space-y-2 max-h-[576px] overflow-y-auto fixed-scrollbar">
                    {shots.map((shot, index) => {
                      const shotStartTime = getShotStartTime(index);
                      const duty = getTimelineDuty(shotStartTime);
                      return (
                        <div
                          key={shot.id}
                          className="bg-bg-tertiary rounded-lg p-3 flex items-start justify-between group"
                        >
                          <div className="flex-1 min-w-0">
                            {/* 分镜编号和时间 */}
                            <div className="flex items-center gap-2 mb-1">
                              <span className="text-xs font-medium text-accent-primary">分镜 {index + 1}</span>
                              <span className="text-xs text-text-muted">
                                {shotStartTime}s - {shotStartTime + shot.duration}s ({shot.duration}s)
                              </span>
                              {/* 时间轴段位徽标（建立/引入/发展/高潮/落点留钩） */}
                              <span className={`text-[10px] px-1.5 py-0.5 rounded border ${duty.className}`}>
                                {duty.label}
                              </span>
                              {index === shots.length - 1 && shots.length > 1 && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded border text-text-muted border-text-muted/40">
                                  收尾镜
                                </span>
                              )}
                            </div>
                            {/* 分镜提示词 */}
                            <div
                              className="text-sm text-text-secondary html-content whitespace-pre-wrap break-words rounded-lg bg-bg-secondary p-2 cursor-pointer hover:bg-bg-secondary/80 transition-colors min-h-[60px] max-h-40 overflow-y-auto"
                              onClick={handlePromptClick}
                              dangerouslySetInnerHTML={{
                                __html: sanitizeHtml(renderVisualPrompt(stripSubjectDetails(generateShotPrompt(shot)), characters, scenes, currentEpisodeNumber, workflowProps))
                              }}
                            />
                          </div>
                          {renderShotActions(shot, index)}
                        </div>
                      );
                    })}
                  </div>
                ) : renderEmptyState()}
              </div>
            ),
          },
          {
            key: 'reference',
            label: '参考图',
            disabled: true,
            children: shots.length > 0 ? (
              <div className="space-y-2 max-h-[576px] overflow-y-auto fixed-scrollbar">
                {shots.map((shot, index) => (
                  <div
                    key={shot.id}
                    className="bg-bg-tertiary rounded-lg p-3 flex items-start justify-between group"
                  >
                    <div className="flex-1 min-w-0">
                      {/* 分镜编号 */}
                      <div className="flex items-center gap-2 mb-1">
                        <span className="text-xs font-medium text-accent-primary">分镜 {index + 1}</span>
                      </div>
                      {/* 参考图内容 */}
                      <div className="flex items-start gap-3">
                        {/* 左侧：参考图占位 */}
                        <div className="w-24 flex-shrink-0">
                          <div
                            className={`w-full ${aspectRatioClass} rounded-lg bg-bg-secondary overflow-hidden flex-shrink-0 cursor-pointer relative group/img`}
                            onClick={() => shot.referenceImageUrl && openImagePreview(shot.referenceImageUrl, `分镜 ${index + 1} 参考图`)}
                            onMouseEnter={(e) => {
                              if (!shot.referenceImageUrl) return;
                              setHoverPreview({
                                src: shot.referenceImageUrl,
                                name: `分镜 ${index + 1} 首帧参考图`,
                                type: 'scene',
                                x: e.clientX,
                                y: e.clientY,
                              });
                            }}
                            onMouseMove={(e) => {
                              if (!shot.referenceImageUrl) return;
                              setHoverPreview((prev) => (prev ? { ...prev, x: e.clientX, y: e.clientY } : prev));
                            }}
                            onMouseLeave={() => setHoverPreview(null)}
                          >
                            {shot.isGeneratingReferenceImage ? (
                              <div className="w-full h-full flex items-center justify-center">
                                <Spin size="small" />
                              </div>
                            ) : shot.referenceImageUrl ? (
                              <>
                                <img
                                  src={shot.referenceImageUrl}
                                  alt={`分镜 ${index + 1} 参考图`}
                                  className="w-full h-full object-cover"
                                />
                                <div className="absolute inset-0 bg-black/30 opacity-0 group-hover/img:opacity-100 transition-opacity flex items-center justify-center">
                                  <ZoomIn size={20} className="text-white" />
                                </div>
                              </>
                            ) : (
                              <div className="w-full h-full flex items-center justify-center text-text-muted">
                                <ImageIcon size={20} />
                              </div>
                            )}
                          </div>
                          {shot.referenceImageUrl && (
                            <Checkbox
                              checked={shot.useReferenceAsFirstFrame}
                              onChange={(e) => {
                                const updatedShots = shots.map((s, idx) =>
                                  idx === index ? { ...s, useReferenceAsFirstFrame: e.target.checked } : s
                                );
                                updateEpisode(episode.id, { shots: updatedShots });
                              }}
                              className="mt-1"
                            >
                              <span className="text-[10px] text-text-muted whitespace-nowrap">作为分镜首帧图</span>
                            </Checkbox>
                          )}
                        </div>
                        {/* 右侧：参考图提示词 + 生成按钮 */}
                        <div className="flex-1 min-w-0 flex flex-col gap-1">
                          {/* 参考图提示词预览（仅当已填写时显示） */}
                          {shot.referencePrompt && (
                            <div
                              className="text-sm text-text-secondary html-content whitespace-pre-wrap break-words rounded-lg bg-bg-secondary p-2 max-h-32 overflow-y-auto"
                              onClick={handlePromptClick}
                              dangerouslySetInnerHTML={{
                                __html: sanitizeHtml(renderVisualPrompt(shot.referencePrompt, characters, scenes, currentEpisodeNumber, workflowProps))
                              }}
                            />
                          )}
                          {/* 生成参考图按钮 */}
                          <Button
                            size="small"
                            type="primary"
                            onClick={() => handleGenerateShotReference(index)}
                            loading={shot.isGeneratingReferenceImage}
                            icon={<ImageIcon size={10} />}
                            disabled={!shot.prompt?.trim() && !shot.referencePrompt?.trim() && !shot.rawReferencePrompt?.trim()}
                            className="bg-accent-primary border-0 text-xs w-full mt-1"
                          >
                            {shot.referenceImageUrl ? '重新生成' : '生成参考图'}
                          </Button>
                        </div>
                      </div>
                    </div>
                    {renderShotActions(shot, index)}
                  </div>
                ))}
              </div>
            ) : renderEmptyState(),
          },
        ]}
      />
      {/* 分镜参考图 hover 悬浮大图预览 */}
      {hoverPreview && <HoverImagePreview preview={hoverPreview} placement="top" size="lg" />}
      {/* IR 优化详情弹窗(入口:「增加分镜」左侧「IR 优化详情」按钮) */}
      <IrDetailDialog
        open={irDetailOpen}
        episodeId={episode.id}
        onClose={() => setIrDetailOpen(false)}
        onReoptimize={handleIrReoptimize}
        characters={characters}
        scenes={scenes}
        currentEpisodeNumber={currentEpisodeNumber}
        referenceImages={irReferenceImages}
        includeFirstFrame={episode.irIncludeFirstFrame === true}
        onIncludeFirstFrameChange={handleIrFirstFrameChange}
        firstFrameDisabledReason={firstFrameDisabledReason}
      />
    </div>
  );
};
