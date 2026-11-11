import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Card, Empty, Space, Tag, Typography, message } from 'antd'
import { PlaySquareOutlined } from '@ant-design/icons'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'
import FullscreenVideoPlayer from '@/modules/create/drama/pilot/components/FullscreenVideoPlayer'
import { runTask } from '@/modules/create/drama/pilot/tasks/taskStore'
import { composeEpisodeVideosApi } from '@/modules/create/drama/pilot/api/episodeApi'
import { getEpisodeVideoUrl } from '@/modules/create/drama/pilot/utils/episodeVideo'

/**
 * 步骤13：合并预览（片段连看 + 合成整集）
 *
 * 与步骤12 配套：步骤12 只负责逐片段生成视频；本步骤负责「合并」——
 *  ① **连看**（合并预览）：按时间线顺序逐段播放已就绪的片段视频，不做真实拼接；
 *  ② **合成整集**：真实拼接（后端 FFmpeg），与 PC VideoCompose 同口径。
 *
 * 交互（用户 2026-11-07 明确要求）：
 *  - 默认落在**第 1 个片段**；
 *  - **点击视频** → 打开全屏播放器并自动播放（播放器内只有播放/暂停一个按钮、
 *    不显示浏览器原生操作条，上滑下一段/下滑上一段）；
 *  - 页面下方：合并预览按钮（连续播放全部已就绪片段）+ 合成整集按钮 + 已合成成片播放器。
 */
export default function StepMergePreview() {
  const {
    currentStep, gotoStep, markStepDone, projectId, episodes,
    composedVideoUrl, setOption, saveEpisodeData, saveProjectData,
  } = usePilotStore()
  /** 当前播放的片段下标（默认第 1 个片段） */
  const [idx, setIdx] = useState(0)
  /** 全屏播放器开关（点卡片里的视频进入） */
  const [playerOpen, setPlayerOpen] = useState(false)
  /** 合并预览（连续播放全部）开关 */
  const [previewOpen, setPreviewOpen] = useState(false)
  /** 合成整集进行中 */
  const [composing, setComposing] = useState(false)
  /** 滑动标记：本次手势是滑动 → 不再触发点击（避免滑动切段时误开全屏） */
  const swipedRef = useRef(false)
  /** 触摸起点（滑动手势判定） */
  const touchXY = useRef<{ x: number; y: number } | null>(null)

  /**
   * 已就绪片段（与步骤12 同口径：过滤软删除 + 有视频 URL，按时间线顺序）。
   * index 为该片段在**可见**列表中的序号（与 PC readySegments 一致）。
   * 取址走 getEpisodeVideoUrl（当前地址优先，回退历史最后一条），与 PC 一致。
   */
  const readySegments = useMemo(() => {
    const visible = episodes.filter((e) => !e.deleted)
    return visible
      .map((e, i) => ({ url: getEpisodeVideoUrl(e), title: e.title, index: i }))
      .filter((s) => !!s.url)
  }, [episodes])

  /** 全部可见片段是否都已出视频（合成整集的前置条件） */
  const allGenerated = useMemo(() => {
    const visible = episodes.filter((e) => !e.deleted)
    return visible.length > 0 && visible.every((e) => !!getEpisodeVideoUrl(e))
  }, [episodes])

  /**
   * 合成整集（真实拼接，后端 FFmpeg；与 PC VideoCompose 同口径）：
   * 过滤软删除片段 + 只取有视频的片段，按时间线顺序提交。
   */
  const handleCompose = async () => {
    if (!projectId) return
    setComposing(true)
    try {
      const data = await runTask<{ videoUrl: string }>({
        type: 'compose',
        name: '合成整集视频',
        submit: () => {
          // 提交时取最新 store 状态（防闭包滞后）
          const eps = usePilotStore.getState().episodes
          return composeEpisodeVideosApi({
            segments: eps
              .filter((e) => !e.deleted && getEpisodeVideoUrl(e))
              .map((e) => ({ videoUrl: getEpisodeVideoUrl(e) })),
            projectId,
          })
        },
      })
      setOption('composedVideoUrl', data.videoUrl)
      // composedVideoUrl 落分集数据 + 视频模型选择落项目数据
      await saveEpisodeData()
      await saveProjectData()
      message.success('整集视频合成完成')
      markStepDone(12)
      console.log('[pilot-step-13] 整集合成完成:', data.videoUrl)
    } catch (e) {
      message.error(`合成失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setComposing(false)
    }
  }

  // 片段集合变化（重新生成/删除）时把下标夹回合法范围；默认落回第 1 个片段
  useEffect(() => {
    setIdx((cur) => (cur >= readySegments.length ? 0 : cur))
  }, [readySegments.length])

  const total = readySegments.length
  const cur = readySegments[idx]

  /** 切换到指定片段（越界夹回） */
  const gotoSeg = (target: number) => {
    if (total === 0) return
    const n = Math.min(Math.max(target, 0), total - 1)
    setIdx(n)
    console.log('[pilot-step-13] 切换片段:', n + 1, '/', total, readySegments[n]?.title ?? '')
  }
  const prevSeg = () => gotoSeg(idx - 1)
  const nextSeg = () => gotoSeg(idx + 1)

  /** 触摸起点记录 */
  const onTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0]
    swipedRef.current = false
    touchXY.current = t ? { x: t.clientX, y: t.clientY } : null
  }

  /** 滑动手势结束：上滑 → 下一段；下滑 → 上一段（滑动不触发点击，避免误开全屏） */
  const onTouchEnd = (e: React.TouchEvent) => {
    const start = touchXY.current
    touchXY.current = null
    if (!start) return
    const t = e.changedTouches[0]
    if (!t) return
    const dx = t.clientX - start.x
    const dy = t.clientY - start.y
    // 垂直位移不足 60px 或以横向为主 → 视为拖动/滑动，不切换片段
    if (Math.abs(dy) < 60 || Math.abs(dy) <= Math.abs(dx)) return
    swipedRef.current = true
    if (dy < 0) nextSeg()
    else prevSeg()
  }

  /** 点击视频 → 打开全屏播放器并自动播放（滑动刚结束时忽略本次点击） */
  const openPlayer = () => {
    if (swipedRef.current) {
      swipedRef.current = false
      return
    }
    setPlayerOpen(true)
  }

  if (total === 0) {
    return (
      <div>
        <Typography.Title level={5}>步骤 13 · 合并预览</Typography.Title>
        <Empty description="本集还没有已生成的片段视频，请先回到「视频生成」步骤生成片段">
          <Button type="primary" onClick={() => gotoStep(currentStep - 1)}>
            返回视频生成
          </Button>
        </Empty>
      </div>
    )
  }

  return (
    <div>
      <Typography.Title level={5}>步骤 13 · 合并预览</Typography.Title>

      <Card
        title={`第 ${idx + 1} / ${total} 段${cur?.title ? ` · ${cur.title}` : ''}`}
        extra={<Tag color="blue">上滑下一段 · 下滑上一段</Tag>}
      >
        <div style={{ display: 'flex', justifyContent: 'center', position: 'relative' }}>
          <video
            key={cur.url}
            src={cur.url}
            autoPlay
            playsInline
            preload="metadata"
            // 原生操作条一律不要（会盖住画面并抢手势）；点击画面 → 全屏播放
            onClick={openPlayer}
            onTouchStart={onTouchStart}
            onTouchEnd={onTouchEnd}
            style={{
              width: '100%',
              maxWidth: 420,
              maxHeight: '62vh',
              borderRadius: 12,
              background: '#000',
              cursor: 'pointer',
              touchAction: 'none',
            }}
          />
          {/* 点击提示（纯文字，pointer-events:none 不挡点击） */}
          <div
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 10,
              textAlign: 'center',
              color: 'rgba(255,255,255,0.85)',
              fontSize: 12,
              pointerEvents: 'none',
              textShadow: '0 1px 3px rgba(0,0,0,0.6)',
            }}
          >
            点击视频全屏播放
          </div>
        </div>

        {/* 片段切换（页面级导航，非播放器按钮） */}
        <Space wrap style={{ marginTop: 12, width: '100%', justifyContent: 'center' }}>
          <Button disabled={idx === 0} onClick={prevSeg}>
            上一段
          </Button>
          <Button disabled={idx >= total - 1} onClick={nextSeg}>
            下一段
          </Button>
        </Space>
      </Card>

      {/* 下方：合并预览（连续播放全部已就绪片段）+ 合成整集（真实拼接）+ 已合成成片 */}
      <Space direction="vertical" style={{ marginTop: 16, width: '100%' }}>
        <Button
          type="primary"
          block
          size="large"
          icon={<PlaySquareOutlined />}
          onClick={() => setPreviewOpen(true)}
        >
          合并预览（{total}）
        </Button>
        <Button
          block
          size="large"
          loading={composing}
          disabled={!allGenerated || !!composedVideoUrl}
          onClick={handleCompose}
        >
          {composedVideoUrl ? '重新合成整集' : '合成整集'}
        </Button>
        {composedVideoUrl && (
          <div>
            <Typography.Text type="secondary">整集成片（已合成）</Typography.Text>
            <video
              src={composedVideoUrl}
              controls
              playsInline
              style={{
                width: '100%',
                maxWidth: 420,
                borderRadius: 12,
                background: '#000',
                marginTop: 8,
              }}
            />
          </div>
        )}
        <Space>
          <Button onClick={() => gotoStep(currentStep - 1)}>上一步</Button>
        </Space>
      </Space>

      {/* 全屏播放器：点卡片视频进入；合并预览按钮进入（连续播放，播完自动下一段） */}
      <FullscreenVideoPlayer
        open={playerOpen}
        segments={readySegments}
        startIdx={idx}
        onClose={() => setPlayerOpen(false)}
      />
      <FullscreenVideoPlayer
        open={previewOpen}
        segments={readySegments}
        startIdx={0}
        onClose={() => setPreviewOpen(false)}
      />
    </div>
  )
}
