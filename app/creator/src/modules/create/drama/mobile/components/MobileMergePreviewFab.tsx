/**
 * 手机端「合并预览」浮动按钮 + 连续播放弹窗
 *
 * 复刻 PC VideoCompose 的合并预览语义：不做真实拼接，按时间线顺序连续播放
 * 当前分集所有已就绪的片段视频（当前片段播完自动跳到下一段）。
 * 至少 1 个片段就绪才显示浮动按钮；固定在左下角，避开右侧任务悬浮球。
 */
import React, { useMemo, useState } from 'react';
import { Button, Modal } from 'antd';
import { ListVideo } from 'lucide-react';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { getEpisodeVideoUrl } from '@/modules/create/drama/workflow/utils/workflowUtils';

export const MobileMergePreviewFab: React.FC = () => {
  const rawEpisodes = useWorkflowStore((s) => s.episodes);

  // 与 step4/step5 一致：过滤软删除片段并按 id 去重，保持时间线顺序
  const readySegments = useMemo(() => {
    const seen = new Set<string>();
    return (rawEpisodes || [])
      .filter((ep) => {
        if (ep.deleted) return false;
        if (!ep.id || seen.has(ep.id)) return false;
        seen.add(ep.id);
        return true;
      })
      .map((ep, i) => ({ url: getEpisodeVideoUrl(ep), title: ep.title, index: i }))
      .filter((s) => s.url);
  }, [rawEpisodes]);

  const [open, setOpen] = useState(false);
  const [seqIdx, setSeqIdx] = useState(0);

  if (readySegments.length === 0) return null;

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setSeqIdx(0);
          setOpen(true);
        }}
        className="fixed left-4 bottom-6 z-[9990] flex items-center gap-1.5 px-3 py-2 rounded-full bg-accent-primary text-white shadow-lg text-xs font-medium"
      >
        <ListVideo size={14} />
        合并预览({readySegments.length})
      </button>

      <Modal
        open={open}
        onCancel={() => setOpen(false)}
        footer={null}
        centered
        destroyOnHidden
        // 手机全屏宽弹窗：强制 .ant-modal 撑满视口并去掉默认边距/body 内边距，
        // 视频容器 w-full 100% 宽度铺满（不依赖 antd width 属性链，防小屏媒体查询压缩）
        className="[&_.ant-modal]:!w-full [&_.ant-modal]:!max-w-none [&_.ant-modal-body]:!p-0"
        title={`合并预览（${seqIdx + 1} / ${readySegments.length}）`}
      >
        {readySegments[seqIdx] && (
          <div>
            {/* 视频 100% 宽度、高度自动（按视频原始比例），不用 aspect 容器避免黑边压缩画面 */}
            <div className="w-full overflow-hidden bg-black">
              <video
                key={readySegments[seqIdx].url}
                src={readySegments[seqIdx].url}
                controls
                autoPlay
                playsInline
                className="w-full h-auto"
                onEnded={() => {
                  // 当前片段播完自动跳下一段（复刻 PC 合并预览行为）
                  if (seqIdx < readySegments.length - 1) setSeqIdx(seqIdx + 1);
                }}
              />
            </div>
            <div className="flex items-center justify-between px-3 py-3">
              <span className="text-xs text-text-muted truncate">
                片段 #{readySegments[seqIdx].index + 1}
                {readySegments[seqIdx].title ? `（${readySegments[seqIdx].title}）` : ''}
              </span>
              <div className="flex items-center gap-2">
                <Button size="small" disabled={seqIdx === 0} onClick={() => setSeqIdx(seqIdx - 1)}>
                  上一段
                </Button>
                <Button
                  size="small"
                  disabled={seqIdx >= readySegments.length - 1}
                  onClick={() => setSeqIdx(seqIdx + 1)}
                >
                  下一段
                </Button>
              </div>
            </div>
          </div>
        )}
      </Modal>
    </>
  );
};

export default MobileMergePreviewFab;
