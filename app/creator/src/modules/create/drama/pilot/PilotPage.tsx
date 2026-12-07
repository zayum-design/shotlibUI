import { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { Typography } from 'antd'
import { redeemMobileTicket } from '@/modules/create/drama/mobile/api/mobileApi'
import { listProjectsApi } from './api/projectApi'
import { usePilotStore } from './persistence/projectStore'
import PilotApp from './PilotApp'

/**
 * 票据兑换（模块级单例）
 *
 * 必须单例：React StrictMode 下 effect 会「挂载→卸载→再挂载」跑两遍，
 * 而扫码票据是**一次性**的 —— 跑两遍会出现「第二次 TICKET_USED」。
 * 用模块级 promise 保证整页只兑换一次。
 */
let pilotSessionPromise: Promise<boolean> | null = null

function ensurePilotSession(projectId?: string): Promise<boolean> {
  if (!pilotSessionPromise) {
    pilotSessionPromise = (async () => {
      const searchParams = new URLSearchParams(window.location.search)
      const ticket = searchParams.get('t')
      if (ticket) {
        try {
          await redeemMobileTicket(ticket)
        } catch (e) {
          console.warn('[pilot] 票据兑换失败', e)
        }
        // 去参，防止刷新重放已消费票据
        window.history.replaceState(null, '', projectId ? `/pilot/${projectId}` : '/pilot')
      }
      // 开源版无登录：票据兑换失败不阻断，直接进入创作
      return true
    })()
  }
  return pilotSessionPromise
}

/**
 * pilot 模块路由页（/pilot/:projectId?）
 *
 * - 二维码 URL 携带 ?t=ticket：先兑换票据，成功后 history.replaceState 去参（防刷新重放）；
 *   兑换失败不阻断
 * - 路由带 :projectId：按 id 载入该项目（项目名从项目列表查）；
 *   无则走 PilotApp 内的 localStorage 恢复逻辑
 */
export default function PilotPage() {
  const { projectId } = useParams<{ projectId: string }>()
  const [sessionChecked, setSessionChecked] = useState(false)
  const [projectLoaded, setProjectLoaded] = useState(false)

  // 1) 票据兑换（模块级单例，StrictMode 双跑也只执行一次）
  useEffect(() => {
    let cancelled = false
    void ensurePilotSession(projectId).finally(() => {
      if (!cancelled) setSessionChecked(true)
    })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])

  // 2) 就绪后载入项目
  useEffect(() => {
    if (!sessionChecked || projectLoaded) return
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
  }, [sessionChecked, projectLoaded, projectId])

  if (!sessionChecked) {
    return (
      <div style={{ padding: 48, textAlign: 'center' }}>
        <Typography.Text type="secondary">正在进入 pilot 全流程创作…</Typography.Text>
      </div>
    )
  }
  if (!projectLoaded) {
    return (
      <div style={{ padding: 48, textAlign: 'center' }}>
        <Typography.Text type="secondary">正在载入项目…</Typography.Text>
      </div>
    )
  }
  return <PilotApp />
}
