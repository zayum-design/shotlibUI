import { useMemo } from 'react';
import type { InstantSegment, InstantScene } from '@/shared/types/project';

/**
 * 从 segments + activeSegmentId 派生出活跃片段、画布项、是否有内容。
 */
export function useInstantDerivedState({
  segments,
  activeSegmentId,
  scenes,
}: {
  segments: InstantSegment[];
  activeSegmentId: string | null;
  scenes: InstantScene[];
}) {
  const activeSegment = useMemo(
    () => segments.find((s) => s.id === activeSegmentId) || segments[0],
    [segments, activeSegmentId]
  );

  const canvasItems = activeSegment?.canvasItems || [];

  const hasContent = scenes.length > 0 || canvasItems.length > 0;

  return {
    activeSegment,
    canvasItems,
    hasContent,
  };
}
