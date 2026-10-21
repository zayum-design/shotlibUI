import React, { useEffect, useRef, useState } from 'react';
import { Modal, Button } from 'antd';

interface VideoFramePickerModalProps {
  open: boolean;
  /** 源视频地址（上一片段已生成的视频） */
  videoUrl: string;
  onCancel: () => void;
  /**
   * 保存回调：返回 false 表示保存失败（弹窗保持打开），其余情况由父组件决定是否关闭
   */
  onSave: (timestampSeconds: number) => Promise<boolean | void>;
}

/** 秒 → mm:ss.d 格式 */
function formatTime(seconds: number): string {
  const s = Math.max(0, seconds || 0);
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  const tenth = Math.floor((s % 1) * 10);
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${tenth}`;
}

/**
 * 首帧参考「从视频选一帧」弹窗：
 * 内嵌播放器拖动进度条定位画面，点击「保存该帧」把当前时间点交给父组件截帧保存。
 * 前端不直接截帧（跨域视频 drawImage 会污染 canvas 且无法上传），只回传时间点，由后端 ffmpeg 精确截取。
 */
export const VideoFramePickerModal: React.FC<VideoFramePickerModalProps> = ({
  open,
  videoUrl,
  onCancel,
  onSave,
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);

  // 每次打开重置状态（不自动播放，用户手动拖动定位）
  useEffect(() => {
    if (open) {
      setCurrentTime(0);
      setDuration(0);
      setReady(false);
      setSaving(false);
    }
  }, [open]);

  const handleSave = async () => {
    if (!ready || saving) return;
    setSaving(true);
    try {
      // 取视频元素当前时间，避免 onTimeUpdate 节流带来的偏差
      const t = videoRef.current?.currentTime ?? currentTime;
      await onSave(t);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      title="选择首帧参照帧"
      onCancel={onCancel}
      width={680}
      destroyOnClose
      footer={[
        <Button key="cancel" onClick={onCancel}>
          取消
        </Button>,
        <Button
          key="save"
          type="primary"
          disabled={!ready}
          loading={saving}
          onClick={handleSave}
          className="bg-accent-primary border-0"
        >
          保存该帧
        </Button>,
      ]}
    >
      <p className="text-xs text-text-muted mb-3">
        拖动视频进度条（或点击画面暂停/播放）定位到想要的画面，点击「保存该帧」作为本片段首帧参照。
      </p>
      <div className="rounded-lg overflow-hidden bg-black">
        <video
          ref={videoRef}
          key={videoUrl}
          src={videoUrl}
          controls
          playsInline
          preload="metadata"
          className="w-full max-h-[50vh]"
          onLoadedMetadata={(e) => {
            setDuration(e.currentTarget.duration || 0);
            setReady(true);
          }}
          onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        />
      </div>
      <div className="flex items-center justify-between mt-3">
        <span className="text-xs text-text-muted">
          当前帧时间：<span className="text-accent-primary font-medium">{formatTime(currentTime)}</span>
          <span className="mx-1">/</span>
          {formatTime(duration)}
        </span>
        {!ready && <span className="text-xs text-text-muted">视频加载中…</span>}
      </div>
    </Modal>
  );
};
