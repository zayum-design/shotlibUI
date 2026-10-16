import { useState } from 'react';
import type {
  InstantSegment,
  InstantCharacter,
  InstantScene,
} from '@/shared/types/project';

/**
 * 集中管理 InstantCreatePage 的所有本地状态。
 */
export function useInstantLocalState() {
  const [characters, setCharacters] = useState<InstantCharacter[]>([]);
  const [scenes, setScenes] = useState<InstantScene[]>([]);
  const [segments, setSegments] = useState<InstantSegment[]>([]);
  const [activeSegmentId, setActiveSegmentId] = useState<string | null>(null);
  const [selectedSceneItemId, setSelectedSceneItemId] = useState<string | null>(null);
  const [renameModalOpen, setRenameModalOpen] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [multiViewChar, setMultiViewChar] = useState<InstantCharacter | null>(null);

  return {
    characters,
    setCharacters,
    scenes,
    setScenes,
    segments,
    setSegments,
    activeSegmentId,
    setActiveSegmentId,
    selectedSceneItemId,
    setSelectedSceneItemId,
    renameModalOpen,
    setRenameModalOpen,
    renameValue,
    setRenameValue,
    multiViewChar,
    setMultiViewChar,
  };
}
