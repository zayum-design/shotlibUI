import { useState, useMemo, useEffect } from 'react';
import { Drawer, Button, Card, Tag, Empty, Image, Popconfirm } from 'antd';
import { motion } from 'framer-motion';
import {
  X,
  Clock,
  Calendar,
  Loader2,
  CheckCircle,
  CheckCircle2,
  AlertCircle,
  FileText,
  Image as ImageIcon,
  Video,
  ListTodo,
  Music,
  Download,
  RefreshCw,
  Square,
  SkipForward,
} from 'lucide-react';
import { useTaskQueueStore, loadBackendTasks, type TaskEntry, type TaskType, type TaskStatus } from '../../stores/taskQueueStore';
import { message } from '../../utils/message';
import { parseVisualPromptToText } from './visualPromptEditorUtils';
import { RemoteIdChip } from './RemoteIdChip';
import { ErrorDetailLink } from './ErrorDetailLink';
import { loggedFetch } from '../../config/api';

const taskStatusColors: Record<TaskStatus, string> = {
  pending: 'default',
  running: 'processing',
  polling: 'blue',
  completed: 'success',
  failed: 'error',
  cancelled: 'default',
};

const taskStatusLabels: Record<TaskStatus, string> = {
  pending: '等待中',
  running: '执行中',
  polling: '生成中…',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

const taskTypeLabels: Record<string, string> = {
  'script-generate': '剧本生成',
  'script-parse': '剧本解析',
  'character-avatar': '角色头像',
  'character-views': '角色多视图',
  'character-fullbody': '角色全身图',
  'character-portrait': '角色形象照',
  'character-expand': '角色扩图',
  'scene-image': '场景图像',
  'prop-image': '道具图像',
  'episode-generate': '片段生成',
  'episode-video': '片段视频',
  'episode-compose': '整集合成',
  'minimaxh3-ir': 'IR提示词优化',
  'first-frame': '首帧生成',
  'last-frame': '尾帧生成',
  'frame-expand': '首帧/尾帧扩图',
  'shot-reference': '分镜参考图',
  'shot-generation': '分镜生成',
  'music-generate': '音乐生成',
  'music-prompt-generate': '音乐提示词生成',
  'lyrics-generate': '歌词生成',
  'mv2-script': 'MV2剧本',
  'mv2-asset-prompts': 'MV2资产提示词',
  'mv2-analyze-lyrics': 'MV2歌词分析',
  'mv2-avatar': 'MV2头像',
  'mv2-portrait': 'MV2形象照',
  'mv2-views': 'MV2多视图',
  'mv2-scene': 'MV2场景',
  'mv2-shot': 'MV2分镜图',
  'mv2-video': 'MV2视频',
  'voice-design': '音色设计',
  'canvas-image': '画布图片',
  'canvas-text': '画布文本',
  'canvas-video': '画布视频',
  'canvas-audio': '画布音频',
};

/** 根据任务类型推导媒体类别 */
function getTaskMediaType(type: TaskType): 'text' | 'image' | 'video' | 'audio' {
  if (type.includes('video')) return 'video';
  // 整集合成：产物是视频（类型名不含 video，需显式归类到视频筛选）
  if (type === 'episode-compose') return 'video';
  if (type.includes('voice') || type.includes('audio')) return 'audio';
  if (
    type.includes('avatar') ||
    type.includes('scene') ||
    type.includes('frame') ||
    type.includes('shot') ||
    type.includes('portrait') ||
    type.includes('views') ||
    type.includes('fullbody') ||
    type.includes('expand') ||
    type.includes('image')
  ) {
    return 'image';
  }
  return 'text';
}

const formatTime = (timestamp: number): string => {
  const date = new Date(timestamp);
  return `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`;
};

const formatDate = (timestamp: number): string => {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${(date.getMonth() + 1).toString().padStart(2, '0')}-${date.getDate().toString().padStart(2, '0')}`;
};

/** 耗时格式化：毫秒 → 「X 分 Y 秒」/「X 秒」 */
const formatDuration = (ms: number): string => {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`;
};

/** 截断文本到指定长度 */
function truncateText(text: string, maxLen = 200): string {
  if (!text || text.length <= maxLen) return text || '';
  return text.slice(0, maxLen) + '...';
}

/**
 * 从 ComfyUI 超时错误消息里解析 promptId。
 * 适配器超时格式：`ComfyUI 图片任务超时(N 分钟): {promptId}`；
 * 轮询拿到的 failedReason 即该消息原文。解析不到返回 undefined。
 */
function extractComfyPromptId(error: string | undefined): string | undefined {
  if (!error) return undefined;
  const m = error.match(/ComfyUI 图片任务超时\([\d.]+ 分钟\):\s*([A-Za-z0-9_-]+)/);
  return m?.[1];
}

/** 从 result 中提取可展示的内容 */
function extractResultContent(result: unknown): {
  kind: 'image' | 'video' | 'audio' | 'text' | 'none';
  urls?: string[];
  text?: string;
} {
  if (!result || typeof result !== 'object') return { kind: 'none' };
  const r = result as Record<string, unknown>;

  // 后端存储的通用资源地址（优先检查）
  if (Array.isArray(r._resourceUrls) && r._resourceUrls.length > 0) {
    const urls = r._resourceUrls as string[];
    const first = urls[0];
    if (first?.match(/\.(mp4|mov|avi|webm)$/i)) {
      return { kind: 'video', urls };
    }
    if (first?.match(/\.(mp3|wav|aac|ogg|m4a)$/i)) {
      return { kind: 'audio', urls };
    }
    return { kind: 'image', urls };
  }

  // 图片
  if (Array.isArray(r.portraitImages) && r.portraitImages.length > 0) {
    return { kind: 'image', urls: (r.portraitImages as any[]).map((img) => img.imageUrl || img).filter(Boolean) as string[] };
  }
  if (Array.isArray(r.imageUrls) && r.imageUrls.length > 0) {
    return { kind: 'image', urls: r.imageUrls as string[] };
  }
  if (typeof r.imageUrl === 'string' && r.imageUrl) {
    return { kind: 'image', urls: [r.imageUrl] };
  }
  if (typeof r.url === 'string' && r.url && (r.url.endsWith('.png') || r.url.endsWith('.jpg') || r.url.endsWith('.jpeg') || r.url.endsWith('.webp'))) {
    return { kind: 'image', urls: [r.url] };
  }

  // 视频
  if (Array.isArray(r.videoUrls) && r.videoUrls.length > 0) {
    return { kind: 'video', urls: r.videoUrls as string[] };
  }
  if (typeof r.videoUrl === 'string' && r.videoUrl) {
    return { kind: 'video', urls: [r.videoUrl] };
  }

  // 音频
  if (Array.isArray(r.audioUrls) && r.audioUrls.length > 0) {
    return { kind: 'audio', urls: r.audioUrls as string[] };
  }
  if (typeof r.audioUrl === 'string' && r.audioUrl) {
    return { kind: 'audio', urls: [r.audioUrl] };
  }

  // 文本
  if (typeof r.script === 'string' && r.script) {
    return { kind: 'text', text: r.script };
  }
  if (typeof r.text === 'string' && r.text) {
    return { kind: 'text', text: r.text };
  }
  if (typeof r.content === 'string' && r.content) {
    return { kind: 'text', text: r.content };
  }
  if (typeof r.dialogue === 'string' && r.dialogue) {
    return { kind: 'text', text: r.dialogue };
  }

  return { kind: 'none' };
}

// ==================== 任务卡片 ====================

/** 远程任务 ID 展示：截断显示 + 悬停看完整 ID + 点击复制 */
interface TaskCardProps {
  task: TaskEntry;
}

const TaskCard: React.FC<TaskCardProps> = ({ task }) => {
  const { removeTask, retryVideoTaskHandler, retryIrTaskHandler, retryImageTaskHandler, skipVideoTaskHandler, cancelTask, completeTask, modelNameMap } = useTaskQueueStore();
  // 模型标签:优先显示注册短名(如「参考生视频 优化版」)，未注册回退原始 id
  const modelLabel = task.modelVariant ? (modelNameMap[task.modelVariant] ?? task.modelVariant) : null;
  // 视频任务展示提交时锁定的分辨率快照;旧任务无该元数据时不拿当前页面设置回填
  const videoResolution = task.type.includes('video') && typeof task.metadata?.resolution === 'string'
    ? task.metadata.resolution.trim()
    : '';
  const [isRetrying, setIsRetrying] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const isActive = task.status === 'pending' || task.status === 'running' || task.status === 'polling';
  const resultContent = task.status === 'completed' ? extractResultContent(task.result) : { kind: 'none' as const };

  /** IR 优化条目:详情入口已移至分镜设定页「增加分镜」左侧「IR 优化详情」按钮(2026-10-30) */

  // 并发队列信息（来自后端 VariantConcurrencyGuard，仅在排队/生成阶段存在）
  const q = task.metadata?.queue as {
    state?: 'running' | 'queued' | 'unknown';
    position?: number;
    waitingCount?: number;
    max?: number;
    etaSeconds?: number;
  } | undefined;
  const isQueued = q?.state === 'queued';
  const isGenerating = q?.state === 'running';
  // Bull job 状态（轮询写入 metadata.jobState）：waiting/delayed=等处理器(排队)，
  // active=handler 执行中。结合是否已拿到远端 taskId 区分三段状态 —— fixes-20261021-04
  const jobState = task.metadata?.jobState as string | undefined;
  const hasRemoteTaskId = Boolean(task.metadata?.videoTaskId);
  const isBullWaiting = jobState === 'waiting' || jobState === 'delayed';
  const isPreSubmit = jobState === 'active' && !hasRemoteTaskId;
  const queueLabel: string | null = isQueued && q?.position
    ? `排队中（第${q.position}位·共${q.waitingCount ?? 0}个）`
    : isQueued || isBullWaiting
      ? '排队中'
      : isPreSubmit
        ? '提交中…'
        : isGenerating || hasRemoteTaskId
          ? '生成中…'
          : null;
  const queueColor: string | null = isQueued || isBullWaiting
    ? 'warning'
    : queueLabel
      ? 'processing'
      : null;

  // IR 优化条目来源标记(2026-11-06):区分「手动重新优化 / 批量预热 / 复用已有结果」。
  // 背景——同名「IR优化: 片段N」条目曾同时来自这两条路径,面板上无法分辨,
  // 用户会误以为「刚优化完又被优化了一次」(实测参数变更时确实真实重复调用了 MiniMax)。
  const irSourceTag: { label: string; color: string; title: string } | null =
    task.type !== 'minimaxh3-ir'
      ? null
      : task.metadata?.irCached === true
        ? {
            label: '复用已有结果',
            color: 'green',
            title: '后端缓存命中,本次未重复调用 IR 模型(零计费)',
          }
        : task.metadata?.irSource === 'manual'
          ? {
              label: '手动重新优化',
              color: 'orange',
              title: '由片段「IR 优化详情」弹窗的「重新 IR 优化」按钮发起(强制重跑)',
            }
          : task.metadata?.irSource === 'prewarm'
            ? {
                label: '批量预热',
                color: 'cyan',
                title: '由「批量生成视频」触发的 IR 预热(入参与上一轮不同才会真正重跑)',
              }
            : null;

  // 仅「未提交模型」的任务可取消：pending（未开始）或并发守卫排队中（queued）
  const canCancel = task.status === 'pending' || isQueued;

  const handleCancel = async () => {
    if (isCancelling) return;
    setIsCancelling(true);
    try {
      const result = await cancelTask(task.id);
      if (!result.success) {
        message.warning(result.message);
        return;
      }
      message.success(result.message);
      // drama 片段视频任务：复位卡片的生成中状态，避免取消后按钮一直 loading
      const episodeId = task.metadata?.episodeId as string | undefined;
      if (episodeId) {
        try {
          const { useWorkflowStore } = await import(
            '@/modules/create/drama/workflow/stores/workflowStore'
          );
          useWorkflowStore.getState().updateEpisode(episodeId, {
            isGenerating: false,
            videoGenerationProgress: 0,
            videoTaskStatus: undefined,
          });
        } catch {
          // 非 drama 上下文或 store 未加载时忽略
        }
      }
    } finally {
      setIsCancelling(false);
    }
  };

  const canRetryVideo =
    task.status === 'failed' &&
    task.type.includes('video') &&
    retryVideoTaskHandler &&
    !!(
      task.metadata?.subId ||
      task.metadata?.jobId ||
      task.metadata?.videoJobId ||
      task.metadata?.videoTaskId
    );

  /** IR 优化失败条目：handler 由短剧工作流注册（未注册=当前不在短剧上下文，不显示） */
  const canRetryIr =
    task.status === 'failed' &&
    task.type === 'minimaxh3-ir' &&
    !!retryIrTaskHandler &&
    !!task.metadata?.episodeId;

  /**
   * 跳过按钮：仅批量生成队列 running 中的视频条目。归属校验不能在这里做
   * （isEpisodeInRunningBatchQueue 依赖 workflowStore，动态 import 是 async），
   * 交给 handler 内部判断；handler 未注册（非短剧上下文）时不显示。
   */
  const canSkip =
    (task.status === 'running' || task.status === 'polling') &&
    task.type === 'episode-video' &&
    !!skipVideoTaskHandler &&
    !!task.metadata?.episodeId;

  // ComfyUI 图片任务超时重试。两类入口：
  // 1) error 里直接带 promptId（适配器超时消息）→ 直接查 ComfyUI history 取产物
  // 2) metadata.jobId（pollJobStatus 轮询开始时写回）→ 先反查 Bull 任务：
  //    已完成→取结果；已失败→从 failedReason 解析 promptId 再取产物；
  //    仍在跑→提示稍后再试（前端轮询超时≠服务器停止生成）
  const comfyPromptId = extractComfyPromptId(task.error);
  const jobId = task.metadata?.jobId as string | undefined;
  const canRetryComfyImage = task.status === 'failed' && !!(comfyPromptId || jobId);

  /**
   * 图片任务「重试」(三级降级,见 workflowStore.imageResume):
   * 凭 Bull jobId 取回/续等并写回 store(不重复计费),记录缺失才重新提交。
   * handler 由短剧工作流注册(未注册=不在短剧上下文,回退 canRetryComfyImage 的取回通道)。
   */
  const isImageTaskType =
    task.type === 'prop-image' ||
    task.type === 'scene-image' ||
    task.type.startsWith('character-');
  const canRetryImage =
    task.status === 'failed' && isImageTaskType && !!retryImageTaskHandler;

  /** 图片任务重试:优先走带 store 写回的 handler */
  const handleRetryImage = async () => {
    if (!retryImageTaskHandler || isRetrying) return;
    setIsRetrying(true);
    try {
      await retryImageTaskHandler(task);
    } finally {
      setIsRetrying(false);
    }
  };

  /** 远程任务 ID：已提交模型执行的任务展示（ComfyUI prompt_id / 厂商 taskId） */
  const remoteTaskId = task.metadata?.videoTaskId as string | undefined;
  /** Bull 队列任务 ID（后端异步任务；视频任务拿到远端 taskId 前的队列标识） */
  const bullJobId = (task.metadata?.videoJobId || task.metadata?.jobId) as string | undefined;

  /** 从 Bull job 结果数据里收集图片 URL（各生成接口字段名不一） */
  const collectImageUrls = (data: unknown): string[] => {
    if (!data || typeof data !== 'object') return [];
    const d = data as Record<string, unknown>;
    const candidates = [d.images, d.imageUrls, d.avatarUrls, d.portraitUrls, d.fullBodyUrls, d.sceneImageUrls, d.propImageUrls];
    for (const c of candidates) {
      if (Array.isArray(c) && c.length > 0 && typeof c[0] === 'string') return c as string[];
    }
    for (const key of ['imageUrl', 'url']) {
      if (typeof d[key] === 'string' && d[key]) return [d[key] as string];
    }
    return [];
  };

  /** 用 promptId 查 ComfyUI history 取回产物并按成功结算；返回是否已处理 */
  const recoverByPromptId = async (promptId: string): Promise<boolean> => {
    const resp = await loggedFetch('/api/creator/queue/comfyui-recover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ promptId }),
      // 产物需经资产代理转存(内网 /view → 公网 URL)，大图转存可能超默认 180s
      timeout: 300000,
      source: 'api-request',
    });
    // 全局响应拦截器包装为 {code,message,data:{success,data}}，需解包两层
    const body = await resp.json().catch(() => ({}));
    const json = body?.data ?? {};
    if (!resp.ok || !json?.success) {
      // RUNNING：服务器尚未完成，保留失败态供下次再试
      message.warning(json?.message || body?.message || '取回失败，请稍后重试');
      return true;
    }
    const urls = (json.data?.urls || []) as string[];
    if (urls.length === 0) {
      message.warning('任务产物为空，请重新生成');
      return true;
    }
    completeTask(task.id, { imageUrls: urls });
    message.success('已取回生成图片');
    return true;
  };

  const handleRetryComfyImage = async () => {
    if (isRetrying) return;
    setIsRetrying(true);
    try {
      // 入口 1：error 自带 promptId
      if (comfyPromptId) {
        await recoverByPromptId(comfyPromptId);
        return;
      }
      // 入口 2：反查 Bull 任务
      if (!jobId) {
        message.warning('该任务缺少任务标识，无法重试');
        return;
      }
      const resp = await loggedFetch(`/api/creator/queue/job/${jobId}`, {
        source: 'api-request',
      });
      // 全局响应拦截器包装为 {code,message,data:{success,data}}，需解包两层
      const body = await resp.json().catch(() => ({}));
      const json = body?.data ?? {};
      if (!resp.ok || !json?.success) {
        // 任务已被队列清理(removeOnComplete 上限)：error 里也没有 promptId 时无能为力
        message.warning('任务记录已被清理，请重新生成');
        return;
      }
      const job = json.data;
      if (job.state === 'completed') {
        const data = job.result?.data;
        const urls = collectImageUrls(data);
        if (urls.length > 0) {
          completeTask(task.id, { imageUrls: urls });
          message.success('任务已完成，已取回图片');
        } else {
          // 结果结构无法解析出图片：原样结算，抽屉结果区兜底展示
          completeTask(task.id, data ?? {});
          message.success('任务已完成');
        }
        return;
      }
      if (job.state === 'failed') {
        const pid = extractComfyPromptId(job.failedReason);
        if (pid) {
          await recoverByPromptId(pid);
        } else {
          message.warning(`任务已失败：${job.failedReason || '未知原因'}`);
        }
        return;
      }
      // active / waiting / delayed：服务器仍在生成（前端超时≠停止）
      message.info('任务仍在生成中，请稍后再点重试');
    } catch {
      message.error('网络错误，请稍后重试');
    } finally {
      setIsRetrying(false);
    }
  };

  const handleRetry = async () => {
    if (!retryVideoTaskHandler || isRetrying) return;
    setIsRetrying(true);
    try {
      await retryVideoTaskHandler(task);
    } finally {
      setIsRetrying(false);
    }
  };

  /** H3 Context-IR 失败条目的重试：由短剧工作流注册的 handler 重新发起优化 */
  const handleRetryIr = async () => {
    if (!retryIrTaskHandler || isRetrying) return;
    setIsRetrying(true);
    try {
      await retryIrTaskHandler(task);
    } finally {
      setIsRetrying(false);
    }
  };

  /**
   * 批量生成队列「跳过」：handler 内部复用 cancelEpisodeVideo（停轮询+尽力取消远端），
   * 队列收到「已手动取消」即继续下一任务。归属校验（是否 running 批量队列）在 handler 内做。
   */
  const handleSkip = async () => {
    if (!skipVideoTaskHandler || isCancelling) return;
    setIsCancelling(true);
    try {
      await skipVideoTaskHandler(task);
    } finally {
      setIsCancelling(false);
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 5 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2 }}
    >
      <Card className="bg-bg-secondary border-border mb-3 hover:border-border-active transition-all">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-3 flex-1 min-w-0">
            {/* 状态图标 */}
            <div
              className={`w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0 ${
                isQueued
                  ? 'bg-orange-500/20 text-orange-500'
                  : isActive
                    ? 'bg-accent-primary/20 text-accent-primary'
                    : task.status === 'completed'
                      ? 'bg-green-500/20 text-green-500'
                      : 'bg-red-500/20 text-red-500'
              }`}
            >
              {isActive ? (
                isQueued ? (
                  <Clock size={16} />
                ) : (
                  <Loader2 size={16} className="animate-spin" />
                )
              ) : task.status === 'completed' ? (
                <CheckCircle size={16} />
              ) : (
                <AlertCircle size={16} />
              )}
            </div>

            <div className="flex-1 min-w-0">
              {/* 名称 + 标签 */}
              <div className="flex items-center gap-2 mb-1 flex-wrap">
                <span
                  className="text-sm font-medium text-text-primary truncate min-w-0 max-w-full"
                >
                  {task.name}
                </span>
                <Tag color={queueColor ?? taskStatusColors[task.status]} className="text-xs px-1.5 py-0">
                  {queueLabel ?? taskStatusLabels[task.status]}
                </Tag>
                <Tag color="purple" className="text-xs px-1.5 py-0">
                  {taskTypeLabels[task.type] || task.type}
                </Tag>
                {/* IR 优化条目来源标记(2026-11-06):同名「IR优化」条目可能同时来自
                    手动「重新 IR 优化」与「批量生成视频」预热,面板上必须能一眼区分,
                    否则用户会误以为「刚优化完又被优化了一次」 */}
                {task.type === 'minimaxh3-ir' && irSourceTag && (
                  <Tag
                    color={irSourceTag.color}
                    className="text-xs px-1.5 py-0"
                    title={irSourceTag.title}
                  >
                    {irSourceTag.label}
                  </Tag>
                )}
                {modelLabel && (
                  <Tag
                    color="blue"
                    className="text-xs px-1.5 py-0"
                    title={`使用模型: ${task.modelVariant}${videoResolution ? ` · 分辨率: ${videoResolution}` : ''}`}
                  >
                    {modelLabel}{videoResolution ? ` · ${videoResolution}` : ''}
                  </Tag>
                )}
                {/* 接回既有任务（2026-11-18）：本次提交被后端防重 429 拒绝，
                    条目代表的是「接回的在途任务」，不是本次新发起的生成——
                    不加标记会让用户以为「重新生成」已成功（实际用的是上一轮产物）。 */}
                {task.metadata?.adoptedExistingTask === true && (
                  <Tag
                    color="orange"
                    className="text-xs px-1.5 py-0"
                    title="本次提交被后端防重拦截（该片段已有生成任务在运行），此条目接回的是既有任务，未发起新生成"
                  >
                    接回既有任务
                  </Tag>
                )}
              </div>

              {/* 时间 + 轮询次数/耗时 */}
              <div className="flex items-center gap-3 text-xs text-text-muted">
                <span className="flex items-center gap-1">
                  <Calendar size={11} />
                  {formatDate(task.createdAt)}
                </span>
                <span className="flex items-center gap-1">
                  <Clock size={11} />
                  {formatTime(task.createdAt)}
                </span>
                {/* 视频/IR 优化：轮询进行中显示已查询次数（结果到达后由下方结果区展示） */}
                {(task.type === 'episode-video' || task.type === 'minimaxh3-ir') &&
                  (task.status === 'polling' || task.status === 'running') &&
                  task.pollCount > 0 && (
                    <span className="flex items-center gap-1 text-accent-primary">
                      <RefreshCw size={11} />
                      已查询 {task.pollCount} 次
                    </span>
                  )}
                {/* 已完成：展示生成耗时（结果视频/图片在下方结果区） */}
                {task.status === 'completed' && task.updatedAt > task.createdAt && (
                  <span className="flex items-center gap-1 text-accent-success">
                    <CheckCircle2 size={11} />
                    耗时 {formatDuration(task.updatedAt - task.createdAt)}
                  </span>
                )}
                {/* 批量队列衍生片段等阶段提示（小字）：载入参考/截帧等准备阶段的实时进度 */}
                {(() => {
                  const stage = task.metadata?.stage as string | undefined;
                  return stage && (task.status === 'pending' || task.status === 'running') ? (
                    <span className="flex items-center gap-1 text-accent-primary">
                      <Loader2 size={11} className="animate-spin" />
                      {stage}
                    </span>
                  ) : null;
                })()}
                {isQueued && q?.etaSeconds ? (
                  <span className="flex items-center gap-1 text-orange-400">
                    <Clock size={11} />
                    预计还需约 {q.etaSeconds}s
                  </span>
                ) : null}
                {/* 已提交执行的任务：展示远程任务 ID（点击复制，供对照 ComfyUI/后端任务） */}
                {remoteTaskId && <RemoteIdChip label="任务" id={remoteTaskId} />}
                {bullJobId && <RemoteIdChip label="队列" id={bullJobId} />}
              </div>
            </div>
          </div>

          {canCancel && (
            <Button
              type="text"
              size="small"
              danger
              loading={isCancelling}
              icon={<Square size={13} />}
              className="flex-shrink-0"
              onClick={handleCancel}
              title="取消排队中的任务（未提交模型，不会计费）"
            >
              取消
            </Button>
          )}

          {canRetryImage ? (
            <Button
              type="text"
              size="small"
              loading={isRetrying}
              icon={<RefreshCw size={14} />}
              className="text-text-secondary hover:text-accent-primary flex-shrink-0"
              onClick={handleRetryImage}
              title="优先取回服务器端已生成的产物(不重复计费);记录缺失才重新提交"
            >
              重试
            </Button>
          ) : canRetryComfyImage ? (
            <Button
              type="text"
              size="small"
              loading={isRetrying}
              icon={<RefreshCw size={14} />}
              className="text-text-secondary hover:text-accent-primary flex-shrink-0"
              onClick={handleRetryComfyImage}
              title="重新查询 ComfyUI 服务器取回产物（任务可能已生成完成）"
            >
              重试
            </Button>
          ) : null}

          {canRetryVideo && (
            <Button
              type="text"
              size="small"
              loading={isRetrying}
              icon={<RefreshCw size={14} />}
              className="text-text-secondary hover:text-accent-primary flex-shrink-0"
              onClick={handleRetry}
              title="优先按原任务恢复轮询取结果（不产生新计费）；仅从未拿到任务标识时才重新提交"
            >
              重试
            </Button>
          )}

          {canRetryIr && (
            <Button
              type="text"
              size="small"
              loading={isRetrying}
              icon={<RefreshCw size={14} />}
              className="text-text-secondary hover:text-accent-primary flex-shrink-0"
              onClick={handleRetryIr}
              title="重新发起 H3 Context-IR 提示词优化"
            >
              重试
            </Button>
          )}

          {canSkip && (
            <Popconfirm
              title="跳过该片段？"
              description="跳过将取消该片段的远程生成并继续下一任务"
              okText="跳过"
              cancelText="取消"
              onConfirm={handleSkip}
            >
              <Button
                type="text"
                size="small"
                loading={isCancelling}
                icon={<SkipForward size={14} />}
                className="text-text-secondary hover:text-accent-primary flex-shrink-0"
                title="跳过：取消该片段的远程生成并继续下一任务"
              >
                跳过
              </Button>
            </Popconfirm>
          )}

          <Button
            type="text"
            size="small"
            icon={<X size={14} />}
            className="text-text-muted hover:text-text-primary flex-shrink-0"
            onClick={() => removeTask(task.id)}
          />
        </div>

        {/* 提示词（视频生成任务不显示） */}
        {(task.prompt || task.name) && !task.type.includes('video') && (
          <div className="mt-2 text-xs text-text-secondary bg-bg-tertiary rounded-lg p-2 break-words">
            <span className="text-text-muted mr-1">提示词:</span>
            {parseVisualPromptToText(task.prompt || task.name)}
          </div>
        )}

        {/* 生成结果 */}
        {(task.status === 'failed' || task.status === 'cancelled') && task.error && (
          <div className="mt-2 text-xs text-accent-error bg-accent-error/10 p-2 rounded-lg break-words">
            <span className="font-medium mr-1">错误:</span>
            {task.error}
            {/* 厂商原始返回 JSON 全量展示走弹窗，错误区只留短状态（fixes-20261021-06） */}
            <ErrorDetailLink detail={task.metadata?.errorDetail} />
          </div>
        )}

        {task.status === 'completed' && resultContent.kind === 'image' && resultContent.urls && (
          <div className="mt-2 flex gap-2 flex-wrap">
            <Image.PreviewGroup>
              {resultContent.urls.map((url, idx) => (
                <Image
                  key={idx}
                  src={url}
                  alt={`结果 ${idx + 1}`}
                  className="max-w-[100px] w-auto h-auto object-contain rounded-lg border border-border"
                  preview={{ mask: false }}
                />
              ))}
            </Image.PreviewGroup>
          </div>
        )}

        {task.status === 'completed' && resultContent.kind === 'video' && resultContent.urls && (
          <div className="mt-2 space-y-2">
            {resultContent.urls.map((url, idx) => (
              <video
                key={idx}
                src={url}
                controls
                className="h-40 w-auto max-w-full rounded-lg bg-bg-tertiary"
                preload="metadata"
              />
            ))}
          </div>
        )}

        {task.status === 'completed' && resultContent.kind === 'audio' && resultContent.urls && (
          <div className="mt-2 space-y-2">
            {resultContent.urls.map((url, idx) => (
              <div key={idx} className="space-y-1">
                <audio
                  src={url}
                  controls
                  className="w-full rounded-lg"
                  preload="metadata"
                />
                <div className="flex justify-end">
                  <Button
                    size="small"
                    type="text"
                    icon={<Download size={14} />}
                    onClick={() => {
                      fetch(url)
                        .then(r => r.blob())
                        .then(blob => {
                          const a = document.createElement('a');
                          a.href = URL.createObjectURL(blob);
                          a.download = `音色_${task.name}_${idx + 1}.mp3`;
                          a.click();
                          URL.revokeObjectURL(a.href);
                        })
                        .catch(() => message.error('下载失败'));
                    }}
                  >
                    下载音频
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}

        {task.status === 'completed' && resultContent.kind === 'text' && resultContent.text && (
          <div className="mt-2 text-xs text-text-secondary bg-bg-tertiary rounded-lg p-2 whitespace-pre-wrap break-words">
            {truncateText(resultContent.text)}
          </div>
        )}

        {task.status === 'completed' && resultContent.kind === 'none' && (
          <div className="mt-2 text-xs text-text-muted">已完成</div>
        )}
      </Card>
    </motion.div>
  );
};

// ==================== 主组件 ====================

type MediaFilter = 'all' | 'text' | 'image' | 'video' | 'audio';

export const UserTaskPanel: React.FC = () => {
  const { tasks, isUserTaskPanelOpen, setUserTaskPanelOpen, clearCompleted, clearAll, historyLoading } = useTaskQueueStore();
  const [filter, setFilter] = useState<MediaFilter>('all');
  // 有在途任务时，「清除全部」必须先确认（2026-11-07）：
  // 清空任务条目会让正在跑的轮询链失去归属（resumeBullVideoPolling 的链以条目存在为存活条件），
  // 批量队列随即判定该片段失败并继续后续片段 —— 用户在批量跑到一半时点一下就前功尽弃。
  const hasInflightTasks = tasks.some((t) => t.status === 'running' || t.status === 'polling' || t.status === 'pending');

  // 每次打开面板都从后端重新合并历史（不同设备/源 localStorage 各自独立，
  // 仅启动时合并一次会导致两端列表不一致；backendId 去重幂等，重复触发安全）
  useEffect(() => {
    if (isUserTaskPanelOpen) void loadBackendTasks();
  }, [isUserTaskPanelOpen]);

  const filteredTasks = useMemo(() => {
    return tasks
      .filter((task) => {
        if (filter === 'all') return true;
        return getTaskMediaType(task.type) === filter;
      })
      // 排序：等待中的任务置顶（未开始的 pending 与并发守卫排队中 queued 排最前），
      // 正在执行/轮询的次之，已完成/失败/取消的沉底；组内按创建时间倒序——
      // 批量生成时「排队中」一目了然，不需要在终态任务里翻找
      .sort((a, b) => {
        const rank = (t: TaskEntry) => {
          if (t.status === 'pending') return 0;
          const tq = t.metadata?.queue as { state?: string } | undefined;
          if (
            (t.status === 'running' || t.status === 'polling') &&
            tq?.state === 'queued'
          ) {
            return 0;
          }
          if (t.status === 'running' || t.status === 'polling') return 1;
          return 2;
        };
        return rank(a) - rank(b) || b.createdAt - a.createdAt;
      });
  }, [tasks, filter]);

  const counts = useMemo(() => {
    const total = tasks.length;
    const text = tasks.filter((t) => getTaskMediaType(t.type) === 'text').length;
    const image = tasks.filter((t) => getTaskMediaType(t.type) === 'image').length;
    const video = tasks.filter((t) => getTaskMediaType(t.type) === 'video').length;
    const audio = tasks.filter((t) => getTaskMediaType(t.type) === 'audio').length;
    return { total, text, image, video, audio };
  }, [tasks]);

  const filterButtons: { key: MediaFilter; label: string; icon: React.ReactNode; count: number }[] = [
    { key: 'all', label: '全部', icon: <ListTodo size={14} />, count: counts.total },
    { key: 'text', label: '文本', icon: <FileText size={14} />, count: counts.text },
    { key: 'image', label: '图片', icon: <ImageIcon size={14} />, count: counts.image },
    { key: 'video', label: '视频', icon: <Video size={14} />, count: counts.video },
    { key: 'audio', label: '音频', icon: <Music size={14} />, count: counts.audio },
  ];

  return (
    <Drawer
      title={
        <div className="flex items-center gap-3 flex-wrap min-w-0">
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-accent-primary/20 to-accent-secondary/20 flex items-center justify-center flex-shrink-0">
            <ListTodo size={18} className="text-accent-primary" />
          </div>
          <div className="min-w-0">
            <h3 className="text-lg font-medium text-text-primary">生成任务历史</h3>
            <p className="text-xs text-text-muted truncate">查看所有生成任务的提示词与结果</p>
          </div>
          <button
            onClick={() => void loadBackendTasks()}
            disabled={historyLoading}
            className="ml-2 px-2 py-1 text-xs rounded border border-border text-text-secondary hover:text-text-primary hover:bg-bg-tertiary transition-colors disabled:opacity-50 flex-shrink-0"
          >
            {historyLoading ? '载入中…' : '刷新历史'}
          </button>
          {/* 清除全部历史任务（2026-11-18）：
              清空本地任务缓存 + 后端历史行 + 批量队列持久化缓存，
              避免「清除完刷新，任务又回来」。页脚也有同一入口（清除全部）。 */}
          <Popconfirm
            title="清除全部历史任务？"
            description={
              hasInflightTasks
                ? '将清空本地任务缓存、服务器历史记录与批量队列缓存。有任务正在生成中：清除后前端会失去对这些任务的跟踪（批量生成队列会停止，片段需重新生成）。已提交到模型的任务仍会继续执行（部分阶段的产物仍会自动回填到片段）。'
                : '将清空本地任务缓存、服务器历史记录与批量队列缓存。'
            }
            okText="清除"
            cancelText="取消"
            onConfirm={clearAll}
          >
            <button
              className="px-2 py-1 text-xs rounded border border-border text-text-muted hover:text-accent-error hover:border-accent-error/50 transition-colors flex-shrink-0"
              title="清空缓存中的所有任务（本地缓存 + 服务器历史 + 批量队列缓存）"
            >
              清除全部历史
            </button>
          </Popconfirm>
        </div>
      }
      placement="left"
      // 宽度用 100% 而非 100vw：100vw 含经典滚动条宽度，会比视口可用宽度多出十几像素，
      // 抽屉内容横向溢出 → 页面出现横向滚动条 → 内容左右晃动（2026-11-07 实测）
      width="min(960px, 100%)"
      open={isUserTaskPanelOpen}
      onClose={() => setUserTaskPanelOpen(false)}
      // 需高于任务悬浮球（z-10001），抽屉打开时盖住悬浮球
      zIndex={10002}
      className="[&_.ant-drawer-content]:bg-bg-primary [&_.ant-drawer-content]:overflow-x-hidden [&_.ant-drawer-wrapper-body]:bg-bg-primary [&_.ant-drawer-body]:bg-bg-primary [&_.ant-drawer-body]:overflow-x-hidden [&_.ant-drawer-header]:bg-bg-secondary [&_.ant-drawer-title]:text-text-primary [&_.ant-drawer-close]:text-text-muted [&_.ant-drawer-mask]:bg-black/60"
    >
      <div className="h-full flex flex-col">
        {/* 筛选栏 */}
        <div className="mb-4 p-3 bg-bg-secondary rounded-lg border border-border">
          <div className="flex items-center gap-2">
            {filterButtons.map((btn) => (
              <button
                key={btn.key}
                onClick={() => setFilter(btn.key)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium transition-all ${
                  filter === btn.key
                    ? 'bg-accent-primary text-white'
                    : 'bg-bg-tertiary text-text-muted hover:text-text-primary hover:bg-bg-tertiary/80'
                }`}
              >
                {btn.icon}
                {btn.label}
                <span className={`ml-0.5 min-w-[16px] h-4 px-1 rounded-full text-[10px] flex items-center justify-center ${
                  filter === btn.key ? 'bg-white/20 text-white' : 'bg-bg-secondary text-text-muted'
                }`}>
                  {btn.count}
                </span>
              </button>
            ))}
          </div>
        </div>

        {/* 任务列表 */}
        {/* scrollbar-gutter:stable —— 纵向滚动条占位恒定：任务条数变化导致滚动条出现/消失时，
            列表内容宽度不再随之变化，抽屉 content 不再左右晃动（2026-11-07 实测）
            overflow-x-hidden + 下方长文本 break-words —— 长 URL/长提示词不再把内容撑出横向滚动条 */}
        <div className="flex-1 overflow-y-auto overflow-x-hidden pr-1 [scrollbar-gutter:stable]">
          {filteredTasks.length === 0 ? (
            historyLoading ? (
              /* 后端历史任务载入中：本地任务已即时恢复，此处仅覆盖「连本地都没有」的空窗，
                 用文字进度告知用户任务记录正在拉取，避免误以为任务丢失 */
              <div className="flex flex-col items-center justify-center gap-3 py-16 text-text-secondary">
                <Loader2 size={28} className="animate-spin text-accent-primary" />
                <p className="text-sm">正在载入任务记录…</p>
                <p className="text-xs text-text-muted">正在从服务器拉取历史任务，首次载入可能需要十几秒</p>
              </div>
            ) : (
              <Empty
                description={
                  <div className="py-8">
                    <div className="w-16 h-16 mx-auto mb-4 rounded-full bg-bg-tertiary flex items-center justify-center">
                      <ListTodo size={32} className="text-text-muted" />
                    </div>
                    <h4 className="text-text-primary mb-2">暂无任务</h4>
                    <p className="text-text-secondary text-sm">
                      {tasks.length === 0 ? '尚未记录任何生成任务' : '没有匹配该类型的任务'}
                    </p>
                  </div>
                }
              />
            )
          ) : (
            <div className="space-y-1">
              {filteredTasks.map((task) => (
                <TaskCard key={task.id} task={task} />
              ))}
            </div>
          )}
        </div>

        {/* 底部操作栏 */}
        <div className="mt-4 pt-3 border-t border-border flex items-center justify-between">
          <span className="text-xs text-text-muted flex items-center gap-2">
            共 {tasks.length} 个任务
            {historyLoading && (
              <span className="flex items-center gap-1 text-accent-primary">
                <Loader2 size={11} className="animate-spin" />
                任务载入中…
              </span>
            )}
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="text"
              size="small"
              danger
              disabled={!tasks.some((t) => t.status === 'completed')}
              onClick={clearCompleted}
            >
              清除已完成
            </Button>
            <Popconfirm
              title="清除全部任务记录？"
              description={
                hasInflightTasks
                  ? '将清空本地任务缓存、服务器历史记录与批量队列缓存。有任务正在生成中：清除后前端会失去对这些任务的跟踪（批量生成队列会停止，片段需重新生成）。已提交到模型的任务仍会继续执行（部分阶段的产物仍会自动回填到片段）。'
                  : '将清空本地任务缓存、服务器历史记录与批量队列缓存。'
              }
              okText="清除"
              cancelText="取消"
              onConfirm={clearAll}
            >
              <Button
                type="text"
                size="small"
                danger
                disabled={tasks.length === 0}
              >
                清除全部
              </Button>
            </Popconfirm>
          </div>
        </div>
      </div>
    </Drawer>
  );
};
