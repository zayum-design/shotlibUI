import React, { useState, useMemo } from 'react';
import { Button, Input, Select, Slider, Radio, Tooltip, Spin, Modal } from 'antd';
import { Video, ChevronLeft, ChevronRight, CheckCircle2, AlertTriangle, Play, XCircle, Clock, GitBranch, Ban } from 'lucide-react';
import { ModelPriceTag } from '@/shared/utils/modelPrice';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { message } from '@/shared/utils/message';
import type { Episode, ModelConfig } from '../../types';
import {
  getVideoResolutionOptions,
  isKnownResolutionLevel,
  resolutionDisplayLabel,
  resolutionOptionLevel,
  VIDEO_RESOLUTION_LEVELS,
} from '@/shared/utils/videoResolution';
import { parseVideoNamingFromUrl } from '@/modules/create/drama/workflow/stores/workflowStore.episode.video-naming';
import { checkShotDialogueTiming, checkEpisodeDialogueCapacity, getEpisodeDialogueMaxChars } from '@/modules/create/drama/workflow/utils/dialogueTiming';

/**
 * 视频真实像素 → 标准分辨率标签:与本平台生成侧尺寸表(comfyui-shared.ts 的
 * RESOLUTION_BASE + ASPECT_SIZE,resolveSize 同款缩放/32 对齐算法)做二维最近邻匹配。
 *
 * 为什么不能用"按高度就近分档":该平台 480p/720p 档位按自家尺寸表定义
 * (16:9 的 480p=832×480,9:16 的 480p=480×864/544×960 档),竖屏视频高度
 * 是长边,按高度分档会把 480p 竖屏(高 864~960)错归到 720p/1080p。
 * 旧代码生成的 9:16 视频常是画幅表默认值 544×960,二维匹配下距 480×864 最近 → 480p,符合用户认知。
 */
/**
 * 档位层级集合 —— 必须与 `resolutionOptionLevel()` 的返回值域对齐
 *
 * 768 = H3 原生短边档(h3c 变体的 '768p'/'768P'，产物 1344×768)
 * 1440 = MiniMax-H3 的 '2K' 档
 * 2160 = 4K 交付档
 * ⚠️ 新增层级时必须同步改 `shared/utils/videoResolution.ts` 的 resolutionOptionLevel，
 * 否则该档位的 allowedLevels 会指向候选表里不存在的层级 → 候选池为空 → 徽标崩溃。
 */
const RESOLUTION_LEVELS = VIDEO_RESOLUTION_LEVELS;
/** 与 backend comfyui-shared.ts 保持一致(厂商隔离:此处是 comfyui 厂商尺寸表的展示侧镜像) */
const RESOLUTION_BASE: Record<number, readonly [number, number]> = {
  240: [416, 224],
  480: [832, 480],
  540: [960, 544],
  720: [1248, 704],
  768: [1344, 768],
  1080: [1920, 1088],
  1440: [2560, 1440],
  2160: [3840, 2176],
};
const ASPECT_SIZES: readonly (readonly [number, number])[] = [
  [960, 544],   // 16:9
  [544, 960],   // 9:16
  [832, 832],   // 1:1
  [896, 672],   // 4:3
  [672, 896],   // 3:4
  [960, 416],   // 21:9
];
/**
 * H3 原生画布(短边 768,官方训练分辨率)——「高清版」变体(minimax-h3-r2v-hd)出片尺寸,
 * 归入 720p 档:21:9 → 1792×768、16:9 → 1344×768、9:16 → 768×1344、
 * 1:1 → 768×768、4:3 → 1024×768、3:4 → 768×1024。
 *
 * 为什么必须单列(2026-11-06):高清版 21:9@720p 出片 1792×768,若候选表里没有它,
 * 二维最近邻会匹配到 1920×1088 → 徽标错标成「1080p」(用户明明选的是 720p)。
 */
const H3_NATIVE_768: readonly (readonly [number, number])[] = [
  [1344, 768],
  [768, 1344],
  [768, 768],
  [1024, 768],
  [768, 1024],
  [1792, 768],
  [768, 1792],
];
/**
 * 4K 交付尺寸(ComfyUI 优化高清版的 4k 档:RelayVSR x2 后 Lanczos 归一到 4K 宽度)——
 * 横屏归一到 3840 宽、竖屏归一到 2176 宽,非 16:9 画幅受像素量上限保护
 * (防 4K 输出缓冲爆显存):
 * 16:9 → 3840×2176、9:16 → 2176×3840、21:9 → 3840×1664、
 * 4:3 → 3740×2794、3:4 → 2794×3740、1:1 → 3232×3232。
 *
 * 为什么必须单列(与 H3_NATIVE_768 同理):候选表里若没有真实产物尺寸,
 * 4K 的 1:1 产物会被 ASPECT_SIZES 的「540 阶梯 ×4」候选(3328×3328)抢走
 * → 徽标错标成 4K 之外的档位。
 */
const H3_NATIVE_1088_2X: readonly (readonly [number, number])[] = [
  [3840, 2176],
  [2176, 3840],
  [3232, 3232],
  [3740, 2794],
  [2794, 3740],
  [3840, 1664],
];
const snap32 = (n: number) => Math.max(32, Math.round(n / 32) * 32);

/** 各档位全部候选尺寸(基准 + 横竖翻转 + 各画幅按 level/540 缩放),模块级构建一次 */
const RESOLUTION_CANDIDATES: readonly { level: number; w: number; h: number }[] = (() => {
  const list: { level: number; w: number; h: number }[] = [];
  for (const level of RESOLUTION_LEVELS) {
    const push = (w: number, h: number) => list.push({ level, w, h });
    // ⚠️ 层级表与基准表必须同步:只往 VIDEO_RESOLUTION_LEVELS 加层级而漏加
    // RESOLUTION_BASE 时,这里的解构会抛 TypeError —— 而本模块是**模块级**执行,
    // 崩了就是整站白屏(不只这一张卡)。缺项就跳过该档。
    const base = RESOLUTION_BASE[level];
    if (!base) continue;
    const [bw, bh] = base;
    push(bw, bh);
    push(bh, bw); // 竖屏翻转
    for (const [aw, ah] of ASPECT_SIZES) {
      const scale = level / 540;
      push(snap32(aw * scale), snap32(ah * scale));
      push(snap32(ah * scale), snap32(aw * scale));
    }
    // H3 原生画布只在 720p 档出现(高清版的 720p 档 = 原生短边 768)
    if (level === 720) {
      for (const [w, h] of H3_NATIVE_768) push(w, h);
    }
    // 4K 档的真实交付尺寸(优化高清版 4k 档 = 原生短边 1088 画布 ×2)
    if (level === 2160) {
      for (const [w, h] of H3_NATIVE_1088_2X) push(w, h);
    }
  }
  return list;
})();

/** 视频真实宽高 → 标准分辨率标签。allowedLevels 限定档位集合(如当前模型仅支持 480p/720p)
 *  时只在其中匹配——旧代码产出的 544×960/576×1024 等画幅表默认尺寸即归入 480p 而非 540p。
 *  先按横竖屏过滤候选,再二维最近邻。 */
function formatVideoResolutionLabel(width: number, height: number, allowedLevels?: readonly number[]): string {
  const levels = allowedLevels && allowedLevels.length > 0 ? allowedLevels : RESOLUTION_LEVELS;
  const portrait = height > width;
  // 优先在同朝向候选中匹配;限定档位下无同朝向候选时(理论上不存在)再全量匹配
  const pool = RESOLUTION_CANDIDATES.filter(
    (c) => (levels as readonly number[]).includes(c.level) && (portrait ? c.h > c.w : c.w >= c.h),
  );
  const candidates = pool.length > 0 ? pool : RESOLUTION_CANDIDATES.filter((c) => (levels as readonly number[]).includes(c.level));
  // ⚠️ 底线兜底:levels 非空但候选表里一个都没有(档位未登记 / allowedLevels 指向了
  // 候选表之外的层级)时,candidates 为空 → 下面 best.level 会抛 TypeError 把整张卡打白屏。
  // 这里退化为「全量候选里最近邻」,再不行返回 '未知'。
  const fallbackPool = candidates.length > 0
    ? candidates
    : RESOLUTION_CANDIDATES.filter((c) => (portrait ? c.h > c.w : c.w >= c.h));
  const finalPool = fallbackPool.length > 0 ? fallbackPool : RESOLUTION_CANDIDATES;
  if (!finalPool.length) return '未知';
  let best = finalPool[0];
  let bestDist = Infinity;
  for (const c of finalPool) {
    const d = (c.w - width) ** 2 + (c.h - height) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  // 4K(2160)/2K(1440)的通用写法是「4K」「2K」而不是「2160p」「1440p」
  // —— 与分辨率下拉里的档位名保持同一套写法(下拉显示「2K」,徽标也显示「2K」)
  if (best.level === 2160) return '4K';
  if (best.level === 1440) return '2K';
  return `${best.level}p`;
}

interface EpisodeCardVideoPanelProps {
  episode: Episode;
  aspectRatioClass: string;
  currentVideo: { url: string; generationMode?: string; resolution?: string } | null;
  allVideos: { url: string; generationMode?: string; resolution?: string }[];
  currentVideoIndex: number;
  handlePrevVideo: () => void;
  handleNextVideo: () => void;
  currentGenerationMode: string;
  durationConfig?: { min: number; max: number; default: number };
  handleVideoDurationChange: (duration: number) => void;
  effectiveModelId: string;
  filteredVideoModels: { id: string; name: string; description?: string; disabled?: boolean }[];
  handleVideoModelChange: (model: string) => void;
  totalDuration: number;
  handleGenerate: () => void;
  handleRetryGenerate: () => void;
  videoModels: ModelConfig[];
  updateEpisode: (id: string, data: Partial<Episode>) => void;
}

export const EpisodeCardVideoPanel: React.FC<EpisodeCardVideoPanelProps> = ({
  episode,
  aspectRatioClass,
  currentVideo,
  allVideos,
  currentVideoIndex,
  handlePrevVideo,
  handleNextVideo,
  currentGenerationMode,
  durationConfig,
  handleVideoDurationChange,
  effectiveModelId,
  filteredVideoModels,
  handleVideoModelChange,
  totalDuration,
  handleGenerate,
  handleRetryGenerate,
  videoModels,
  updateEpisode,
}) => {
  // 片段衍生：从 store 取衍生 action（截尾帧→上传→插入新片段）
  const deriveEpisodeFromVideo = useWorkflowStore((s) => s.deriveEpisodeFromVideo);
  // 分辨率/模型一处选定处处同步（并持久化）：同步 action 作用于本集所有未删除片段
  const syncVideoSettingsToAllEpisodes = useWorkflowStore((s) => s.syncVideoSettingsToAllEpisodes);
  // 分辨率选项：按当前视频模型 model.json supports.resolutions 生成（如 Seedance 2.5 的 480p/720p）
  const resolutionOptions = useMemo(
    () => getVideoResolutionOptions(videoModels.find((m) => m.id === effectiveModelId)),
    [videoModels, effectiveModelId]
  );
  // 视频时长口径(2026-11-12):**= 本片段所有分镜的时长之和**,按模型可用范围夹一次。
  // 与提交侧(workflowStore.episode.video.ts)同口径 —— 参考模式与首尾帧模式一致。
  const shotTotalDuration = totalDuration || 0;
  const episodeMaxDuration = useWorkflowStore((s) => s.episodeMaxDuration) || 15;
  const effectiveDuration = useMemo(() => {
    const min = durationConfig?.min ?? 1;
    const max = durationConfig?.max ?? 15;
    return Math.min(Math.max(shotTotalDuration || min, min), max, episodeMaxDuration);
  }, [shotTotalDuration, durationConfig, episodeMaxDuration]);
  // 对白时长体检(2026-11-15)：分镜 duration 是 LLM 给的，可能装不下台词
  // ⇒ 成片念经（加速念白）。口径与《导演核心协议》「对白容量口径」同源(5 字/秒 + 每镜 1 秒)。
  const characters = useWorkflowStore((s) => s.characters);
  // 创作模式：episode 级对白容量上限按模式取（三模式统一为物理上限 60），与后端各模式的提示词同源
  const creationMode = useWorkflowStore((s) => s.creationMode);
  const overDialogueShots = useMemo(() => {
    const checks = checkShotDialogueTiming(
      (episode.shots || []) as any,
      (characters || []).map((c: any) => c?.name).filter(Boolean),
    );
    return checks.filter((c) => c.over);
  }, [episode.shots, characters]);
  // 片段级体检：整个片段的对白装不装得进一个 15 秒片段（超了 ⇒ 这一拍需要拆成几个片段）
  const episodeCapacity = useMemo(
    () =>
      checkEpisodeDialogueCapacity(
        (episode.shots || []) as any,
        (characters || []).map((c: any) => c?.name).filter(Boolean),
        getEpisodeDialogueMaxChars(creationMode),
      ),
    [episode.shots, characters, creationMode],
  );
  const [deriving, setDeriving] = useState(false);
  const handleDerive = async () => {
    setDeriving(true);
    try {
      const result = await deriveEpisodeFromVideo(episode.id);
      if (result) message.success('已在该片段后插入衍生片段');
    } catch (e: any) {
      console.error('[handleDerive] 片段衍生失败:', e);
      message.error(e?.message || '片段衍生失败');
    } finally {
      setDeriving(false);
    }
  };

  // 当前显示视频自身的分辨率（用于右上角徽标，如 "480p 最新"）。
  // 可信优先级：视频文件真实尺寸(intrinsic) > 历史快照记录 > 规范 URL 解析 > 片段当前设置。
  // 快照 resolution 与 URL 命名规范均为 2026-11-01 才引入，更早生成的视频两者皆空，
  // 若回退到「片段当前设置」会把历史上 480p 的视频错标成现在选中的 720p——
  // 因此一旦 <video> 元数据加载完成，一律以文件真实高度为准（旧数据免迁移）。
  const storedVideoResolution = useMemo(() => {
    const item = allVideos[currentVideoIndex];
    if (!item) return undefined;
    const raw = item.resolution ?? parseVideoNamingFromUrl(item.url)?.resolution ?? episode.videoResolution ?? undefined;
    // 展示口径统一（'4k' → '4K'），与下拉选项、像素反推的写法保持一致
    return resolutionDisplayLabel(raw);
  }, [allVideos, currentVideoIndex, episode.videoResolution]);

  // <video> 元数据加载出的真实尺寸（与 URL 成对存放：切换视频时若新视频元数据
  // 尚未加载，旧值因 url 不匹配自动失效，不存在残留窗口，无需额外清空 effect）
  const [intrinsic, setIntrinsic] = useState<{ url: string; width: number; height: number } | null>(null);
  const intrinsicWidth = intrinsic && intrinsic.url === currentVideo?.url ? intrinsic.width : null;
  const intrinsicHeight = intrinsic && intrinsic.url === currentVideo?.url ? intrinsic.height : null;

  // 当前模型可选档位(如 ['480p','720p']):像素反推分辨率时只在可选档位内匹配,
  // 避免把旧代码产出的画幅表默认尺寸(544×960)标成用户从未选过的 540p
  const allowedResolutionLevels = useMemo(
    () =>
      resolutionOptions
        .map((o) => resolutionOptionLevel(o.value))
        // 未在候选表层级集合里的档位(如图片链路的 '1k'/'2k')直接丢弃,
        // 否则 allowedLevels 会指向不存在的层级 → 候选池为空 → 徽标函数崩溃
        .filter((n) => Number.isFinite(n) && n > 0 && isKnownResolutionLevel(n)),
    [resolutionOptions],
  );

  const currentVideoResolution = useMemo(() => {
    if (intrinsicWidth && intrinsicHeight) return formatVideoResolutionLabel(intrinsicWidth, intrinsicHeight, allowedResolutionLevels);
    return storedVideoResolution;
  }, [intrinsicWidth, intrinsicHeight, allowedResolutionLevels, storedVideoResolution]);

  // 检查 taskQueueStore 中是否有同一片段的活跃视频任务
  const hasRunningTask = useTaskQueueStore((state) =>
    state.tasks.some((t) =>
      t.type === 'episode-video' &&
      (t.metadata?.episodeId === episode.id || t.metadata?.subId === episode.id) &&
      (t.status === 'running' || t.status === 'polling'),
    ),
  );

  // 该片段当前视频任务的并发队列信息（排队位置/预估耗时，来自后端 VariantConcurrencyGuard）
  const queue = useTaskQueueStore((state) => {
    const t = state.tasks.find(
      (t) =>
        t.type === 'episode-video' &&
        (t.metadata?.episodeId === episode.id || t.metadata?.subId === episode.id) &&
        (t.status === 'running' || t.status === 'polling'),
    );
    return t?.metadata?.queue as {
      state?: 'running' | 'queued' | 'unknown';
      position?: number;
      waitingCount?: number;
      max?: number;
      etaSeconds?: number;
    } | undefined;
  });
  const isQueued = queue?.state === 'queued';

  // 失败状态：videoTaskStatus 为 failed
  const isFailed = episode.videoTaskStatus === 'failed';
  // 中断/超时状态：有 videoTaskId 但没有 videoUrl 且不在生成中，也不是失败
  const isInterrupted = !!episode.videoTaskId && !episode.generatedVideoUrl && !episode.isGenerating && !isFailed;
  const isTimeout = episode.videoTaskStatus === 'timeout';
  const needsRetry = isFailed || isInterrupted || isTimeout;

  // 生成按钮点击处理
  const handleGenerateClick = () => {

    if (isInterrupted || isTimeout) {
      // 中断/超时：继续轮询
      handleRetryGenerate();
    } else {
      // 未生成、已生成或失败：重新生成
      handleGenerate();
    }
  };

  // 取消视频生成（二次确认）：未提交的移出批量队列，已提交的停止轮询并清除任务状态
  const handleCancelGenerate = () => {
    const submitted = !!episode.videoTaskId;
    Modal.confirm({
      title: '取消视频生成',
      content: submitted
        ? '任务已提交，取消后将停止等待结果（远端任务仍在后台运行，可能产生计费）。确认取消？'
        : '任务尚未提交到模型，确认取消后将从批量队列中移除该片段。',
      okText: '确认取消',
      okButtonProps: { danger: true },
      cancelText: '继续生成',
      onOk: () => {
        useWorkflowStore.getState().cancelEpisodeVideo(episode.id);
        message.info('已取消该片段的视频生成');
      },
    });
  };

  // 确定按钮文案
  const buttonText = episode.isGenerating
    ? '生成中...'
    : needsRetry
      ? '重试'
      : episode.generatedVideoUrl
        ? '重新生成'
        : '生成视频';

  return (
    <div className="w-full lg:w-80 xl:w-96 flex-shrink-0 flex flex-col gap-3">
      {/* 视频预览区 */}
      <div className={`${aspectRatioClass} rounded-lg bg-bg-tertiary overflow-hidden relative`}>
        {episode.isGenerating ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-bg-tertiary/90">
            <Spin size="large" />
            <p className="mt-4 text-text-secondary">
              {isQueued && queue?.position
                ? `排队中（第 ${queue.position} 位·共 ${queue.waitingCount ?? 0} 个）`
                : '正在生成视频...'}
            </p>
            {/* 进度条 */}
            <div className="w-48 mt-3">
              <div className="h-2 bg-bg-secondary rounded-full overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-accent-primary to-accent-secondary transition-all duration-500"
                  style={{ width: `${episode.videoGenerationProgress || 0}%` }}
                />
              </div>
              <p className="text-xs text-text-muted mt-2 text-center">
                {Math.round(episode.videoGenerationProgress || 0)}%
              </p>
            </div>
            <p className="text-xs text-text-muted mt-2">
              {isQueued && queue?.etaSeconds
                ? `预计还需约 ${queue.etaSeconds} 秒`
                : '预计需要 2-3 分钟'}
            </p>
          </div>
        ) : currentVideo ? (
          <div className="w-full h-full relative group">
            {/* 视频播放器 */}
            <video
              key={currentVideo.url}
              src={currentVideo.url}
              controls
              className="w-full h-full object-contain"
              poster=""
              onLoadedMetadata={(e) => {
                const w = e.currentTarget.videoWidth;
                const h = e.currentTarget.videoHeight;
                if (!w || !h) return;
                setIntrinsic({ url: currentVideo.url, width: w, height: h });
                const actual = formatVideoResolutionLabel(w, h, allowedResolutionLevels);
                console.log(
                  `[EpisodeCard] 分辨率徽标 actual=${actual} (${w}x${h}) stored=${storedVideoResolution ?? '(无)'} url=${currentVideo.url.split('/').pop()}`,
                );
              }}
            />
            {/* 历史视频切换按钮 */}
            {allVideos.length > 1 && (
              <>
                <button
                  onClick={handlePrevVideo}
                  className="absolute left-2 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full bg-black/50 hover:bg-black/70 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                  title="上一个视频"
                >
                  <ChevronLeft size={20} />
                </button>
                <button
                  onClick={handleNextVideo}
                  className="absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full bg-black/50 hover:bg-black/70 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                  title="下一个视频"
                >
                  <ChevronRight size={20} />
                </button>
              </>
            )}
            {/* 视频计数器 */}
            {allVideos.length > 1 && (
              <div className="absolute top-2 left-2 bg-black/60 text-white text-xs px-2 py-1 rounded-full">
                {currentVideoIndex + 1} / {allVideos.length}
              </div>
            )}
            {/* 完成标记（前置当前视频分辨率，如 "480p 最新"） */}
            <div className="absolute top-2 right-2 bg-accent-success text-white text-xs px-2 py-1 rounded-full flex items-center gap-1">
              <CheckCircle2 size={12} />
              {currentVideoResolution ? `${currentVideoResolution} ` : ''}{currentVideoIndex === 0 ? '最新' : '历史'}
            </div>
            {/* 生成方式标记 */}
            {currentVideo.generationMode && (
              <div className="absolute bottom-2 left-2 bg-bg-secondary/80 text-text-secondary text-xs px-2 py-1 rounded-full">
                {currentVideo.generationMode === 'first_last_frame' ? '首尾帧' : '全能参考'}
              </div>
            )}
          </div>
        ) : isFailed && episode.videoTaskError ? (
          <div className="w-full h-full flex flex-col items-center justify-center bg-red-500/10 p-4 text-center">
            <XCircle size={40} className="text-red-400 mb-2 flex-shrink-0" />
            <p className="text-sm text-red-400 font-medium mb-1">视频生成失败</p>
            <p className="text-xs text-red-400/80 break-all line-clamp-4 overflow-hidden">{episode.videoTaskError}</p>
          </div>
        ) : (
          <div className="w-full h-full flex items-center justify-center">
            <div className="text-center text-text-muted">
              <Video size={48} className="mx-auto mb-2 opacity-50" />
              <p className="text-sm">视频预览区</p>
              <p className="text-xs text-text-secondary mt-1">生成后将在此预览</p>
            </div>
          </div>
        )}
      </div>

      {/* 模型选择和生成按钮 */}
      <div className="space-y-3">
        {/* 视频时长(只读):口径 = 本片段所有分镜时长之和,与提交侧一致(2026-11-12)。
            旧实现这里是 UI 滑块(默认 5s),与片段内容(10~15s)不匹配 → 视频模型必须把整段
            内容压进 5s,动作/微表情等细节被整体丢弃(实测);首尾帧取自本片段首/末镜,
            片段本就该整段演完。要改时长请改分镜时长。 */}
        <div className="flex flex-col gap-2 bg-bg-tertiary/50 rounded-lg p-3 border border-border/50">
          <div className="flex items-center gap-3 max-md:flex-wrap">
            <span className="text-xs text-text-secondary whitespace-nowrap">视频时长:</span>
            <span className="text-sm font-medium text-text-primary">{effectiveDuration} 秒</span>
            <Tooltip title="视频时长 = 本片段所有分镜的时长之和(参考模式与首尾帧模式同口径)。想改时长请改分镜时长。">
              <span className="text-[10px] text-text-muted underline decoration-dotted cursor-help">口径说明</span>
            </Tooltip>
            {durationConfig && (
              <span className="text-xs text-text-muted">
                模型支持范围: {durationConfig.min}-{durationConfig.max}秒
              </span>
            )}
          </div>
          {shotTotalDuration > (durationConfig?.max ?? 15) && (
            <div className="flex items-start gap-1.5 text-[11px] text-amber-500">
              <AlertTriangle size={12} className="flex-shrink-0 mt-0.5" />
              <span>
                分镜时长之和 {shotTotalDuration} 秒 超过模型上限 {durationConfig?.max} 秒,已按上限截断,尾部镜头可能被裁掉
              </span>
            </div>
          )}
          {overDialogueShots.length > 0 && (
            <div className="flex items-start gap-1.5 text-[11px] text-amber-500">
              <AlertTriangle size={12} className="flex-shrink-0 mt-0.5" />
              <span>
                {overDialogueShots.length} 个分镜的台词装不进时长（{overDialogueShots
                  .slice(0, 3)
                  .map((c) => `镜${c.index} ${c.chars}字/${c.duration}s`)
                  .join('、')}
                {overDialogueShots.length > 3 ? ' 等' : ''}）——成片会出现加速念白，请拆分该节拍或精简对白
              </span>
            </div>
          )}
          {episodeCapacity.over && (
            <div className="flex items-start gap-1.5 text-[11px] text-amber-500">
              <AlertTriangle size={12} className="flex-shrink-0 mt-0.5" />
              <span>
                本片段对白共 {episodeCapacity.chars} 字，超过单个 15 秒片段的 {episodeCapacity.maxChars} 字上限 —— 这一拍需要拆成 {episodeCapacity.needEpisodes} 个片段才装得下，不拆会念经
              </span>
            </div>
          )}
        </div>

        {/* 分辨率 + 视频模型 + 积分（无文字标签） */}
        <div className="flex items-center gap-2 mb-2 max-md:flex-wrap">
          <Radio.Group
            value={resolutionOptions.some((o) => o.value === (episode.videoResolution || '480p'))
              ? episode.videoResolution || '480p'
              : resolutionOptions[0].value}
            onChange={(e) => syncVideoSettingsToAllEpisodes(() => ({ videoResolution: e.target.value }))}
            size="small"
            disabled={episode.isGenerating}
          >
            {resolutionOptions.map((o) => (
              <Radio.Button key={o.value} value={o.value}>{o.label}</Radio.Button>
            ))}
          </Radio.Group>
          <Select
            value={effectiveModelId}
            onChange={handleVideoModelChange}
            options={filteredVideoModels.map((m) => ({
              value: m.id,
              label: (
                <Tooltip title={m.description}>
                  <span className="text-xs">{m.name}</span>
                </Tooltip>
              ),
              disabled: m.disabled,
            }))}
            size="middle"
            disabled={episode.isGenerating}
            popupMatchSelectWidth={false}
          />
          <ModelPriceTag
            model={videoModels.find((m) => m.id === effectiveModelId)}
            duration={effectiveDuration}
            resolution={episode.videoResolution}
          />
        </div>

        {/* 失败原因提示 */}
        {isFailed && episode.videoTaskError && (
          <div className="flex items-start gap-2 text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">
            <XCircle size={14} className="flex-shrink-0 mt-0.5" />
            <span className="break-all">{episode.videoTaskError}</span>
          </div>
        )}

        {/* 生成按钮 */}
        <div className="flex items-center gap-3 max-md:flex-wrap">
          <Button
            type="primary"
            size="large"
            onClick={handleGenerateClick}
            loading={episode.isGenerating}
            icon={needsRetry ? <Play size={18} /> : undefined}
            disabled={episode.isGenerating || (hasRunningTask && !needsRetry)}
            className={`flex-shrink-0 ${
              needsRetry
                ? isFailed
                  ? 'bg-red-500 border-red-500 hover:bg-red-600'
                  : 'bg-yellow-500 border-yellow-500 hover:bg-yellow-600'
                : episode.generatedVideoUrl
                  ? 'bg-accent-success border-accent-success'
                  : 'bg-gradient-to-r from-accent-primary to-accent-secondary border-0'
            }`}
          >
            {buttonText}
          </Button>
          {/* 生成中：取消按钮（二次确认。未提交的移出批量队列；已提交的停止轮询、清除任务状态） */}
          {episode.isGenerating && (
            <Button
              size="large"
              danger
              icon={<Ban size={16} />}
              onClick={handleCancelGenerate}
              className="flex-shrink-0"
            >
              取消
            </Button>
          )}
          {/* 片段衍生：已生成视频时可一键衍生（截尾帧→插入新片段） */}
          {!!episode.generatedVideoUrl && !episode.isGenerating && (
            <Button
              size="large"
              icon={<GitBranch size={16} />}
              loading={deriving}
              onClick={handleDerive}
              className="flex-shrink-0"
            >
              片段衍生
            </Button>
          )}
          {(isInterrupted || isTimeout) && (
            <Tooltip title="视频生成任务已提交，点击重试可恢复轮询">
              <AlertTriangle size={16} className="text-yellow-500" />
            </Tooltip>
          )}
          {isFailed && (
            <Tooltip title="视频生成失败，点击重试重新生成">
              <XCircle size={16} className="text-red-500" />
            </Tooltip>
          )}
        </div>

        {/* 生成按钮下方：排队状态提醒（仅排队中显示） */}
        {episode.isGenerating && isQueued && queue?.position ? (
          <div className="flex items-center gap-1.5 text-xs text-amber-500 bg-amber-500/10 border border-amber-500/20 rounded-lg px-3 py-1.5">
            <Clock size={12} className="flex-shrink-0" />
            <span>
              排队中（第 {queue.position} 位·共 {queue.waitingCount ?? 0} 个）
              {queue?.etaSeconds ? ` · 预计还需约 ${queue.etaSeconds} 秒` : ''}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
};
