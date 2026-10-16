import { useState, useCallback } from 'react';
import type { InstantCharacter, InstantScene } from '@/shared/types/project';

export function useInstantAvatarPreview() {
  const [avatarPreviewOpen, setAvatarPreviewOpen] = useState(false);
  const [avatarPreviewChar, setAvatarPreviewChar] = useState<InstantCharacter | null>(null);

  const [scenePreviewOpen, setScenePreviewOpen] = useState(false);
  const [scenePreviewScene, setScenePreviewScene] = useState<InstantScene | null>(null);

  const handleOpenAvatarPreview = useCallback((char: InstantCharacter) => {
    setAvatarPreviewChar(char);
    setAvatarPreviewOpen(true);
  }, []);

  const handleOpenScenePreview = useCallback((scene: InstantScene) => {
    setScenePreviewScene(scene);
    setScenePreviewOpen(true);
  }, []);

  return {
    avatarPreviewOpen,
    setAvatarPreviewOpen,
    avatarPreviewChar,
    setAvatarPreviewChar,
    scenePreviewOpen,
    setScenePreviewOpen,
    scenePreviewScene,
    setScenePreviewScene,
    handleOpenAvatarPreview,
    handleOpenScenePreview,
  };
}
