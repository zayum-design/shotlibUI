import { useState, useCallback } from 'react';
import type { NewCharacter } from '@/modules/create/drama/instant/components/CreateCharacterDialog';
import type { NewScene } from '@/modules/create/drama/instant/components/CreateSceneDialog';
import type { InstantCharacter, InstantScene } from '@/shared/types/project';

export function useInstantDialogs({
  characters,
  saveCharacters,
  scenes,
  saveScenes,
}: {
  characters: InstantCharacter[];
  saveCharacters: (next: InstantCharacter[]) => void;
  scenes: InstantScene[];
  saveScenes: (next: InstantScene[]) => void;
}) {
  const [characterDialogOpen, setCharacterDialogOpen] = useState(false);
  const [sceneDialogOpen, setSceneDialogOpen] = useState(false);

  const handleCreateCharacter = useCallback(
    (character: NewCharacter) => {
      const next = [...characters, character];
      saveCharacters(next);
      setCharacterDialogOpen(false);
    },
    [characters, saveCharacters]
  );

  const handleCreateScene = useCallback(
    (scene: NewScene) => {
      const next = [...scenes, scene];
      saveScenes(next);
      setSceneDialogOpen(false);
    },
    [scenes, saveScenes]
  );

  return {
    characterDialogOpen,
    setCharacterDialogOpen,
    sceneDialogOpen,
    setSceneDialogOpen,
    handleCreateCharacter,
    handleCreateScene,
  };
}
