import { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { Typography } from 'antd'
import { redeemMobileTicket } from '@/modules/create/drama/mobile/api/mobileApi'
import { listProjectsApi } from './api/projectApi'
import { usePilotStore } from './persistence/projectStore'
import { useAuthStore } from '@/shared/stores/authStore'
import { LoginPage } from '@/shared/components/LoginPage'
import PilotApp from './PilotApp'

/**
 * 票据兑换 + 登录态同步（模块级单例）
 *
 * 必须单例：React StrictMode 下 effect 会「挂载→卸载→再挂载」跑两遍，
 * 而扫码票据是**一次性**的 —— 跑两遍会出现「第二次 TICKET_USED」，
 * 且两次 syncSession 的 /me 存在竞态（后发的可能先返回 401，把已登录态打回未登录）。
 * 用模块级 promise 保证整页只兑换一次、只同步一次。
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
      // 票据兑换后 cookie 已就绪，需重新取一次 profile
      return useAuthStore.getState().syncSession()
    })()
  }
  return pilotSessionPromise
}

/**
 * pilot 模块路由页（/pilot/:projectId?）
 *
 * - 二维码 URL 携带 ?t=ticket：先兑换免登票据（后端种 member_token cookie，与 mobile 同机制），
 *   成功后 history.replaceState 去参（防刷新重放）
 * - 开源版已启用全站强制登录：票据兑换后同步一次登录态；仍未登录则渲染内嵌登录页，
 *   用户在页面上登录成功后**留在本页**（内嵌登录页不跳走），由本页监听登录态切进 pilot
 * - 路由带 :projectId：登录就绪后按 id 载入该项目（项目名从项目列表查）；
 *   无则走 PilotApp 内的 localStorage 恢复逻辑
 */
export default function PilotPage() {
  const { projectId } = useParams<{ projectId: string }>()
  // 登录态必须读 store（响应式）：内嵌登录成功后这里要能立刻跟着变
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const [sessionChecked, setSessionChecked] = useState(false)
  const [projectLoaded, setProjectLoaded] = useState(false)

  // 1) 免登票据兑换 + 同步登录态（模块级单例，StrictMode 双跑也只执行一次）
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

  // 2) 登录就绪后载入项目（票据兑换成功 或 用户在页面上登录，都会走到这里）
  useEffect(() => {
    if (!sessionChecked || !isAuthenticated || projectLoaded) return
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
  }, [sessionChecked, isAuthenticated, projectLoaded, projectId])

  if (!sessionChecked) {
    return (
      <div style={{ padding: 48, textAlign: 'center' }}>
        <Typography.Text type="secondary">正在进入 pilot 全流程创作…</Typography.Text>
      </div>
    )
  }
  // 未登录：渲染内嵌登录页（登录成功后本页自动切进 pilot，不会跳走）
  if (!isAuthenticated) return <LoginPage />
  if (!projectLoaded) {
    return (
      <div style={{ padding: 48, textAlign: 'center' }}>
        <Typography.Text type="secondary">正在载入项目…</Typography.Text>
      </div>
    )
  }
  return <PilotApp />
}
