import { Grid } from 'antd'

/**
 * pilot 手机端判定（<768px，对齐 antd md 断点）。
 * 用于布局级分支：步骤条左置竖排、弹窗宽度、头部紧凑等。
 */
export function useIsMobile(): boolean {
  const screens = Grid.useBreakpoint()
  return !screens.md
}
