import { Drawer, List, Tag, Button, Space, Typography, Popconfirm, Badge, Tooltip } from 'antd'
import { DeleteOutlined } from '@ant-design/icons'
import { useTaskStore, cancelTask, type TaskEntry } from './taskStore'

/** 任务面板：全局抽屉，实时展示状态/排队位次/ETA/耗时/已查询次数 */
export default function TaskPanel() {
  const { tasks, panelOpen, setPanelOpen, removeTask, clearFinished } = useTaskStore()

  const statusTag = (t: TaskEntry) => {
    switch (t.status) {
      case 'completed': return <Tag color="success">已完成</Tag>
      case 'failed': return <Tag color="error">失败</Tag>
      case 'cancelled': return <Tag>已取消</Tag>
      case 'polling': return <Tag color="processing">轮询中</Tag>
      case 'running': return <Tag color="processing">执行中</Tag>
      default: return <Tag>等待中</Tag>
    }
  }

  const elapsed = (t: TaskEntry) => {
    const ms = (t.status === 'running' || t.status === 'polling' ? Date.now() : t.updatedAt) - t.createdAt
    const s = Math.floor(ms / 1000)
    return s >= 60 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${s} 秒`
  }

  return (
    <Drawer
      title={<Space><Badge status={tasks.some((t) => t.status === 'running' || t.status === 'polling') ? 'processing' : 'default'} />任务中心</Space>}
      open={panelOpen}
      onClose={() => setPanelOpen(false)}
      width={420}
      extra={<Button size="small" onClick={clearFinished}>清空已完成</Button>}
    >
      <List
        dataSource={tasks}
        locale={{ emptyText: '暂无任务' }}
        renderItem={(t) => (
          <List.Item
            actions={[
              (t.status === 'running' || t.status === 'polling' || t.status === 'pending') && (
                <Popconfirm key="cancel" title="确认取消该任务？" onConfirm={() => cancelTask(t.id)}>
                  <Button size="small">取消</Button>
                </Popconfirm>
              ),
              (t.status === 'failed' || t.status === 'completed' || t.status === 'cancelled') && (
                <Button key="rm" size="small" type="text" icon={<DeleteOutlined />} onClick={() => removeTask(t.id)} />
              ),
            ]}
          >
            <List.Item.Meta
              title={<Space>{statusTag(t)}<Typography.Text strong>{t.name}</Typography.Text></Space>}
              description={
                <Space direction="vertical" size={2}>
                  {t.metadata.queue?.state === 'queued' && (
                    <Typography.Text type="secondary">
                      排队中（第 {t.metadata.queue.position ?? '-'} 位 · 共 {t.metadata.queue.waitingCount} 个）
                      {t.metadata.queue.etaSeconds != null && ` · 预计还需约 ${t.metadata.queue.etaSeconds}s`}
                    </Typography.Text>
                  )}
                  {t.metadata.stage && <Typography.Text type="secondary">{t.metadata.stage}</Typography.Text>}
                  <Typography.Text type="secondary">
                    耗时 {elapsed(t)}
                    {(t.type === 'episode-video') && ` · 已查询 ${t.pollCount} 次`}
                  </Typography.Text>
                  {t.error && (
                    <Tooltip title={t.error}>
                      <Typography.Text type="danger" ellipsis style={{ maxWidth: 340 }}>{t.error}</Typography.Text>
                    </Tooltip>
                  )}
                </Space>
              }
            />
          </List.Item>
        )}
      />
    </Drawer>
  )
}
