import { useEffect, useState } from 'react'
import { ConfigProvider, Typography } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { usePilotStore, PILOT_LS_PROJECT_KEY } from '@/persistence/projectStore'
import ProjectList from '@/home/ProjectList'
import EpisodeList from '@/home/EpisodeList'
import Wizard from '@/steps/Wizard'

export default function App() {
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
    <ConfigProvider locale={zhCN}>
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
    </ConfigProvider>
  )
}
