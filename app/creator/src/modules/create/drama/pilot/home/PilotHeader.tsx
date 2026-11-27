import { useEffect } from 'react'
import { Button, Layout, Typography, Tooltip, theme as antdTheme } from 'antd'
import {
  AppstoreOutlined, HomeOutlined,
} from '@ant-design/icons'
import { ThemeToggle } from '@/shared/components/ui/ThemeToggle'
import { usePilotStore } from '@/modules/create/drama/pilot/persistence/projectStore'
import { useIsMobile } from '@/modules/create/drama/pilot/hooks/useIsMobile'
import { useProjectEditLockStore } from '@/shared/stores/projectEditLockStore'
import { ProjectReadOnlyBanner } from '@/shared/components/ui/ProjectReadOnlyBanner'

/**
 * pilot 统一头部（步骤向导页与分集选择页共用）：
 * shotlib pilot 标题 + 项目名 + [任务中心][主题切换][返回分集?][返回项目列表]
 * - 任务中心：手机=图标按钮，桌面=文字按钮（右上角必备入口）
 * - 返回分集：仅在向导页且存在多集时展示（分集页自身不展示）
 */
export default function PilotHeader(props: { showBackToEpisodes?: boolean }) {
  const { token } = antdTheme.useToken()
  const isMobile = useIsMobile()
  const { projectId, projectName, episodeIdMap, backToEpisodes } = usePilotStore()

  useEffect(() => {
    if (projectId) void useProjectEditLockStore.getState().load(projectId)
    else useProjectEditLockStore.getState().clear()
  }, [projectId])

  return (
    <>
    <ProjectReadOnlyBanner />
    <Layout.Header
      className="pilot-header"
      style={{
        background: token.colorBgContainer,
        // 显式高度：独立使用时（分集页等非 Layout 上下文）ant-layout-header 的高度 token 可能不生效被压扁
        height: 56,
        lineHeight: '56px',
        padding: isMobile ? '0 8px' : '0 24px',
        display: 'flex',
        alignItems: 'center',
        gap: isMobile ? 8 : 16,
      }}
    >
      <Typography.Title level={4} className="pilot-header-title" style={{ margin: 0 }}>shotlib pilot</Typography.Title>
      {projectId && !isMobile && (
        <Typography.Text type="secondary">项目：{projectName}（{projectId.slice(0, 8)}…）</Typography.Text>
      )}
      {projectId && isMobile && (
        <Typography.Text
          type="secondary"
          style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 90 }}
        >
          {projectName}
        </Typography.Text>
      )}
      <span style={{ marginLeft: 'auto' }} />
      {/* 暗黑/亮色切换（creator 全局 themeStore，与整站同步） */}
      <ThemeToggle />
      {props.showBackToEpisodes && Object.keys(episodeIdMap).length > 0 &&
        (isMobile ? (
          <Tooltip title="返回分集">
            <Button icon={<AppstoreOutlined />} onClick={() => backToEpisodes()} />
          </Tooltip>
        ) : (
          <Button icon={<AppstoreOutlined />} onClick={() => backToEpisodes()}>返回分集</Button>
        ))}
      {isMobile ? (
        <Tooltip title="返回项目列表">
          <Button icon={<HomeOutlined />} onClick={() => usePilotStore.getState().resetSession()} />
        </Tooltip>
      ) : (
        <Button onClick={() => usePilotStore.getState().resetSession()}>返回项目列表</Button>
      )}
    </Layout.Header>
    </>
  )
}
