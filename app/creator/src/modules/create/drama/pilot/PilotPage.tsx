import { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { Typography } from 'antd'
import { redeemMobileTicket } from '@/modules/create/drama/mobile/api/mobileApi'
import { listProjectsApi } from './api/projectApi'
import { usePilotStore } from './persistence/projectStore'
import PilotApp from './PilotApp'

/**
 * pilot 模块路由页（/pilot/:projectId?）
 *
 * - 二维码 URL 携带 ?t=ticket：先兑换免登票据（后端种跨子域登录 cookie，与 mobile 同机制），
 *   成功后 history.replaceState 去参（防刷新重放）；开源版无登录体系时兑换可能失败，
 *   此时继续按 pilot-local 直通 token 走（本地开发场景照常可用）
 * - 路由带 :projectId：启动直接按 id 载入该项目（项目名从项目列表查）；
 *   无则走 PilotApp 内的 localStorage 恢复逻辑
 */
export default function PilotPage() {
  const { projectId } = useParams<{ projectId: string }>()
  const [gateReady, setGateReady] = useState(false)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      // 1) 免登票据兑换（与 mobile 同口径，失败不阻断：开源版本地直通）
      const searchParams = new URLSearchParams(window.location.search)
      const ticket = searchParams.get('t')
      if (ticket) {
        try {
          await redeemMobileTicket(ticket)
        } catch (e) {
          console.warn('[pilot] 票据兑换失败（继续按本地直通处理）', e)
        }
        // 去参，防止刷新重放已消费票据
        window.history.replaceState(null, '', projectId ? `/pilot/${projectId}` : '/pilot')
      }

      // 2) 路由带项目 id：直接从列表查到项目名并载入（覆盖 LS 恢复，实现二维码直达）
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
      if (!cancelled) setGateReady(true)
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])

  if (!gateReady) {
    return (
      <div style={{ padding: 48, textAlign: 'center' }}>
        <Typography.Text type="secondary">正在进入 pilot 全流程创作…</Typography.Text>
      </div>
    )
  }
  return <PilotApp />
}
