import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Button, Empty, Input, Popover, Progress, Tabs, Radio, Select, Tooltip, Checkbox } from 'antd';
import { Clapperboard, Download, Play, Copy, Film, Square, Plus, ArrowRight, Volume2, Zap, Palette } from 'lucide-react';
import { buildUrl, getMemberTokenFromCookie } from '@/shared/config/api';
import { motion } from 'framer-motion';
import { useWorkflowStore, shouldPreview, triggerPreview } from '../../stores/workflowStore';
import { prewarmH3IrItems } from '../../stores/workflowStore.episode.video';
import { getVisibleEpisodes } from '../../stores/workflowStore.episode';
import { useProjectStore } from '@/shared/stores/projectStore';
import { useLoadingStore } from '@/shared/stores/useLoadingStore';
import { EpisodeCard } from '@/shared/components/ui/EpisodeCard';
import { ModelPriceTag } from '@/shared/utils/modelPrice';
import { getVideoResolutionOptions } from '@/shared/utils/videoResolution';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { checkEpisodeVideoCompliance } from '../../utils/videoComplianceCheck';
import { pickCharacterCompliancePortrait } from '../../utils/compliancePortrait';
import { resolvePortraitOverride } from '../../utils/portraitOverride';
import { VideoComplianceDialog } from '@/shared/components/ui/VideoComplianceDialog';
import { getComplianceHelpers } from '../../providers/compliance-factory';
import { EpisodeDialoguePreviewButton } from '../EpisodeDialoguePreviewButton';
import { useVoiceAnnounceStore } from '../../voice/voiceAnnounceStore';
import { announce } from '../../voice/voiceAnnouncer';
import { message } from '../../../../../../shared/utils/message';
import { filterCharacterPortraitsByEpisode, getEpisodeVideoUrl } from '../../utils/workflowUtils';
import { DndContext, closestCenter, PointerSensor, useSensor, useSensors, DragOverlay } from '@dnd-kit/core';
import type { DragStartEvent, DragEndEvent } from '@dnd-kit/core';
import { SortableContext, horizontalListSortingStrategy, useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';

interface EpisodeGenerateProps {
  onTabChange?: (episodeId: string, index: number) => void;
  initialEpisodeId?: string;
  /** 跳转到下一步（视频合成） */
  onNextStep?: () => void;
}

/** 可拖拽排序的片段 tab 包裹器（基于 @dnd-kit useSortable，自动处理让位动画与拖动跟随） */
const SortableTabWrapper: React.FC<{
  id: string;
  showNewBadge?: boolean;
  children: React.ReactNode;
}> = ({ id, showNewBadge, children }) => {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
        opacity: isDragging ? 0.4 : 1,
        position: 'relative',
        cursor: 'grab',
      }}
    >
      {showNewBadge && (
        <span className="absolute -top-1.5 -right-1.5 z-20 text-[9px] font-bold leading-none px-1.5 py-0.5 rounded-full bg-red-500 text-white shadow pointer-events-none">新</span>
      )}
      {children}
    </div>
  );
};

export const EpisodeGenerate: React.FC<EpisodeGenerateProps> = ({ onTabChange, initialEpisodeId, onNextStep }) => {
  const {
    characters,
    scenes,
    episodes: rawEpisodes,
    videoModels: allVideoModels,
    episodeMaxDuration,
    generateEpisodeVideo,
    batchVideoQueue,
    startBatchVideoQueue,
    stopBatchVideoQueue,
    resumeBatchVideoQueueIfNeeded,
    getEpisodeVideoPreviewData,
    addEpisode,
    reorderEpisodes,
    activeCharacterIds,
    activeSceneIds,
    currentEpisodeNumber,
    videoModel: selectedVideoModel,
    setVideoModel,
    applyVideoModelToAllEpisodes,
    artStyleVideoPrompt,
    setArtStyleVideoPrompt,
    refreshArtStyleVideoPrompt,
    artStyle,
  } = useWorkflowStore();

  // 按片段总时长过滤视频模型：30s 仅保留 model.json 中 duration.max >= 30 的长片段模型
  const videoModels = useMemo(() => {
    const maxTotal = episodeMaxDuration === 30 ? 30 : 15;
    if (maxTotal <= 15) return allVideoModels;
    return allVideoModels.filter((m) => (m.duration?.max ?? 15) >= maxTotal);
  }, [allVideoModels, episodeMaxDuration]);

  // 可见片段列表：过滤软删除+去重，与 store 重排(reorderEpisodes)共用同一份定义
  // （workflowStore.episode.ts 头部共享函数）——两端顺序口径唯一，下标永不跨数组传递
  const episodes = useMemo(() => getVisibleEpisodes(rawEpisodes), [rawEpisodes]);

  // 按当前分集活跃ID过滤（兼容旧数据）
  const displayedCharacters = activeCharacterIds?.length
    ? characters.filter(c => activeCharacterIds.includes(c.id))
    : characters;
  const displayedScenes = activeSceneIds?.length
    ? scenes.filter(s => activeSceneIds.includes(s.id))
    : scenes;

  const aspectRatio = useProjectStore((s) => {
    const project = s.projects.find((p) => p.id === s.currentProjectId);
    return project?.aspectRatio || '16:9';
  });
  
  const [activeEpisodeTab, setActiveEpisodeTab] = useState<string>(() => {
    if (initialEpisodeId && episodes.some(ep => ep.id === initialEpisodeId)) {
      return initialEpisodeId;
    }
    return episodes.length > 0 ? episodes[0].id : '';
  });

  // 当前会话新增的片段 id（用于显示 new 角标，仅内存态、不持久化）
  const [newEpisodeIds, setNewEpisodeIds] = useState<Set<string>>(new Set());

  // 片段数变化时强制 antd ink-bar 重测量(替代 Tabs key 重挂载:
  // key 会让整个 Tabs 重建,新增片段后 dnd-kit sortable 节点注册态错乱,拖拽失效)
  const tabsNavRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!tabsNavRef.current) return;
    // 触发 resize 让 rc-tabs 重新计算 ink-bar 位置
    const evt = new Event('resize');
    window.dispatchEvent(evt);
  }, [episodes.length]);

  // 片段 tab 拖拽排序（@dnd-kit）：PointerSensor 移动 5px 才触发拖动，避免误触发点击切换
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const [activeDragId, setActiveDragId] = useState<string | null>(null);

  const handleDragStart = useCallback((event: DragStartEvent) => {
    setActiveDragId(String(event.active.id));
  }, []);
  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      setActiveDragId(null);
      const { active, over } = event;
      // 按 id 交给 store 重排（store 内部与展示同源定位）——绝不传下标，
      // 可见列表与原始数组(含 deleted)的下标错位是历史 bug 的根源
      if (over && active.id !== over.id) {
        reorderEpisodes(String(active.id), String(over.id));
      }
    },
    [reorderEpisodes]
  );
  const handleDragCancel = useCallback(() => setActiveDragId(null), []);

  // 包装 setActiveEpisodeTab，在 tab 变化时同步 shot 到 URL
  const handleTabChange = useCallback((tabId: string) => {
    setActiveEpisodeTab(tabId);
    const index = episodes.findIndex(ep => ep.id === tabId);
    if (index !== -1) {
      onTabChange?.(tabId, index + 1);
    }
  }, [episodes, onTabChange]);

  // 添加空白片段并自动切换到新 tab
  const handleAddEpisode = useCallback(() => {
    const newId = addEpisode();
    setActiveEpisodeTab(newId);
    setNewEpisodeIds((prev) => new Set(prev).add(newId));
    onTabChange?.(newId, episodes.length + 1);
  }, [addEpisode, episodes.length, onTabChange]);

  // 判断是否可以导出剪映草稿（所有片段都有生成的视频）
  const canExportToJianYing = episodes.every(
    ep => ep.generatedVideoUrl || (ep.generatedVideos?.length ?? 0) > 0
  );

  // 导出剪映草稿
  const handleExportToJianYing = async () => {
    if (!canExportToJianYing) {
      message.warning('请等待所有片段视频生成完毕后再导出');
      return;
    }

    // 收集所有视频 URL
    const allVideoUrls: string[] = [];
    for (const ep of episodes) {
      if (ep.generatedVideoUrl) {
        allVideoUrls.push(ep.generatedVideoUrl);
      }
      if (ep.generatedVideos) {
        for (const v of ep.generatedVideos) {
          if (v.url && !allVideoUrls.includes(v.url)) {
            allVideoUrls.push(v.url);
          }
        }
      }
    }

    if (allVideoUrls.length === 0) {
      message.error('没有可导出的视频');
      return;
    }

    try {
      const token = getMemberTokenFromCookie();
      const url = buildUrl('/api/creator/export/jianying');

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ videoUrls: allVideoUrls }),
      });

      if (!response.ok) {
        const error = await response.json().catch(() => ({ message: '导出失败' }));
        throw new Error(error.message || '导出失败');
      }

      const contentDisposition = response.headers.get('Content-Disposition');
      let filename = 'jianying-draft.zip';
      if (contentDisposition) {
        const match = contentDisposition.match(/filename="?(.+)"?/);
        if (match) {
          filename = decodeURIComponent(match[1]);
        }
      }

      const blob = await response.blob();
      const downloadUrl = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(downloadUrl);

      message.success('导出成功');
    } catch (error: any) {
      console.error('[handleExportToJianYing] error:', error);
      message.error(error.message || '导出失败，请重试');
    }
  };

  // 批量生成控制：任务队列在 store + localStorage 持久化（浏览器刷新不丢失），此处订阅运行状态
  const isBatchGenerating = batchVideoQueue?.status === 'running';
  // 批量进度（2026-11-07）：队列是**严格串行**的——上一片段视频出结果才提交下一片段，
  // 而 H3 720p 单片段要 10~25 分钟。此前 UI 只显示「停止生成」，用户看不到
  // 「还剩几个片段 / 现在轮到哪个」，只看到任务面板里孤零零一条 → 误以为
  // 「批量只生成一个就停住了」。这里把队列进度显式化。
  const batchProgress = useMemo(() => {
    if (!batchVideoQueue || !isBatchGenerating) return null;
    const total = batchVideoQueue.items.length;
    const done = Math.min(batchVideoQueue.currentIndex, total);
    const current = batchVideoQueue.items[batchVideoQueue.currentIndex];
    return {
      total,
      done,
      // 当前序号（clamp 到 1..total：最后一条刚 advance、status 还没翻 completed 时
      // currentIndex 可能已等于 items.length，直接 +1 会显示成 N+1/N）
      currentNo: Math.min(Math.max(done + 1, 1), Math.max(total, 1)),
      // 「未开始」的条数 = 总数 - 已完成 - 当前正在跑的 1 个
      pending: Math.max(0, total - done - 1),
      currentTitle: current?.title || '',
    };
  }, [batchVideoQueue, isBatchGenerating]);
  // 批量合规审核 dialog（批量生成前统一审核所有角色的头像/多视图/形象照）
  const [batchComplianceOpen, setBatchComplianceOpen] = useState(false);
  // 批量生成统一使用的视频模型(fixes-20261022-2):直接读写 store 级 videoModel——
  // videoModel 在 PROJECT_DATA_FIELDS 持久化(creator_project_data),刷新后恢复,
  // 不再「刷新就变回第一个」。onChange 必须走 applyVideoModelToAllEpisodes(统一入口):
  // 批量提交逐片段读 episode.model,只写全局不同步片段会让档位选择静默失效——
  // 2026-10-29 build 库实证 69 条任务全部落 minimax-h3-r2v,与用户所选档位无关。
  // 兜底改为派生值:store 值在 30s 时长过滤后的列表中不可用时,仅展示/本次执行回退
  // 第一个可用模型,不写回 store——episodeMaxDuration 过滤是暂时性条件,不该污染持久化值。
  const batchVideoModel =
    selectedVideoModel && videoModels.some((m) => m.id === selectedVideoModel && !m.disabled)
      ? selectedVideoModel
      : (videoModels.find((m) => !m.disabled)?.id || '');

  // 批量目标是否包含已生成片段：勾选后全量强制重新生成（导入旧项目/换模型重出场景），
  // 衍生片段按队列顺序衔接，前序重出完成后自动用新视频截尾帧
  const [batchIncludeGenerated, setBatchIncludeGenerated] = useState(false);

  // 批量语音播报开关（2026-11-08）：
  // 勾选后批量生成的每个片段出结果时（片段 tab 绿点出现的那一刻）播报
  // 「片段N已经生成完毕」，整批结束再播报一次汇总。
  // 开关持久化在 localStorage：批量队列刷新后会自动续跑，开关不持久化会让播报静默失效。
  const voiceAnnounceEnabled = useVoiceAnnounceStore((s) => s.enabled);
  const setVoiceAnnounceEnabled = useVoiceAnnounceStore((s) => s.setEnabled);

  // 分辨率选项：按所选视频模型 model.json supports.resolutions 生成（如 Seedance 2.5 的 480p/720p）
  const resolutionOptions = useMemo(
    () => getVideoResolutionOptions(videoModels.find((m) => m.id === batchVideoModel)),
    [videoModels, batchVideoModel]
  );

  // 批量执行（合规检查与预览确认通过后调用）
  // 任务队列按片段顺序逐个执行：上一片段视频生成成功后才提交下一片段，
  // 衍生片段自动等待上一片段视频就绪并截取尾帧；队列持久化，刷新后自动恢复续跑。
  const executeBatchGenerate = useCallback(async () => {
    // 目标片段：默认只含未生成；勾选「包含已生成」后全量强制重出
    const targetEpisodes = episodes.filter((ep) => batchIncludeGenerated || !ep.generatedVideoUrl);
    if (targetEpisodes.length === 0) return;
    // 批量统一目标片段的视频模型为下拉框选择的模型
    // （首尾帧/参考图/纯文本三种模式均基于 episode.model 解析，故覆盖 model 即可统一）
    if (batchVideoModel) {
      targetEpisodes.forEach((ep) => {
        if (ep.model !== batchVideoModel) {
          useWorkflowStore.getState().updateEpisode(ep.id, { model: batchVideoModel });
        }
      });
      // 对称回写:兜底回退场景(实际生效模型 ≠ store 持久值)时把实际值写回 store,
      // 与单卡选择器经 syncVideoSettingsToAllEpisodes 的写入通道对齐
      if (selectedVideoModel !== batchVideoModel) setVideoModel(batchVideoModel);
    }
    await startBatchVideoQueue(targetEpisodes, { forceIncludeGenerated: batchIncludeGenerated });
  }, [episodes, batchIncludeGenerated, batchVideoModel, selectedVideoModel, setVideoModel, startBatchVideoQueue]);

  // 批量生成所有片段视频（含衍生片段：任务队列按顺序执行，衍生片段自动衔接上一片段视频）
  const handleBatchGenerate = async () => {
    const targetEpisodes = episodes.filter((ep) => batchIncludeGenerated || !ep.generatedVideoUrl);
    if (targetEpisodes.length === 0) {
      message.warning(batchIncludeGenerated ? '没有可生成的片段' : '所有片段视频已生成');
      return;
    }

    // 立即显示整页全局遮罩（与生成剧本同款，含文字进度），任务队列创建完成后由 startBatchVideoQueue 关闭
    const pageLoading = useLoadingStore.getState();
    pageLoading.show({ title: '正在批量生成视频', description: '正在准备批量生成…' });

    // 首帧参考衍生片段：尾帧作图1提交给合规厂商前必须先送审。
    // 此处统一预截帧（幂等，队列运行时的 prepareDerivativeFirstFrame 将直接命中缓存），
    // 保证下方批量合规 dialog 有图可审；预截失败则中止批量，提示单独处理该片段。
    // 注意：不能仅凭 firstFrameImageAssetId 存在就跳过——导入/剥离视频后的残留状态是
    // 「assetId 还在、imageUrl 已被清空」，此时必须走 prepare 的完整幂等检查
    // （assetId + URL 双齐全才跳过），否则预截被跳过、队列运行时才失败，
    // 表现为「批量已启动、首个衍生片段才报错」的误导时序（2026-10-21 导入项目踩坑）
    const firstFrameDerivativeEps = targetEpisodes.filter(
      (ep) => ep.isDerivative && (ep.derivativeRefMode ?? 'first_frame') === 'first_frame',
    );
    // 前序也在本批的衍生片段：跳过前置预截——此刻前序视频要么还是旧的、要么根本
    // 还没生成，提前截必然拿错/拿不到；队列运行轮到本片段时前序已完成，届时
    // prepareDerivativeFirstFrame 的来源指纹判定会用最新前序视频截帧。
    // 只有「前序不在本批」时才要求前序此刻就有视频（否则衍生链真的断了）。
    const targetIds = new Set(targetEpisodes.map((e) => e.id));
    const visible = episodes.filter((e) => !e.deleted);
    for (const ep of firstFrameDerivativeEps) {
      const prev = visible[visible.findIndex((e) => e.id === ep.id) - 1];
      if (prev && targetIds.has(prev.id)) {
        console.log(`[handleBatchGenerate] 跳过前置预截（前序「${prev.title}」在本批，运行时截取）: ${ep.title}`);
        continue;
      }
      const prepared = await useWorkflowStore.getState().prepareDerivativeFirstFrame(ep.id);
      if (!prepared) {
        pageLoading.hide();
        message.warning(
          `「${ep.title || '未命名片段'}」衍生首帧准备失败，已中止批量生成。` +
          `常见原因：上一片段的视频已被删除或链接失效（如导入项目后清除了视频）——` +
          `请先在上一片段卡片单独点击「生成视频」重新生成，再重试批量`,
        );
        return;
      }
    }

    // 合规前置检查：与单条生成（EpisodeCard）同一套门禁，
    // 防止批量路径绕过合规 dialog 直接提交未审核图片。
    // 逐片段带各自的 portraitOverrides（选图口径与装配侧同源）
    const offenders = targetEpisodes.filter(
      (ep) =>
        checkEpisodeVideoCompliance({
          episode: ep,
          characters,
          scenes,
          videoModels,
          currentEpisodeNumber,
          modelOverride: batchVideoModel || undefined,
          portraitOverrides: ep.portraitOverrides,
          unfilteredCharacters: characters,
        }).hasUncompliant,
    );
    if (offenders.length > 0) {
      pageLoading.hide();
      // 首尾帧模式的片段审核对象是首尾帧图，需在片段卡片上单独处理
      const framesModeOffenders = offenders.filter(
        (ep) => ep.videoGenerationMode === 'first_last_frame',
      );
      if (framesModeOffenders.length > 0) {
        message.warning(
          `「${framesModeOffenders[0].title || '未命名片段'}」等首尾帧模式片段存在未审核的首尾帧图，请先在片段卡片上单独点击「生成视频」完成合规审核`,
        );
        return;
      }
      // 参考图模式：打开统一合规审核 dialog（展示所有角色的头像/多视图/形象照），
      // 审核完成后自动开始批量生成
      setBatchComplianceOpen(true);
      return;
    }

    // 首帧参考衍生片段的尾帧图作图1提交：合规厂商（如 Seedance）下即使 offenders 为空
    // （其余图全部已合规），尾帧图也必须送审——否则批量会把未审核尾帧图直接提交给厂商导致任务失败。
    // 单条生成路径由 EpisodeCard 的 hasDerivativeFirstFrameRef 门禁强制弹窗，此处补齐批量路径
    const batchModelConfig = videoModels.find((m) => m.id === batchVideoModel);
    const batchComplianceHelpers = getComplianceHelpers(batchModelConfig?.provider);
    if (
      firstFrameDerivativeEps.length > 0 &&
      batchComplianceHelpers?.isComplianceRequired(batchModelConfig) &&
      firstFrameDerivativeEps.some((ep) => ep.firstFrameImageUrl && ep.firstFrameImageAssetId)
    ) {
      pageLoading.hide();
      setBatchComplianceOpen(true);
      return;
    }

    // 收集目标片段的预览请求数据
    const previewItems: Array<{ endpoint: string; body: any }> = [];
    for (const episode of targetEpisodes) {
      const data = getEpisodeVideoPreviewData(episode.id);
      if (data) {
        previewItems.push(data);
      }
    }

    if (shouldPreview() && previewItems.length > 0) {
      pageLoading.hide();
      triggerPreview(previewItems, executeBatchGenerate);
      return;
    }

    try {
      await executeBatchGenerate();
    } finally {
      // startBatchVideoQueue 正常路径已关闭遮罩；异常中断兜底关闭，避免遮罩常驻
      if (useLoadingStore.getState().isOpen) {
        useLoadingStore.getState().hide();
      }
    }
  };

  // 批量 IR 预热（与「批量生成视频」内的预热同源）：把目标片段的 H3 Context-IR 优化
  // 提前跑好并缓存，随后批量生成视频时 adapter 直接复用、无需逐片段等待 IR（20~95s/个）。
  // 与批量生成视频同一模型口径：先统一目标片段模型为下拉框所选模型，保证预热签名与
  // 后续提交一致（否则预热了旧模型的 IR，批量生成统一模型后签名失配还得重跑）。
  const handleBatchPrewarmIr = () => {
    const targetEpisodes = episodes.filter((ep) => batchIncludeGenerated || !ep.generatedVideoUrl);
    if (targetEpisodes.length === 0) {
      message.warning(batchIncludeGenerated ? '没有可预热的片段' : '所有片段视频已生成，无需预热');
      return;
    }
    const projectId = useWorkflowStore.getState().currentProjectId;
    if (!projectId) {
      message.warning('项目未加载，无法预热 IR');
      return;
    }
    if (batchVideoModel) {
      targetEpisodes.forEach((ep) => {
        if (ep.model !== batchVideoModel) {
          useWorkflowStore.getState().updateEpisode(ep.id, { model: batchVideoModel });
        }
      });
      if (selectedVideoModel !== batchVideoModel) setVideoModel(batchVideoModel);
    }
    const items = targetEpisodes.map((ep) => ({ episodeId: ep.id, title: ep.title || '未命名片段' }));
    // 实际预热范围由 prewarmH3IrItems 内部按 model.supports.context_ir 过滤（非 H3 模型自动跳过）
    prewarmH3IrItems(items, projectId, '手动批量预热');
    message.info('已发起批量 IR 预热，进度见任务面板「IR优化」条目（仅 H3 Context-IR 模型生效）');
  };

  // 批量合规 dialog 的追加形象照（2026-11-27 单张口径）：各片段 portraitOverride 命中的、
  // 且与本集第一张（内置 pick 选中）不同的形象照。保证「审的图 = 提交的图」——
  // override 指向第 2+ 张形象照时，仅审第一张会漏审实际提交的那张。
  const batchOverrideExtras = useMemo(() => {
    const byUrl = new Map<string, { imageUrl: string; imageName: string; assetKey?: string }>();
    // 内置口径每角色已选中的图（分集过滤后）
    const pickedUrls = new Set<string>();
    for (const c of filterCharacterPortraitsByEpisode(characters, currentEpisodeNumber ?? 1)) {
      const img = pickCharacterCompliancePortrait(c, { currentEpisodeNumber });
      if (img?.imageUrl) pickedUrls.add(img.imageUrl);
    }
    for (const ep of episodes) {
      const overrides = ep.portraitOverrides;
      if (!overrides || Object.keys(overrides).length === 0) continue;
      for (const charId of Object.keys(overrides)) {
        const hit = resolvePortraitOverride(charId, overrides, characters, currentEpisodeNumber ?? 1);
        if (!hit?.imageUrl || pickedUrls.has(hit.imageUrl) || byUrl.has(hit.imageUrl)) continue;
        const rawChar = characters.find((c) => c.id === charId);
        const entry = rawChar?.fullBodyImages?.[hit.index];
        if (!entry?.imageUrl) continue;
        byUrl.set(hit.imageUrl, {
          imageUrl: entry.imageUrl,
          imageName: `${rawChar?.name || ''}·${entry.name || hit.name}（覆盖）`,
          assetKey: entry.assetId || entry.id,
        });
      }
    }
    return [...byUrl.values()];
  }, [episodes, characters, currentEpisodeNumber]);

  // 批量合规审核 dialog 的尾帧图清单：首帧参考衍生片段的尾帧作图1提交，须随 dialog 送审
  // （预截帧在 handleBatchGenerate 起始处完成，此处读到的均为已入库资产；
  //   勾选「包含已生成」时，已生成衍生片段的尾帧也要重新送审）
  const batchFrameImages = useMemo(
    () =>
      episodes
        .filter((ep) => batchIncludeGenerated || !ep.generatedVideoUrl)
        .filter(
          (ep) =>
            !!ep.isDerivative &&
            (ep.derivativeRefMode ?? 'first_frame') === 'first_frame' &&
            !!ep.firstFrameImageUrl &&
            !!ep.firstFrameImageAssetId,
        )
        .map((ep) => ({
          imageUrl: ep.firstFrameImageUrl!,
          assetKey: ep.firstFrameImageAssetId!,
          imageName: `「${ep.title || '未命名片段'}」衍生首帧`,
        })),
    [episodes, batchIncludeGenerated],
  );

  // 批量合规审核完成：把厂商合规结果持久化到 image_asset.data（与单条生成同一通道）
  const handleBatchCheckComplete = async (
    successImages: Array<{ imageUrl: string; assetId?: string; assetKey?: string; groupId?: string; url?: string }>,
  ) => {
    const validImages = successImages.filter((img) => !!img.assetId && !!img.assetKey);
    if (validImages.length === 0) return;
    const projectId = useWorkflowStore.getState().currentProjectId;
    const provider = videoModels.find((m) => m.id === batchVideoModel)?.provider;
    const helpers = getComplianceHelpers(provider);
    if (!projectId || !helpers) return;
    for (const v of validImages) {
      try {
        const patch = helpers.buildCompliancePatch({
          assetId: v.assetId!,
          isCompliant: true,
          groupId: v.groupId,
          url: v.url,
        });
        await projectSyncApi.patchImageAssetData(projectId, v.assetKey!, patch);
      } catch (e) {
        console.warn('[批量合规] patchImageAssetData 失败:', v.assetKey, e);
      }
    }
    // 缓存已由 patchImageAssetData 自动更新，触发 UI 重渲染读取最新合规状态
    useWorkflowStore.getState().bumpImageComplianceVersion();
  };

  // 批量合规审核确认：关闭 dialog 并开始批量生成
  // （generateEpisodeVideo 会从缓存自动构建合规 assetIdMap，无需逐片段传入）
  const handleBatchComplianceConfirm = async () => {
    setBatchComplianceOpen(false);
    await executeBatchGenerate();
  };

  // 停止批量生成（在跑的片段继续完成，不再开始新片段）
  const handleStopBatchGenerate = () => {
    stopBatchVideoQueue();
  };

  // 复制所有提示词
  const handleCopyAllPrompts = () => {
    const prompts = episodes.map(ep =>
      `【${ep.title}】\n视频提示词: ${ep.videoPrompt}\n使用模型: ${ep.model}`
    ).join('\n\n');

    navigator.clipboard.writeText(prompts).then(() => {
      message.success('所有提示词已复制到剪贴板');
    }).catch(() => {
      message.error('复制失败');
    });
  };

  // 导出提示词为文本文件
  const handleExportPrompts = () => {
    const content = episodes.map(ep =>
      `【${ep.title}】\n描述: ${ep.description}\n视频提示词: ${ep.videoPrompt}\n使用模型: ${ep.model}\n状态: ${ep.generatedVideoUrl ? '已生成视频' : '待生成'}`
    ).join('\n\n' + '─'.repeat(50) + '\n\n');

    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `片段提示词_${new Date().toLocaleDateString()}.txt`;
    a.click();
    URL.revokeObjectURL(url);
    message.success('提示词已导出');
  };

  // 当片段数据变化时，确保当前选中的tab有效
  // 注意：此 useEffect 必须在所有 early return 之前调用，避免不同渲染次数导致 React error #310
  // 优先使用 initialEpisodeId（URL scene 参数），不存在时再回退到第一个片段
  useEffect(() => {
    if (episodes.length === 0) return;
    if (episodes.some(ep => ep.id === activeEpisodeTab)) return;

    const target = initialEpisodeId && episodes.some(ep => ep.id === initialEpisodeId)
      ? initialEpisodeId
      : episodes[0].id;
    if (target !== activeEpisodeTab) {
      setActiveEpisodeTab(target);
    }
  }, [episodes, activeEpisodeTab, initialEpisodeId]);

  // 批量生成队列恢复确认已上移到 WorkflowPage 页面级（数据加载完成即提示，
  // 不再依赖进入本步骤才弹）。此处保留 effect 以兜底「直接在 Step3 挂载且页面级
  // 数据加载尚未触发」的边角场景（resume 内部有 promptedQueues 去重，不会重复弹窗）
  useEffect(() => {
    if (episodes.length === 0) return;
    resumeBatchVideoQueueIfNeeded();
  }, [episodes.length, currentEpisodeNumber, resumeBatchVideoQueueIfNeeded]);

  if (displayedCharacters.length === 0 && displayedScenes.length === 0) {
    return (
      <Empty
        image={Empty.PRESENTED_IMAGE_SIMPLE}
        description="请先完成剧本分解"
        className="text-text-muted"
      />
    );
  }

  // 统计信息（与 step5 判定一致：当前视频或历史视频均算已生成）
  const generatedCount = episodes.filter(ep => !!getEpisodeVideoUrl(ep)).length;
  const totalCount = episodes.length;
  const progressPercent = totalCount > 0 ? Math.round((generatedCount / totalCount) * 100) : 0;

  return (
    <div className="space-y-6">
      {/* 片段列表 */}
      {episodes.length > 0 ? (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          className="space-y-4"
        >
          {/* 统计和操作栏 */}
          <div className="bg-bg-tertiary rounded-lg p-4 max-md:p-3">
            <div className="flex items-center justify-between mb-4 max-md:flex-col max-md:items-start max-md:gap-3">
              <div className="flex items-center gap-4">
                <Clapperboard size={24} className="text-accent-primary" />
                <div>
                  <span className="text-text-primary font-medium">
                    共 {totalCount} 个片段
                  </span>
                  <span className="text-text-secondary ml-2">
                    （已生成 {generatedCount} 个视频）
                  </span>
                  {/* 非首集：分镜生成已自动参考上集结尾状态（后端连续性锚点） */}
                  {currentEpisodeNumber > 1 && (
                    <Tooltip title="本集分镜生成时已自动注入上一集的结尾定格状态，保证集间画面连续">
                      <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded border text-accent-primary border-accent-primary/40 bg-accent-primary/10 cursor-help">
                        已参考上集结尾状态
                      </span>
                    </Tooltip>
                  )}
                </div>
              </div>

              <div className="flex gap-2 max-md:w-full">
                <Button
                  size="small"
                  onClick={handleCopyAllPrompts}
                  icon={<Copy size={14} />}
                  className="bg-bg-secondary border-border"
                >
                  复制提示词
                </Button>
                <Button
                  size="small"
                  onClick={handleExportPrompts}
                  icon={<Download size={14} />}
                  className="bg-bg-secondary border-border"
                >
                  导出提示词
                </Button>
                <Button
                  size="small"
                  onClick={handleExportToJianYing}
                  icon={<Download size={14} />}
                  disabled={!canExportToJianYing}
                  className="bg-bg-secondary border-border"
                >
                  导出剪映草稿
                </Button>
              </div>
            </div>

            {/* 进度条 */}
            <Progress
              percent={progressPercent}
              strokeColor={{ from: '#6366f1', to: '#8b5cf6' }}
              trailColor="#2e2e3d"
              size="small"
            />

            {/* 项目画面比例 */}
            <div className="flex items-center gap-3 mt-4 pb-3 border-b border-border/50 max-md:flex-wrap">
              <span className="text-sm text-text-secondary">项目画面比例:</span>
              <Radio.Group value={aspectRatio} disabled>
                <Radio.Button value="16:9">16:9</Radio.Button>
                <Radio.Button value="9:16">9:16</Radio.Button>
                <Radio.Button value="21:9">21:9</Radio.Button>
                <Radio.Button value="1:1">1:1</Radio.Button>
              </Radio.Group>
            </div>

            {/* 批量操作 */}
            <div className="flex items-center justify-between mt-4 max-md:flex-col max-md:items-start max-md:gap-3">
              <div className="flex items-center gap-3 max-md:flex-wrap">
                <div className="flex items-center gap-2">
                  <span className="text-xs text-text-muted">分辨率：</span>
                  <Radio.Group
                    value={resolutionOptions.some((o) => o.value === (episodes[0]?.videoResolution || '480p'))
                      ? episodes[0]?.videoResolution || '480p'
                      : resolutionOptions[0].value}
                    onChange={(e) => {
                      const resolution = e.target.value;
                      episodes.forEach((ep) => {
                        useWorkflowStore.getState().updateEpisode(ep.id, { videoResolution: resolution });
                      });
                    }}
                    size="small"
                    disabled={episodes.some(ep => ep.isGenerating)}
                  >
                    {resolutionOptions.map((o) => (
                      <Radio.Button key={o.value} value={o.value}>{o.label}</Radio.Button>
                    ))}
                  </Radio.Group>
                </div>
              </div>
              <div className="flex items-center gap-2 max-md:w-full max-md:flex-wrap">
                {/* 片段对白预览：对白从各片段分镜中提取，按片段分段生成语音（复刻剧本侧） */}
                <EpisodeDialoguePreviewButton disabled={isBatchGenerating} />
                {/* 视频画风描述（2026-11-27 三层架构第③层）：默认值=当前画风 video.md 正向，
                    仅提交视频时追加到镜头提示词尾部；项目级可编辑，可一键恢复默认 */}
                <Popover
                  trigger="click"
                  placement="bottomRight"
                  content={
                    <div style={{ width: 420 }}>
                      <div className="text-xs text-text-muted mb-1">
                        视频画风描述（生成视频时追加到镜头提示词尾部；来源：当前画风「{artStyle || '未选择'}」的 video 默认值，可编辑）
                      </div>
                      <Input.TextArea
                        value={artStyleVideoPrompt}
                        onChange={(e) => setArtStyleVideoPrompt(e.target.value)}
                        autoSize={{ minRows: 4, maxRows: 10 }}
                        placeholder="当前画风的视频画风描述（选画风后自动加载）"
                      />
                      <Button
                        size="small"
                        className="mt-1"
                        onClick={() => {
                          // 恢复默认：清编辑标记后重拉 video.md 默认值
                          useWorkflowStore.setState({ artStyleVideoPromptEdited: false });
                          void useWorkflowStore.getState().refreshArtStyleVideoPrompt();
                        }}
                      >
                        恢复默认
                      </Button>
                    </div>
                  }
                >
                  <Button size="small" icon={<Palette size={12} />}>
                    视频画风
                  </Button>
                </Popover>
                <Select
                  size="small"
                  value={batchVideoModel}
                  onChange={applyVideoModelToAllEpisodes}
                  popupMatchSelectWidth={false}
                  className="w-40 max-md:w-full"
                  options={videoModels.map((m) => ({
                    value: m.id,
                    label: <span className="text-xs">{m.name}</span>,
                    disabled: m.disabled,
                  }))}
                />
                <Tooltip title="勾选后批量将包含已生成视频的片段，全部强制重新生成（用于导入旧项目重出、更换模型重出等场景）；衍生片段按顺序衔接，前序重出后自动用新视频截尾帧">
                  <Checkbox
                    checked={batchIncludeGenerated}
                    onChange={(e) => setBatchIncludeGenerated(e.target.checked)}
                    disabled={isBatchGenerating}
                  >
                    <span className="text-xs text-text-secondary">包含已生成</span>
                  </Checkbox>
                </Tooltip>
                <Tooltip title="勾选后批量生成时语音播报：每个片段生成完毕（片段 tab 出现绿点）播报「片段N已经生成完毕」，全部生成完毕后播报一次；语音用 TTS 生成，已生成过的同一句直接复用缓存文件播放">
                  <Checkbox
                    checked={voiceAnnounceEnabled}
                    onChange={(e) => setVoiceAnnounceEnabled(e.target.checked)}
                  >
                    <span className="text-xs text-text-secondary">语音播报</span>
                  </Checkbox>
                </Tooltip>
                {/* 试听：不跑批量也能立刻听到播报效果（首个片段要等十几分钟才有真实播报） */}
                <Tooltip title="试听播报效果">
                  <Button
                    size="small"
                    type="text"
                    onClick={() => void announce('片段1已经生成完毕', { force: true })}
                    icon={<Volume2 size={14} />}
                    className="text-text-muted hover:text-accent-primary"
                  />
                </Tooltip>
                {isBatchGenerating ? (
                  <div className="flex items-center gap-2 max-md:flex-wrap">
                    {batchProgress && (
                      <span
                        className="text-xs text-text-secondary"
                        data-testid="batch-queue-progress"
                        title="批量队列按片段顺序逐个生成，上一片段出结果才提交下一片段（单片段 H3 720p 约 10~45 分钟）。刷新页面不会中断批量，会自动续跑。"
                      >
                        批量生成中 {batchProgress.currentNo}/{batchProgress.total}
                        {batchProgress.currentTitle ? ` · ${batchProgress.currentTitle}` : ''}
                        {batchProgress.pending > 0 ? ` · 后续还有 ${batchProgress.pending} 个` : ''}
                      </span>
                    )}
                    <Button
                      type="primary"
                      danger
                      onClick={handleStopBatchGenerate}
                      icon={<Square size={16} />}
                      className="bg-red-500 border-0"
                    >
                      停止生成
                    </Button>
                  </div>
                ) : (
                  <>
                    <Tooltip title="提前把目标片段的 H3 Context-IR 优化跑好并缓存，批量生成视频时直接复用、无需逐片段等待 IR（仅 H3 Context-IR 模型生效）">
                      <Button
                        onClick={handleBatchPrewarmIr}
                        disabled={!batchVideoModel || (generatedCount === totalCount && !batchIncludeGenerated)}
                        icon={<Zap size={16} />}
                      >
                        批量IR预热
                      </Button>
                    </Tooltip>
                    <Button
                      type="primary"
                      onClick={handleBatchGenerate}
                      disabled={!batchVideoModel || (generatedCount === totalCount && !batchIncludeGenerated)}
                      icon={<Play size={16} />}
                      className="bg-accent-success border-0"
                    >
                      批量生成视频
                    </Button>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* 片段 Tabs */}
          <div>
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
            onDragCancel={handleDragCancel}
          >
          <SortableContext items={episodes.map((e) => e.id)} strategy={horizontalListSortingStrategy}>
          <div ref={tabsNavRef}>
          <Tabs
            activeKey={activeEpisodeTab}
            onChange={handleTabChange}
            className="episode-tabs"
            type="card"
            renderTabBar={(props, DefaultTabBar) => (
              <DefaultTabBar {...props}>
                {(node: React.ReactNode) => {
                  const episodeId = String((node as React.ReactElement).key ?? '');
                  return (
                    <SortableTabWrapper key={episodeId} id={episodeId} showNewBadge={newEpisodeIds.has(episodeId)}>
                      {node}
                    </SortableTabWrapper>
                  );
                }}
              </DefaultTabBar>
            )}
            tabBarExtraContent={
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleAddEpisode}
                  title="添加片段"
                  className="w-7 h-7 rounded-full flex items-center justify-center bg-accent-primary text-white hover:bg-accent-primary/85 shadow-sm transition-all cursor-pointer"
                >
                  <Plus size={14} />
                </button>
              </div>
            }
            items={episodes.map((episode, index) => ({
              key: episode.id,
              label: (
                <div className="flex items-center gap-2">
                  <Film size={14} />
                  <span>片段{index + 1}</span>
                  {episode.generatedVideoUrl && (
                    <span className="w-2 h-2 rounded-full bg-accent-success" />
                  )}
                </div>
              ),
              children: (
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  className="w-full"
                >
                  <EpisodeCard episode={episode} />
                </motion.div>
              ),
            }))}
          />
          </div>
          </SortableContext>
          <DragOverlay>
            {activeDragId ? (
              <div className="flex items-center gap-2 px-3 py-1.5 bg-bg-secondary border border-accent-primary rounded shadow-lg">
                <Film size={14} />
                <span>{episodes.find((e) => e.id === activeDragId)?.title || '片段'}</span>
              </div>
            ) : null}
          </DragOverlay>
          </DndContext>
          </div>

          {/* 下一步：至少一个片段视频已生成即可进入视频合成 */}
          {generatedCount > 0 && onNextStep && (
            <div className="flex justify-end pt-2">
              <Button
                type="primary"
                size="large"
                onClick={onNextStep}
                icon={<ArrowRight size={16} />}
                className="bg-gradient-to-r from-accent-primary to-accent-secondary border-0"
              >
                下一步：视频合成
              </Button>
            </div>
          )}
        </motion.div>
      ) : (
        <div className="text-center py-12 text-text-muted">
          <Clapperboard size={48} className="mx-auto mb-4 opacity-50" />
          <p>点击上方按钮生成片段</p>
        </div>
      )}

      {/* 批量合规审核 dialog：每角色展示 1 张形象照（2026-11-27 单张口径，取消头像送审，
          按本集过滤后的角色选图），另附各片段 portraitOverride 命中的差集形象照，
          以及各片段提示词引用的分镜参考附件图，审核完成后自动开始批量生成 */}
      <VideoComplianceDialog
        open={batchComplianceOpen}
        onClose={() => setBatchComplianceOpen(false)}
        onConfirm={handleBatchComplianceConfirm}
        onCheckComplete={handleBatchCheckComplete}
        characters={filterCharacterPortraitsByEpisode(characters, currentEpisodeNumber ?? 1).map((char) => ({
          ...char,
          avatarImages: char.avatarImages,
          multiViewImages: char.multiViewImages,
          fullBodyImages: char.fullBodyImages,
        }))}
        pickCharacterPortrait={(char) =>
          pickCharacterCompliancePortrait(char, { currentEpisodeNumber })
        }
        additionalImages={batchOverrideExtras}
        scenes={[] /* 衍生场景尾帧图已不作为参考图提交，无需合规入库 */}
        shotPrompts={[]}
        shotRefImages={(() => {
          // 汇总所有片段提示词引用的分镜附件图（按 URL 去重）
          const byUrl = new Map<string, { imageUrl: string; imageName: string; assetKey?: string }>();
          for (const ep of episodes) {
            const allPrompts = [...(ep.shots || []).map((s) => s.prompt || ''), ep.videoPrompt || ''].join(' ');
            const usedUrls = new Set<string>();
            for (const match of allPrompts.matchAll(/!<ref\s+url="([^"]+)"\s+type="image">/g)) {
              usedUrls.add(match[1]);
            }
            for (const s of ep.shots || []) {
              for (const a of s.referenceAssets || []) {
                if (a.type !== 'image' || !usedUrls.has(a.assetId) || byUrl.has(a.assetId)) continue;
                byUrl.set(a.assetId, { imageUrl: a.assetId, imageName: a.name || '参考附件', assetKey: a.assetKey });
              }
            }
          }
          return [...byUrl.values()];
        })()}
        episodeId="batch"
        frameImages={batchFrameImages}
      />
    </div>
  );
};
