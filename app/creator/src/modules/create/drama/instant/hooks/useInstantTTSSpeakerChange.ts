import { useCallback } from 'react';
import type { InstantCharacter, InstantScene, InstantSegment } from '@/shared/types/project';
import { persistInstantData } from '@/modules/create/drama/instant/utils/instantStorageUtils';

export function useInstantTTSSpeakerChange({
  characters,
  setCharacters,
  projectId,
  multiViewChar,
  setMultiViewChar,
  editingChar,
  setEditingChar,
  ttsBlobUrlsRef,
  setTtsPreviewUrls,
  loadTTSPreview,
}: {
  characters: InstantCharacter[];
  setCharacters: React.Dispatch<React.SetStateAction<InstantCharacter[]>>;
  projectId: string | undefined;
  multiViewChar: InstantCharacter | null;
  setMultiViewChar: React.Dispatch<React.SetStateAction<InstantCharacter | null>>;
  editingChar: InstantCharacter | null;
  setEditingChar: React.Dispatch<React.SetStateAction<InstantCharacter | null>>;
  ttsBlobUrlsRef: React.MutableRefObject<Record<string, string>>;
  setTtsPreviewUrls: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  loadTTSPreview: (charId: string, speakerId: string) => Promise<void>;
}) {
  const handleTTSSpeakerChange = useCallback((charId: string, speakerId: string | undefined) => {
    const next = characters.map((c) =>
      c.id === charId ? { ...c, ttsSpeakerId: speakerId } : c
    );
    setCharacters(next);
    persistInstantData(projectId, { instantCharacters: next });
    // 同步更新 multiViewChar 和 editingChar
    if (multiViewChar?.id === charId) {
      setMultiViewChar((prev) => prev ? { ...prev, ttsSpeakerId: speakerId } : null);
    }
    setEditingChar((prev) => prev?.id === charId ? { ...prev, ttsSpeakerId: speakerId } : prev);
    // 加载预览音频
    if (speakerId) {
      loadTTSPreview(charId, speakerId);
    } else {
      // 清除预览
      if (ttsBlobUrlsRef.current[charId]) {
        URL.revokeObjectURL(ttsBlobUrlsRef.current[charId]);
        delete ttsBlobUrlsRef.current[charId];
      }
      setTtsPreviewUrls((prev) => {
        const next = { ...prev };
        delete next[charId];
        return next;
      });
    }
  }, [characters, multiViewChar, projectId, loadTTSPreview]);

  return { handleTTSSpeakerChange };
}
