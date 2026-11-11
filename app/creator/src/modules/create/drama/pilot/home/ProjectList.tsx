import { useEffect, useState } from 'react'
import { Button, Card, List, Space, Tag, Typography, message, Empty, Skeleton } from 'antd'
import { PlusOutlined, FolderOpenOutlined } from '@ant-design/icons'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'
import { listProjectsApi } from '@/modules/create/drama/pilot/api/projectApi'
import type { ProjectListItem } from '@/modules/create/drama/pilot/api/projectApi'

/** 首页：项目列表（与 creator 项目列表同源——pilot/creator 建的项目互相可见） */
export default function ProjectList() {
  const { openNewProject, loadProject } = usePilotStore()
  const [projects, setProjects] = useState<ProjectListItem[]>([])
  const [loading, setLoading] = useState(true)
  const [opening, setOpening] = useState<string | null>(null)

  const fetchList = async () => {
    setLoading(true)
    try {
      const res = await listProjectsApi('active')
      const raw = res.data as any
      const list: ProjectListItem[] = Array.isArray(raw) ? raw : (raw?.items ?? raw?.list ?? [])
      // 只展示短剧类项目（pilot 全流程仅适用 drama 工作流）
      setProjects(list.filter((p) => (p.category ?? 'drama') === 'drama'))
      console.log('[pilot-home] 项目列表:', list.length, '个（drama', projects.length, '）')
    } catch (e) {
      message.error(`加载项目列表失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchList()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleOpen = async (p: ProjectListItem) => {
    setOpening(p.id)
    try {
      await loadProject(p.id, p.name)
    } catch (e) {
      message.error(`打开项目失败：${e instanceof Error ? e.message : String(e)}`)
      setOpening(null)
    }
  }

  return (
    <div style={{ maxWidth: 880, margin: '48px auto', padding: '0 24px' }}>
      <Card
        title={
          <Space>
            <Typography.Title level={4} style={{ margin: 0 }}>shotlib pilot</Typography.Title>
            <Typography.Text type="secondary">短剧全流程创作 · 项目列表</Typography.Text>
          </Space>
        }
        extra={
          <Button type="primary" icon={<PlusOutlined />} onClick={openNewProject}>
            新增项目
          </Button>
        }
      >
        {loading ? (
          <Skeleton active paragraph={{ rows: 4 }} />
        ) : projects.length === 0 ? (
          <Empty description="暂无短剧项目，点击右上角「新增项目」开始创作">
            <Button type="primary" icon={<PlusOutlined />} onClick={openNewProject}>新增项目</Button>
          </Empty>
        ) : (
          <List
            dataSource={projects}
            renderItem={(p) => (
              /* 按钮独占整行（2026-11-07 用户要求）：原先放在 List.Item 的 actions 列，
                 挤在条目右侧、窄屏点击区域很小；现改为条目内容下方整行 block 按钮 */
              <List.Item style={{ display: 'block' }}>
                <List.Item.Meta
                  title={<Space>{p.name}<Tag>{p.type === 'instant' ? '即时创作' : '剧本工作流'}</Tag></Space>}
                  description={
                    <Typography.Text type="secondary">
                      {p.episode_count ? `${p.episode_count} 集 · ` : ''}
                      更新于 {p.updated_at ? new Date(p.updated_at).toLocaleString('zh-CN') : '-'}
                    </Typography.Text>
                  }
                />
                <Button
                  type="primary"
                  block
                  size="large"
                  icon={<FolderOpenOutlined />}
                  loading={opening === p.id}
                  disabled={opening !== null && opening !== p.id}
                  onClick={() => handleOpen(p)}
                  style={{ marginTop: 10 }}
                >
                  继续创作
                </Button>
              </List.Item>
            )}
          />
        )}
        <Typography.Paragraph type="secondary" style={{ marginTop: 16, marginBottom: 0 }}>
          提示：pilot 与 creator 共用同一后端与数据库，此处项目与 creator 项目列表完全一致，任一端创建/编辑互相可见。
        </Typography.Paragraph>
      </Card>
    </div>
  )
}
