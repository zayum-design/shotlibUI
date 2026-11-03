import { useEffect, useState } from 'react'
import { ConfigProvider, Typography, theme as antdTheme } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { useThemeStore } from '@/shared/stores/themeStore'
import { usePilotStore, PILOT_LS_PROJECT_KEY } from '@/modules/create/drama/pilot/persistence/projectStore'
import ProjectList from '@/modules/create/drama/pilot/home/ProjectList'
import EpisodeList from '@/modules/create/drama/pilot/home/EpisodeList'
import Wizard from '@/modules/create/drama/pilot/steps/Wizard'
import './pilotMobile.css'

export default function App() {
  // creator 全局主题（暗黑/亮色），与整个站点同步切换
  const theme = useThemeStore((s) => s.theme)
  // 会话开关：false=项目列表首页；true=创作向导；episodeSelectOpen=分集选择页（与 sessionOpen 互斥）
  const sessionOpen = usePilotStore((s) => s.sessionOpen)
  const episodeSelectOpen = usePilotStore((s) => s.episodeSelectOpen)
  // 启动恢复标记：刷新后先按 localStorage 里的项目 id 从服务端载入，再决定渲染哪个页面
  const [booting, setBooting] = useState(true)

  useEffect(() => {
    let cancelled = false
    const raw = localStorage.getItem(PILOT_LS_PROJECT_KEY)
    if (!raw) {
      setBooting(false)
      return
    }
    try {
      const saved = JSON.parse(raw)
      if (!saved?.projectId) {
        setBooting(false)
        return
      }
      console.log('[pilot] 刷新恢复会话, 按项目id载入:', saved.projectId)
      usePilotStore
        .getState()
        .loadProject(saved.projectId, saved.projectName ?? '')
        .then(async () => {
          // 刷新前若在创作中（有记住的集号），直接回到该集，不再走分集选择页
          const st = usePilotStore.getState()
          if (saved.currentEpisodeNumber && st.episodeIdMap[saved.currentEpisodeNumber]) {
            await st.selectEpisode(saved.currentEpisodeNumber)
          }
        })
        .catch((e) => {
          console.error('[pilot] 刷新恢复项目失败（项目可能已删除）:', e)
          // 恢复失败：清掉标记留在首页，避免每次刷新都重复失败请求
          localStorage.removeItem(PILOT_LS_PROJECT_KEY)
        })
        .finally(() => {
          if (!cancelled) setBooting(false)
        })
    } catch (e) {
      console.warn('[pilot] 恢复标记解析失败:', e)
      localStorage.removeItem(PILOT_LS_PROJECT_KEY)
      setBooting(false)
    }
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <ConfigProvider
      locale={zhCN}
      // 接入 creator 全局主题（/pilot 路由在 App.tsx 的 ConfigProvider 之外，须自带；
      // token 口径对照 src/app/App.tsx:322-329）
      theme={{
        algorithm: theme === 'dark' ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        token: {
          colorBgContainer: theme === 'dark' ? '#1a1a24' : '#ffffff',
          colorBgElevated: theme === 'dark' ? '#252532' : '#f1f5f9',
          colorBorder: theme === 'dark' ? '#2e2e3d' : '#e2e8f0',
          colorText: theme === 'dark' ? '#f1f1f4' : '#1e293b',
          colorTextSecondary: theme === 'dark' ? '#9ca3af' : '#64748b',
        },
      }}
    >
      <div className="pilot-root">
      {booting ? (
        <div style={{ padding: 48, textAlign: 'center' }}>
          <Typography.Text type="secondary">正在载入项目…</Typography.Text>
        </div>
      ) : sessionOpen ? (
        <Wizard />
      ) : episodeSelectOpen ? (
        <EpisodeList />
      ) : (
        <ProjectList />
      )}
      </div>
    </ConfigProvider>
  )
}
