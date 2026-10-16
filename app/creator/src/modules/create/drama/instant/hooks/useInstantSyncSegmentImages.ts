import { useCallback } from 'react';
import type { InstantCharacter, InstantScene, InstantSegment } from '@/shared/types/project';
import { refreshSegmentsPromptImageUrls } from '@/modules/create/drama/instant/utils/instantPromptUtils';
import { persistInstantData } from '@/modules/create/drama/instant/utils/instantStorageUtils';

export function useInstantSyncSegmentImages({
  projectId,
  setSegments,
}: {
  projectId: string | undefined;
  setSegments: React.Dispatch<React.SetStateAction<InstantSegment[]>>;
}) {
  const syncSegmentPromptImages = useCallback(
    (latestChars: InstantCharacter[], latestScenes: InstantScene[]) => {
      const pid = projectId;
      setSegments((prevSegs) => {
        const nextSegs = refreshSegmentsPromptImageUrls(prevSegs, latestChars, latestScenes);
        if (nextSegs === prevSegs) return prevSegs;
        if (pid) {
          persistInstantData(pid, { instantSegments: nextSegs });
        }
        return nextSegs;
      });
    },
    [projectId, setSegments]
  );

  return { syncSegmentPromptImages };
}
