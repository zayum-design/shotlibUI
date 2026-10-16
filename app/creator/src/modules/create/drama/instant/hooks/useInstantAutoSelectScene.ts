import { useEffect } from 'react';
import type { InstantSegment } from '@/shared/types/project';

/**
 * 切换片段时，如果当前选中的场景不在新片段中，自动选中第一个场景。
 */
export function useInstantAutoSelectScene({
  activeSegment,
  selectedSceneItemId,
  applySelectedScene,
}: {
  activeSegment: InstantSegment | undefined;
  selectedSceneItemId: string | null;
  applySelectedScene: (id: string | null) => void;
}) {
  const activeSegmentId = activeSegment?.id;
  useEffect(() => {
    if (!activeSegment) return;
    const sceneItems = activeSegment.canvasItems.filter((i) => i.type === 'scene');
    if (sceneItems.length === 0) {
      applySelectedScene(null);
      return;
    }
    const exists = sceneItems.some((i) => i.id === selectedSceneItemId);
    if (!exists) {
      applySelectedScene(sceneItems[0].id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSegmentId, selectedSceneItemId, activeSegment, applySelectedScene]);
}
