/**
 * useInstantCharacterGroup.ts — 即时创作角色相关子 hook 聚合
 *
 * 聚合角色编辑、TTS 发音人变更、图片生成（头像/形象照/多视图）等能力。
 */
import { useInstantTTS } from './useInstantTTS';
import { useInstantCharacterEditor } from './useInstantCharacterEditor';
import { useInstantTTSSpeakerChange } from './useInstantTTSSpeakerChange';
import { useInstantImageGeneration } from './useInstantImageGeneration';
import type {
  InstantCharacter,
  InstantScene,
  InstantSegment,
} from '@/shared/types/project';

interface UseInstantCharacterGroupOptions {
  characters: InstantCharacter[];
  setCharacters: React.Dispatch<React.SetStateAction<InstantCharacter[]>>;
  saveCharacters: (next: InstantCharacter[]) => void;
  scenes: InstantScene[];
  setScenes: React.Dispatch<React.SetStateAction<InstantScene[]>>;
  saveScenes: (next: InstantScene[]) => void;
  segments: InstantSegment[];
  setSegments: React.Dispatch<React.SetStateAction<InstantSegment[]>>;
  saveSegments: (nextSegments: InstantSegment[]) => void;
  selectedImageModel: string;
  projectId: string | undefined;
  videoApiPreviewMode: boolean;
  showApiPreview: (title: string, previewPromise: Promise<unknown>, requestData: unknown, onExecute: () => void) => void;
  syncSegmentPromptImages: (chars: InstantCharacter[], scns: InstantScene[]) => void;
  multiViewChar: InstantCharacter | null;
  setMultiViewChar: React.Dispatch<React.SetStateAction<InstantCharacter | null>>;
}

export function useInstantCharacterGroup({
  characters,
  setCharacters,
  saveCharacters,
  scenes,
  setScenes,
  saveScenes,
  segments,
  setSegments,
  saveSegments,
  selectedImageModel,
  projectId,
  videoApiPreviewMode,
  showApiPreview,
  syncSegmentPromptImages,
  multiViewChar,
  setMultiViewChar,
}: UseInstantCharacterGroupOptions) {
  const {
    ttsVoices,
    isLoadingTTSVoices,
    loadTTSVoices,
    ttsLoadingCharId,
    ttsPreviewUrls,
    setTtsPreviewUrls,
    ttsBlobUrlsRef,
    loadTTSPreview,
    ttsVoiceMap,
  } = useInstantTTS();

  const characterEditor = useInstantCharacterEditor({
    characters,
    saveCharacters,
    segments,
    saveSegments,
  });

  const { handleTTSSpeakerChange } = useInstantTTSSpeakerChange({
    characters,
    setCharacters,
    projectId,
    multiViewChar,
    setMultiViewChar,
    editingChar: characterEditor.editingChar,
    setEditingChar: characterEditor.setEditingChar,
    ttsBlobUrlsRef,
    setTtsPreviewUrls,
    loadTTSPreview,
  });

  const imageGeneration = useInstantImageGeneration({
    characters,
    setCharacters,
    scenes,
    setScenes,
    saveCharacters,
    saveScenes,
    segments,
    setSegments,
    saveSegments,
    selectedImageModel,
    projectId,
    videoApiPreviewMode,
    showApiPreview,
    syncSegmentPromptImages,
    multiViewChar,
    setMultiViewChar,
    loadTTSVoices,
    loadTTSPreview,
  });

  return {
    ...characterEditor,
    ...imageGeneration,
    ttsVoices,
    isLoadingTTSVoices,
    ttsPreviewUrls,
    ttsLoadingCharId,
    handleTTSSpeakerChange,
    ttsVoiceMap,
  };
}

export type UseInstantCharacterGroupReturn = ReturnType<typeof useInstantCharacterGroup>;
