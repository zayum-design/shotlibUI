import { useEffect, useState } from 'react'
import { Grid } from 'antd'

/**
 * pilot 手机端判定（<768px，对齐 antd md 断点）。
 * 用于布局级分支：步骤条左置竖排、弹窗宽度、头部紧凑等。
 */
export function useIsMobile(): boolean {
  const screens = Grid.useBreakpoint()
  return !screens.md
}

/**
 * 平板断点查询串：768px ~ 1366px。
 *
 * 为什么不用 antd 的 xl(1200) 断点：那样会漏掉 iPad Pro 12.9" 的横屏（正好 1366px），
 * 而 1366 也是 14 步横向步骤条最挤的宽度（现有 CSS 已有「顶部步骤条横向滚动兜底」）。
 * 取 1366 为界 ⇒ 所有 iPad（含 12.9" 横屏）都走左侧竖排步骤条。
 */
export const TABLET_MEDIA_QUERY = '(min-width: 768px) and (max-width: 1366px)'

function matchTablet(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false
  return window.matchMedia(TABLET_MEDIA_QUERY).matches
}

/**
 * pilot 平板判定（768px ~ 1366px，含 iPad 竖屏/横屏）。
 *
 * iPad 尺寸落点（CSS 宽度）：
 *   mini 竖屏 744 → 手机端；mini 横屏 1133 → 平板
 *   10.9" 竖屏 820 / 横屏 1180 → 平板
 *   11"   竖屏 834 / 横屏 1194 → 平板
 *   12.9" 竖屏 1024 / 横屏 1366 → 平板
 * 平板宽度够放「图标+文字」的竖排步骤条 ⇒ iPad 下步骤条也左置（不占顶部横向空间）。
 */
export function useIsTablet(): boolean {
  const [isTablet, setIsTablet] = useState<boolean>(matchTablet)

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const mq = window.matchMedia(TABLET_MEDIA_QUERY)
    const onChange = () => setIsTablet(mq.matches)
    // 首次同步一次（旋转/拖窗导致断点变化时实时更新）
    onChange()
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  return isTablet
}
