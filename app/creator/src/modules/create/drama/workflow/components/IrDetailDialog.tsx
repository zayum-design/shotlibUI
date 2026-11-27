/**
 * IR 提示词优化详情弹窗(任务历史 minimaxh3-ir 条目点标题打开,2026-10-30)
 *
 * 上半:原始提示词——与片段分镜提示词同一渲染管线(renderVisualPrompt + 同款样式),
 *   角色/场景/道具引用渲染为高亮标签,观感与分镜列表一致。
 * 下半:IR 优化后提示词(Input.TextArea,只读),下方鲜明展示提示词中 [图片N] 标记
 *   对应的参考图(编号一一对照,由面板按提交口径现算传入)。
 * 「重新 IR 优化」:由面板传入 handler(复用 retryIrTask 的现算完整入参+强制重跑),
 * 受理后订阅同一历史任务条目的真实终态;完成时刷新详情,关闭弹窗不影响后台结算与通知。
 */
import React, { useEffect, useRef, useState } from 'react';
import { Modal, Input, Button, Spin, Image, message, Alert, Checkbox, Tooltip } from 'antd';
import { RefreshCw } from 'lucide-react';
import { fetchEpisodeIrDetailApi, type EpisodeIrDetail } from '@/modules/create/drama/workflow/api/episodeApi';
import { renderVisualPrompt } from '@/modules/create/drama/workflow/utils/workflowUtils';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { useTaskQueueStore } from '@/shared/stores/taskQueueStore';
import type { Character, Scene } from '@/shared/types/index';

interface IrDetailDialogProps {
  open: boolean;
  episodeId: string;
  /** 关闭弹窗:X/遮罩/取消时触发,由父组件置 open=false(此前漏传导致弹窗关不掉) */
  onClose: () => void;
  /** 「重新 IR 优化」动作:受理成功返回任务条目ID,弹窗据此跟踪真实终态 */
  onReoptimize?: () => Promise<string | null>;
  characters?: Character[];
  scenes?: Scene[];
  currentEpisodeNumber?: number;
  /** 与提示词 [图片N] 编号对应的参考图列表(下标 N-1 = 图片N),按提交口径现算传入 */
  referenceImages?: string[];
  /**
   * 「首帧进 IR」开关当前值（2026-11-23）：默认关（缺省=基础态，行为与改动前一致）。
   * 打开后本次「重新 IR 优化」会把首帧图并入 IR 的参考图输入，IR 转写时看得见首帧。
   */
  includeFirstFrame?: boolean;
  /** 开关变化回调（父级写回片段级 episode.irIncludeFirstFrame，随后的单片段生成按同一口径） */
  onIncludeFirstFrameChange?: (checked: boolean) => void;
  /** 开关不可用时的原因（无首帧图 / 模型不支持 IR 等）：显示为灰色 + tooltip 说明，不静默吞掉 */
  firstFrameDisabledReason?: string;
}

/** 提取提示词中出现的图片编号(按首次出现顺序去重),用于对照展示参考图。
 *  三形态依据生产实测(2026-10-30):openh3 产物用 <Picture N>;官方/skill 产物用 [图片N];
 *  部分路径写短形态 [图N] */
const extractImageIndices = (text: string): number[] => {
  const seen = new Set<number>();
  const re = /\[图片?(\d+)\]|<Picture\s+(\d+)>/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const n = parseInt(m[1] || m[2], 10);
    if (n > 0 && !seen.has(n)) seen.add(n);
  }
  return [...seen];
};

/** ISO 时间 → 本地可读格式(非法/空值原样降级) */
const formatTime = (iso?: string): string => {
  if (!iso) return '-';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleString('zh-CN', { hour12: false });
};

/** 净化 HTML(与 EpisodeCard 同款:剥脚本/内联样式/事件处理器,保留高亮标签) */
const sanitizeHtml = (html: string): string => {
  if (!html) return '';
  return html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
    .replace(/on\w+\s*=/gi, 'data-blocked=')
    .replace(/javascript:/gi, 'blocked:');
};

/** 只读展示块:与分镜提示词同款样式(空态/加载态提示文本) */
function ReadonlyPromptBlock({ text }: { text: string }) {
  return (
    <div className="text-sm text-text-secondary whitespace-pre-wrap break-words rounded-lg bg-bg-secondary p-2 min-h-[60px] max-h-52 overflow-y-auto html-content">
      {text}
    </div>
  );
}

export const IrDetailDialog: React.FC<IrDetailDialogProps> = ({
  open,
  episodeId,
  onClose,
  onReoptimize,
  characters = [],
  scenes = [],
  currentEpisodeNumber,
  referenceImages = [],
  includeFirstFrame = false,
  onIncludeFirstFrameChange,
  firstFrameDisabledReason,
}) => {
  const [detail, setDetail] = useState<EpisodeIrDetail | null | undefined>(undefined);
  const [detailLoadFailed, setDetailLoadFailed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [activeEntryId, setActiveEntryId] = useState<string | null>(null);
  // 道具清单：渲染原始提示词里的【道具:名】标记用（2026-11-13）
  const workflowProps = useWorkflowStore((state) => state.props);
  const detailRequestSeq = useRef(0);
  const activeTask = useTaskQueueStore((s) =>
    s.tasks.find((t) => t.id === activeEntryId),
  );
  const reprocessing =
    submitting ||
    activeTask?.status === 'pending' ||
    activeTask?.status === 'running' ||
    activeTask?.status === 'polling';
  // 无缓存首次优化:提交后由静态空态切换为真实任务进度,完成后仍由 load() 拉取结果
  const activeAttempt = Math.max(1, Number(activeTask?.metadata?.irAttempts) || 1);
  const progressTitle = activeTask?.status === 'completed'
    ? 'IR 优化完成，正在加载结果…'
    : activeTask?.status === 'pending'
      ? 'IR 优化任务排队中…'
      : activeTask?.status === 'polling'
        ? 'IR 后端优化中，正在轮询结果…'
        : activeTask?.status === 'running'
          ? '正在请求 IR 改写模型…'
          : '正在提交 IR 优化请求…';
  const activeStatusLabel = activeTask?.status === 'pending'
    ? '排队等待'
    : activeTask?.status === 'polling'
      ? '轮询中'
      : activeTask?.status === 'running'
        ? '模型处理中'
        : activeTask?.status === 'completed'
          ? '已完成'
          : '提交中';

  const load = async () => {
    if (!episodeId) return null;
    const seq = ++detailRequestSeq.current;
    try {
      const res = (await fetchEpisodeIrDetailApi(episodeId)) as any;
      const d = (res?.data ?? res?.data?.data ?? null) as EpisodeIrDetail | null;
      // 旧请求晚返回不得覆盖重优化完成后的新详情
      if (seq === detailRequestSeq.current) {
        setDetail(d);
        setDetailLoadFailed(false);
      }
      return d;
    } catch (e) {
      if (seq === detailRequestSeq.current) {
        message.error('加载 IR 详情失败');
        setDetail(null);
        setDetailLoadFailed(true);
      }
      return null;
    }
  };

  useEffect(() => {
    if (open) {
      setDetail(undefined);
      setDetailLoadFailed(false);
      setSubmitting(false);
      // 重开弹窗时找回同片段在途条目,继续展示真实状态而非重新提交
      const active = useTaskQueueStore.getState().tasks.find(
        (t) =>
          t.type === 'minimaxh3-ir' &&
          t.metadata?.episodeId === episodeId &&
          ['pending', 'running', 'polling'].includes(t.status),
      );
      setActiveEntryId(active?.id || null);
      void load();
    } else {
      // 关闭只停止详情观察,不触碰共享后台任务与终态通知
      detailRequestSeq.current++;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, episodeId]);

  // 任务终态是唯一成功口径:即使新旧提示词文本相同,也必须刷新并结束等待
  useEffect(() => {
    if (open && activeEntryId && activeTask?.status === 'completed') {
      void load();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeEntryId, activeTask?.status]);

  /**
   * 「重新 IR 优化」按钮 + 其**前面**的「首帧进 IR」开关（2026-11-23）。
   * 两处入口（无记录空态 / 有详情态）共用同一份渲染，避免两处口径漂移。
   * 开关默认关：勾选后本次 IR 的参考图输入并入首帧图，IR 转写提示词时看得见首帧。
   */
  const renderReoptimizeControls = () => {
    if (!onReoptimize) return null;
    const checkbox = onIncludeFirstFrameChange ? (
      <Tooltip
        title={
          firstFrameDisabledReason ||
          '把首帧图并入 IR 的参考图输入：IR 转写提示词时看得见首帧。仅手动优化与单片段生成生效，批量生成不支持'
        }
      >
        {/* disabled 的 Checkbox 不派发鼠标事件，外层包 span 才能弹出 tooltip 说明禁用原因 */}
        <span>
          <Checkbox
            checked={!!includeFirstFrame}
            disabled={!!firstFrameDisabledReason}
            onChange={(e) => onIncludeFirstFrameChange(e.target.checked)}
          >
            <span className="text-xs">首帧进 IR</span>
          </Checkbox>
        </span>
      </Tooltip>
    ) : null;
    const button = (
      <Button
        type="primary"
        size="small"
        icon={<RefreshCw size={14} />}
        loading={reprocessing}
        onClick={handleReoptimize}
        className="bg-accent-primary border-0"
      >
        重新 IR 优化
      </Button>
    );
    return (
      <div className="flex items-center gap-3">
        {checkbox}
        {button}
      </div>
    );
  };

  /** 「重新 IR 优化」:先等受理结果,再订阅同一历史条目的真实状态 */
  const handleReoptimize = async () => {
    if (!onReoptimize) {
      message.warning('当前不在短剧上下文,无法重新优化');
      return;
    }
    if (reprocessing) return;
    setDetailLoadFailed(false);
    setSubmitting(true);
    try {
      const entryId = await onReoptimize();
      if (entryId) setActiveEntryId(entryId);
    } catch (e: any) {
      message.error(e?.message || 'IR 优化提交失败');
    } finally {
      setSubmitting(false);
    }
  };

  const renderOriginal = (raw: string | null) => {
    if (!raw) return <ReadonlyPromptBlock text="(暂无原始提示词缓存)" />;
    const html = sanitizeHtml(
      renderVisualPrompt(raw, characters, scenes, currentEpisodeNumber, workflowProps),
    );
    // 样式与 EpisodeShotListSection 分镜提示词块逐字对齐(仅去掉只读场景不需要的点击态)
    return (
      <div
        className="text-sm text-text-secondary html-content whitespace-pre-wrap break-words rounded-lg bg-bg-secondary p-2 min-h-[60px] max-h-40 overflow-y-auto"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  };

  return (
    <Modal
      open={open}
      // 在途也允许关闭:共享后台轮询与历史任务独立运行,关闭不会中断优化
      maskClosable={false}
      onCancel={() => {
        if (reprocessing) {
          message.info('已转后台运行，可在历史任务查看进度，完成后会通知');
        }
        onClose();
      }}
      title="IR 提示词优化详情"
      width={860}
      footer={
        <div className="flex items-center">
          <span className="text-xs text-text-muted">
            {detail
              ? `状态:${detail.irProcessed ? '已优化' : '待优化'} · 类型 ${detail.modelVariant} · 后端 ${detail.backend} · ${detail.duration}s${detail.ratio ? ` · ${detail.ratio}` : ''} · 添加 ${formatTime(detail.createdAt)} · 更新 ${formatTime(detail.updatedAt)}`
              : ''}
          </span>
        </div>
      }
    >
      <>
        {activeTask &&
          (activeTask.status === 'failed' || activeTask.status === 'cancelled') && (
            <Alert
              type={activeTask.status === 'failed' ? 'error' : 'warning'}
              showIcon
              className="mb-3"
              message={activeTask.status === 'failed' ? 'IR 优化失败' : '本次未执行 IR 优化'}
              description={activeTask.error || '可在历史任务查看详情后重试'}
            />
          )}
        {detail === undefined ? (
        <div className="flex justify-center py-12">
          <Spin tip="加载中…" />
        </div>
      ) : detail === null ? (
        reprocessing || (activeTask?.status === 'completed' && !detailLoadFailed) ? (
          // 首次优化在途:只展示真实进度,不重复显示「暂无记录」与可重复点击按钮
          <div className="rounded-lg border border-accent-primary/30 bg-accent-primary/5 p-4">
            <div className="flex items-center gap-2 text-sm text-text-secondary">
              <Spin size="small" />
              <span>{progressTitle}</span>
            </div>
            {activeTask ? (
              <div className="mt-3 grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs text-text-muted">
                <span>请求进度：第 {activeAttempt} 次改写</span>
                <span>状态轮询：已查询 {activeTask.pollCount} 次</span>
                <span>任务状态：{activeStatusLabel}</span>
              </div>
            ) : (
              <div className="mt-2 text-xs text-text-muted">正在创建任务并等待后端受理…</div>
            )}
          </div>
        ) : (
          // 无优化记录:初始仅显示空态与优化入口;失败后保留真实错误并允许重试
          <div className="flex flex-col gap-4">
            <ReadonlyPromptBlock text="该片段暂无 IR 优化记录" />
            {onReoptimize && (
              <div className="flex justify-end">
                {renderReoptimizeControls()}
              </div>
            )}
          </div>
        )
      ) : (
        <div className="flex flex-col gap-4">
          {/* 上半:原始提示词(与分镜提示词同渲染样式);标题旁标注片段 id 便于对照 */}
          <div>
            <div className="text-xs text-text-muted mb-1 flex items-center gap-2">
              <span>原始提示词</span>
              <span className="text-text-muted/70 font-mono" title={`片段 ID: ${episodeId}`}>
                {episodeId.slice(0, 8)}
              </span>
            </div>
            {renderOriginal(detail.originalPrompt)}
          </div>
          {/* 下半:IR 优化后提示词;重新优化按钮放在返回提示词输入框上方(用户 2026-10-31 指定位置) */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <span className="text-xs text-text-muted">
                IR 优化后提示词{reprocessing ? '(重新优化中…)' : ''}
              </span>
              {renderReoptimizeControls()}
            </div>
            <Input.TextArea
              value={detail.processedPrompt || ''}
              readOnly
              autoSize={{ minRows: 8, maxRows: 20 }}
              className="bg-bg-tertiary border-border font-mono text-xs"
              placeholder="尚未优化"
            />
            {/* 提示词中 [图片N] 标记对应的参考图(编号一一对照,琥珀色高亮与上下普通区块区分) */}
            {(() => {
              const indices = extractImageIndices(detail.processedPrompt || '');
              if (indices.length === 0) return null;
              // 图集优先用后端落库的**权威图集**(IR 实际输入的 URL 序列 = 产物里 <Picture N>
              // 的真实指向);后端未返回时才退回前端现算(现算会因「首帧进 IR」开关或资产变动错位)
              const imageList =
                Array.isArray(detail.referenceImageUrls) && detail.referenceImageUrls.length > 0
                  ? detail.referenceImageUrls
                  : referenceImages;
              return (
                <div className="mt-2 rounded-lg border border-amber-500/50 bg-amber-500/5 p-2">
                  <div className="text-xs font-medium text-amber-600 mb-2">
                    提示词中的参考图片(图片N 与上方提示词中的 [图片N] 一一对应)
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {indices.map((n) => {
                      const url = imageList[n - 1];
                      // asset:// 为厂商资产库引用(仅 volcengine 合规模型出现,H3 不会命中),img 无法加载,降级占位
                      const displayable = !!url && !url.startsWith('asset://');
                      return (
                        <div key={n} className="flex flex-col items-center gap-1">
                          {displayable ? (
                            <Image
                              src={url}
                              width={96}
                              height={96}
                              className="object-cover rounded-md"
                            />
                          ) : (
                            <div className="w-24 h-24 rounded-md bg-bg-secondary flex items-center justify-center text-xs text-text-muted text-center px-1">
                              图片{n}
                              <br />
                              ({url ? '资产引用,无法预览' : '未找到'})
                            </div>
                          )}
                          <span className="text-[10px] font-medium text-amber-600">图片{n}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })()}
          </div>
        </div>
      )}
      </>
    </Modal>
  );
};
