import { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { Typography } from 'antd'
import { listProjectsApi } from './api/projectApi'
import { usePilotStore } from './persistence/projectStore'
import PilotApp from './PilotApp'

/**
 * pilot 模块路由页（/pilot/:projectId?）
 *
 * - 路由带 :projectId：按 id 载入该项目（项目名从项目列表查）；
 *   无则走 PilotApp 内的 localStorage 恢复逻辑
 * - 无登录直通：固定本地用户 uid=1，扫码入口直接打开 /pilot/:projectId，无票据兑换
 */
export default function PilotPage() {
  const { projectId } = useParams<{ projectId: string }>()
  const [projectLoaded, setProjectLoaded] = useState(false)

  useEffect(() => {
    if (projectLoaded) return
    let cancelled = false
    ;(async () => {
      if (projectId) {
        try {
          const res = await listProjectsApi('active')
          const raw = res.data as any
          const list = Array.isArray(raw) ? raw : (raw?.items ?? raw?.list ?? [])
          const target = (list as any[]).find((p) => p.id === projectId)
          await usePilotStore.getState().loadProject(projectId, target?.name ?? '')
          await usePilotStore.getState().ensureModelsLoaded()
          console.log('[pilot] 按路由项目id载入:', projectId, target?.name ?? '')
        } catch (e) {
          console.error('[pilot] 按项目id载入失败，退回项目列表:', e)
        }
      }
      if (!cancelled) setProjectLoaded(true)
    })()
    return () => {
      cancelled = true
    }
  }, [projectLoaded, projectId])

  if (!projectLoaded) {
    return (
      <div style={{ padding: 48, textAlign: 'center' }}>
        <Typography.Text type="secondary">正在载入项目…</Typography.Text>
      </div>
    )
  }
  return <PilotApp />
}
