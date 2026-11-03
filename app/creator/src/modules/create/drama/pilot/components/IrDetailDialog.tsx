import { useEffect, useState } from 'react'
import { Alert, Button, Input, Modal, Space, Spin, Typography, message } from 'antd'
import { fetchH3IrDetailApi, type EpisodeIrDetail } from '@/modules/create/drama/pilot/api/episodeApi'

/**
 * IR 提示词优化详情弹窗（对齐 creator IrDetailDialog 的信息架构，antd 版）：
 * - 状态行：状态/类型(modelVariant)/后端(backend)/时长/比例/添加/更新时间
 * - 上半：原始提示词；下半：IR 优化后提示词（只读）
 * - 「重新 IR 优化」按钮：由父组件传入动作（强制重跑），父组件跟踪真实终态并刷新标识
 */
export default function IrDetailDialog(props: {
  open: boolean
  episodeId: string
  episodeTitle?: string
  onClose: () => void
  /** 重新 IR 优化动作（已受理即返回，真实终态由父组件轮询跟踪） */
  onReoptimize: () => void
}) {
  const [detail, setDetail] = useState<EpisodeIrDetail | null | undefined>(undefined)

  useEffect(() => {
    if (!props.open) return
    let cancelled = false
    setDetail(undefined)
    fetchH3IrDetailApi(props.episodeId)
      .then((res) => {
        if (!cancelled) setDetail(res.data ?? null)
      })
      .catch((e) => {
        console.warn('[pilot] IR详情加载失败', e)
        if (!cancelled) setDetail(null)
      })
    return () => {
      cancelled = true
    }
  }, [props.open, props.episodeId])

  const formatTime = (iso?: string) => (iso ? new Date(iso).toLocaleString('zh-CN') : '-')

  return (
    <Modal
      open={props.open}
      maskClosable={false}
      onCancel={props.onClose}
      title={`IR 提示词优化详情${props.episodeTitle ? ` · ${props.episodeTitle}` : ''}`}
      width="min(860px, 100%)"
      footer={
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {detail
            ? `状态：${detail.irProcessed ? '已优化' : '待优化'} · 类型 ${detail.modelVariant} · 后端 ${detail.backend} · ${detail.duration}s${detail.ratio ? ` · ${detail.ratio}` : ''} · 添加 ${formatTime(detail.createdAt)} · 更新 ${formatTime(detail.updatedAt)}`
            : ''}
        </Typography.Text>
      }
    >
      {detail === undefined ? (
        <div style={{ textAlign: 'center', padding: '32px 0' }}>
          <Spin tip="加载中…" />
        </div>
      ) : detail === null ? (
        <Alert type="warning" showIcon message="该片段暂无 IR 优化记录" description="可点击下方按钮执行优化" />
      ) : (
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
          {!detail.irProcessed && (
            <Alert type="warning" showIcon message="待优化" description="IR 优化尚未完成，可点击下方按钮重新优化" />
          )}
          <div>
            <Typography.Text strong>原始提示词</Typography.Text>
            <pre
              style={{
                maxHeight: 220,
                overflow: 'auto',
                background: 'rgba(128,128,128,0.12)',
                padding: 12,
                borderRadius: 8,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                marginTop: 4,
              }}
            >
              {detail.originalPrompt || '（空）'}
            </pre>
          </div>
          <div>
            <Typography.Text strong>IR 优化后提示词</Typography.Text>
            <Input.TextArea value={detail.processedPrompt || ''} readOnly rows={10} style={{ marginTop: 4, fontFamily: 'monospace' }} />
          </div>
          <Button
            onClick={() => {
              props.onReoptimize()
              message.info('已受理重新优化，进度见任务中心与标识')
            }}
          >
            重新 IR 优化
          </Button>
        </Space>
      )}
    </Modal>
  )
}
