import { useCallback } from 'react';

/**
 * 聚焦到指定场景项（在侧边栏/内容区布局中切换当前活动场景）。
 */
export function useInstantFocus(applySelectedScene: (id: string | null) => void) {
  const focusOnItem = useCallback(
    (itemId: string) => {
      applySelectedScene(itemId);
    },
    [applySelectedScene]
  );

  return { focusOnItem };
}
