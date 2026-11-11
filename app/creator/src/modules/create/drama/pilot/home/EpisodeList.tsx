import { useState } from 'react'
import { Button, Card, List, Space, Tag, Typography, message, Empty, Skeleton } from 'antd'
import { PlusOutlined, PlayCircleOutlined } from '@ant-design/icons'
import { useIsMobile } from '@/modules/create/drama/pilot/hooks/useIsMobile'
import PilotHeader from './PilotHeader'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'

/**
 * 分集选择页：项目载入后先选分集再进入创作流程。
 * 每集数据隔离（剧本/片段/视频），角色/场景/道具为项目级共享。
 */
export default function EpisodeList() {
  const { projectName, episodeRows, selectEpisode, createEpisode } = usePilotStore()
  const isMobile = useIsMobile()
  const [entering, setEntering] = useState<number | null>(null)
  const [creating, setCreating] = useState(false)

  const episodes = [...episodeRows].sort((a: any, b: any) => (a?.episode_number ?? 0) - (b?.episode_number ?? 0))

  const handleEnter = async (n: number) => {
    setEntering(n)
    try {
      await selectEpisode(n)
    } catch (e) {
      message.error(`进入分集失败：${e instanceof Error ? e.message : String(e)}`)
      setEntering(null)
    }
  }

  const handleCreate = async () => {
    setCreating(true)
    try {
      await createEpisode()
    } catch (e) {
      message.error(`新增分集失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setCreating(false)
    }
  }

  return (
    <div>
      <PilotHeader />
      <div style={{ maxWidth: 880, margin: '48px auto', padding: '0 24px' }}>
      <Card
        title={
          <Space>
            <Typography.Title level={4} style={{ margin: 0 }}>{projectName || '未命名项目'}</Typography.Title>
            <Typography.Text type="secondary">选择分集进入创作流程</Typography.Text>
          </Space>
        }
        extra={
          isMobile ? (
            <Button type="primary" icon={<PlusOutlined />} loading={creating} onClick={handleCreate} aria-label="新增分集" />
          ) : (
            <Button type="primary" icon={<PlusOutlined />} loading={creating} onClick={handleCreate}>
              新增分集
            </Button>
          )
        }
      >
        {episodes.length === 0 ? (
          <Empty description="暂无分集，点击右上角「新增分集」开始">
            <Button type="primary" icon={<PlusOutlined />} loading={creating} onClick={handleCreate}>新增分集</Button>
          </Empty>
        ) : (
          <List
            dataSource={episodes}
            renderItem={(ep: any) => (
              /* 按钮独占整行（2026-11-07 用户要求）：原先放在 List.Item 的 actions 列，
                 挤在条目右侧、窄屏点击区域很小；现改为条目内容下方整行 block 按钮 */
              <List.Item style={{ display: 'block' }}>
                <List.Item.Meta
                  title={
                    <Space>
                      第 {ep.episode_number} 集
                      {/* title 默认即「第N集」，与前面的集号重复时不再显示 */}
                      {ep.title && !new RegExp(`^第\\s*${ep.episode_number}\\s*集$`).test(ep.title) && (
                        <Typography.Text type="secondary">{ep.title}</Typography.Text>
                      )}
                      {ep.status && <Tag>{ep.status}</Tag>}
                    </Space>
                  }
                  description={
                    <Typography.Text type="secondary">
                      更新于 {ep.updated_at ? new Date(ep.updated_at).toLocaleString('zh-CN') : '-'}
                    </Typography.Text>
                  }
                />
                <Button
                  type="primary"
                  block
                  size="large"
                  icon={<PlayCircleOutlined />}
                  loading={entering === ep.episode_number}
                  disabled={entering !== null && entering !== ep.episode_number}
                  onClick={() => handleEnter(ep.episode_number)}
                  style={{ marginTop: 10 }}
                >
                  进入创作
                </Button>
              </List.Item>
            )}
          />
        )}
        {!entering && episodes.length === 0 && <Skeleton active paragraph={{ rows: 2 }} style={{ display: 'none' }} />}
        <Typography.Paragraph type="secondary" style={{ marginTop: 16, marginBottom: 0 }}>
          提示：每集剧本/片段/视频各自独立保存；角色、场景、道具为项目级资产，跨集共享。
        </Typography.Paragraph>
      </Card>
      </div>
    </div>
  )
}
