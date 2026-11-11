/**
 * pilot 全屏视频播放器（步骤13 合并预览 / 单段全屏播放共用）
 *
 * 交互口径（用户 2026-11-07 明确要求）：
 *  - 点开即**自动播放**，**都要有声音**（不静音；有声自动播放被浏览器拦截时，
 *    由用户点一下视频/按钮续播——那一下是用户手势，必定放行）；
 *  - **dialog 无任何 padding**：视频铺满整个弹窗；
 *  - **不显示浏览器原生操作条**（不加 controls）：原生条每次播放都会弹出来，
 *    在手机上还会抢走上下滑手势；
 *  - **播放中不显示任何按钮**（点击播放后暂停按钮隐藏）；**点击视频才显示**
 *    播放/暂停按钮（点一下即暂停，按钮出现；再点继续播放，按钮隐藏）；
 *  - 全屏内**只有这一个按钮**，其余（进度条/音量/全屏/时间）一律不要；
 *  - **上滑播下一个、下滑播上一个**（垂直位移 > 60px 且以垂直为主才判定）；
 *  - **一段播放完毕自动播放下一段**。
 */
import { useEffect, useRef, useState } from 'react'
import { Modal } from 'antd'
import { Play } from 'lucide-react'

/** 一个可播放片段（url 必有；index 为该片段在可见列表中的序号） */
export interface PlayerSegment {
  url: string
  title?: string
  index: number
}

interface FullscreenVideoPlayerProps {
  open: boolean
  segments: PlayerSegment[]
  /** 打开时定位到第几段 */
  startIdx?: number
  onClose: () => void
}

export default function FullscreenVideoPlayer({
  open,
  segments,
  startIdx = 0,
  onClose,
}: FullscreenVideoPlayerProps) {
  /** 当前播放的片段下标 */
  const [idx, setIdx] = useState(startIdx)
  /** 是否正在播放（false=暂停：此时才显示播放按钮） */
  const [playing, setPlaying] = useState(false)
  const videoRef = useRef<HTMLVideoElement>(null)
  /** 触摸起点（滑动手势判定） */
  const touchStart = useRef<{ x: number; y: number } | null>(null)

  // 打开时定位到 startIdx
  useEffect(() => {
    if (open) setIdx(startIdx)
  }, [open, startIdx])

  const total = segments.length
  const cur = segments[idx]

  /** 切换到指定片段（越界夹回） */
  const gotoSeg = (target: number) => {
    if (total === 0) return
    setIdx(Math.min(Math.max(target, 0), total - 1))
  }
  const prevSeg = () => gotoSeg(idx - 1)
  const nextSeg = () => gotoSeg(idx + 1)

  /**
   * 打开即播放（**带声音**）：
   * 浏览器对有声自动播放有策略限制，被拦截时不静默降级为静音——
   * 保持暂停态，用户点一下视频/按钮即可续播（那一下是用户手势，必定放行）。
   */
  useEffect(() => {
    if (!open) return
    const el = videoRef.current
    if (!el) return
    el.play()
      .then(() => setPlaying(true))
      .catch(() => setPlaying(false))
  }, [open, cur?.url])

  /** 播放/暂停切换（点视频或点浮层按钮都走这里） */
  const togglePlay = () => {
    const el = videoRef.current
    if (!el) return
    if (el.paused) {
      el.play().then(() => setPlaying(true)).catch(() => setPlaying(false))
    } else {
      el.pause()
      setPlaying(false)
    }
  }

  /** 触摸起点记录 */
  const onTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0]
    if (t) touchStart.current = { x: t.clientX, y: t.clientY }
  }

  /** 滑动手势结束：上滑 → 下一段；下滑 → 上一段 */
  const onTouchEnd = (e: React.TouchEvent) => {
    const start = touchStart.current
    touchStart.current = null
    if (!start) return
    const t = e.changedTouches[0]
    if (!t) return
    const dx = t.clientX - start.x
    const dy = t.clientY - start.y
    // 垂直位移不足 60px 或以横向为主 → 视为拖动/滑动，不切换片段
    if (Math.abs(dy) < 60 || Math.abs(dy) <= Math.abs(dx)) return
    if (dy < 0) nextSeg()
    else prevSeg()
  }

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      closable={false}
      title={null}
      width="100%"
      destroyOnHidden
      // 全屏铺满且**零 padding**：antd v6 无 fullscreen 属性，用样式把弹窗拉满视口。
      // ⚠️ antd v6 的弹窗内边距/圆角在 **.ant-modal-container** 上（contentPadding = 16px 24px），
      //    不是 .ant-modal-content —— 只清 content 会残留一圈边（视频四周有白边就是这么来的）。
      //    故 wrap / modal / container / content / body 五层一起清零。
      className="[&_.ant-modal-wrap]:!p-0 [&_.ant-modal]:!w-full [&_.ant-modal]:!max-w-none [&_.ant-modal]:!m-0 [&_.ant-modal]:!p-0 [&_.ant-modal]:!pb-0 [&_.ant-modal]:!h-full [&_.ant-modal]:!top-0 [&_.ant-modal-container]:!p-0 [&_.ant-modal-container]:!rounded-none [&_.ant-modal-container]:!h-full [&_.ant-modal-container]:!bg-transparent [&_.ant-modal-content]:!h-full [&_.ant-modal-content]:!p-0 [&_.ant-modal-content]:!rounded-none [&_.ant-modal-body]:!h-full [&_.ant-modal-body]:!p-0"
    >
      <div
        style={{
          width: '100%',
          height: '100%',
          background: '#000',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          position: 'relative',
          overflow: 'hidden',
        }}
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
      >
        {cur && (
          <video
            ref={videoRef}
            key={cur.url}
            src={cur.url}
            autoPlay
            playsInline
            // 原生操作条一律不要：controls 不加（会盖住视频并抢手势）
            onClick={togglePlay}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            // 一段播完自动播下一段
            onEnded={() => {
              if (idx < total - 1) nextSeg()
            }}
            style={{ width: '100%', height: '100%', objectFit: 'contain' }}
          />
        )}

        {/* 唯一的按钮：暂停后才出现（播放中完全隐藏） */}
        {!playing && (
          <button
            type="button"
            onClick={togglePlay}
            aria-label="播放"
            style={{
              position: 'absolute',
              left: '50%',
              top: '50%',
              transform: 'translate(-50%, -50%)',
              width: 64,
              height: 64,
              borderRadius: '50%',
              border: 'none',
              background: 'rgba(0,0,0,0.45)',
              color: '#fff',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
            }}
          >
            <Play size={26} fill="#fff" />
          </button>
        )}

        {/* 段序指示（纯文字，不是按钮）：与播放按钮同规则——播放时隐藏，暂停才显示 */}
        {!playing && (
          <div
            style={{
              position: 'absolute',
              top: 14,
              left: 0,
              right: 0,
              textAlign: 'center',
              color: 'rgba(255,255,255,0.72)',
              fontSize: 12,
              pointerEvents: 'none',
            }}
          >
            第 {idx + 1} / {total} 段{cur?.title ? ` · ${cur.title}` : ''}
          </div>
        )}
      </div>
    </Modal>
  )
}
