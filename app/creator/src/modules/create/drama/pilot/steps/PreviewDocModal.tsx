import { Modal, Typography, Tabs, theme as antdTheme } from 'antd'
import { useIsMobile } from '@/modules/create/drama/pilot/hooks/useIsMobile'

export interface PreviewDoc {
  local?: { endpoint?: string; body?: unknown }
  remote?: { baseUrl?: string; method?: string; headers?: Record<string, unknown>; body?: unknown; apiDocUrl?: string }
  apiDocUrl?: string
}

/** 预览将发往模型的请求文档（preview=true 响应；确认门的第一道展示） */
export default function PreviewDocModal(props: { open: boolean; title: string; doc: PreviewDoc | null; onCancel: () => void }) {
  const { token } = antdTheme.useToken()
  const isMobile = useIsMobile()
  const items = [
    props.doc?.remote && {
      key: 'remote',
      label: '厂商请求（将真实发出）',
      children: <pre style={{ maxHeight: 480, overflow: 'auto', background: token.colorFillTertiary, padding: 12, borderRadius: 8 }}>{JSON.stringify(props.doc.remote, null, 2)}</pre>,
    },
    props.doc?.local && {
      key: 'local',
      label: '本端点请求',
      children: <pre style={{ maxHeight: 480, overflow: 'auto', background: token.colorFillTertiary, padding: 12, borderRadius: 8 }}>{JSON.stringify(props.doc.local, null, 2)}</pre>,
    },
  ].filter(Boolean) as { key: string; label: string; children: React.ReactNode }[]

  return (
    <Modal open={props.open} title={<Typography.Text strong>请求预览 · {props.title}</Typography.Text>} onCancel={props.onCancel} footer={null} width={760}>
      <Typography.Paragraph type="secondary">以下为确认后将发往模型的真实请求（preview 模式未执行、未扣费）。确认无误后关闭本窗口并点「确认生成」。</Typography.Paragraph>
      <Tabs items={items} />
    </Modal>
  )
}
