import { useState, useCallback } from 'react';
import { message } from '../../../utils/message';
import { stripVideoPromptSuffix } from '@/modules/create/drama/workflow/stores/workflowStore.episode.utils';
import {
  completeEpisodeSubjects,
  describeSubjectSync,
} from '@/modules/create/drama/workflow/utils/subjectManifestSync';

interface UseFrameEditorOptions {
  episodeId: string;
  firstFramePrompt: string | undefined;
  lastFramePrompt: string | undefined;
  firstLastFrameVideoPrompt: string | undefined;
  updateEpisode: (id: string, data: Partial<unknown>) => void;
}

export function useFrameEditor({
  episodeId,
  firstFramePrompt,
  lastFramePrompt,
  firstLastFrameVideoPrompt,
  updateEpisode,
}: UseFrameEditorOptions) {
  const [isEditingFirstFrame, setIsEditingFirstFrame] = useState(false);
  const [isEditingLastFrame, setIsEditingLastFrame] = useState(false);
  const [firstFramePromptValue, setFirstFramePromptValue] = useState('');
  const [lastFramePromptValue, setLastFramePromptValue] = useState('');

  const [isEditingFirstLastFramePrompt, setIsEditingFirstLastFramePrompt] = useState(false);
  const [firstLastFrameVideoPromptValue, setFirstLastFrameVideoPromptValue] = useState('');

  // 首帧
  const openFirstFrameModal = useCallback(() => {
    setFirstFramePromptValue(firstFramePrompt || '');
    setIsEditingFirstFrame(true);
  }, [firstFramePrompt]);

  const handleFirstFrameConfirm = useCallback(() => {
    // 主体清单补全:首帧提示词里 @/#/! 引用到的主体同样要在清单里(否则装配层不收它的参考图)
    const subjectsUpdate = completeEpisodeSubjects(episodeId, {
      firstFramePrompt: firstFramePromptValue,
    });
    updateEpisode(episodeId, {
      firstFramePrompt: firstFramePromptValue,
      firstFrameDialogue: '',
      ...(subjectsUpdate ? { subjects: subjectsUpdate.specs } : {}),
    });
    setIsEditingFirstFrame(false);
    message.success('首帧提示词已保存');
    if (subjectsUpdate) {
      console.info('[useFrameEditor] 主体清单已自动补全(首帧):', subjectsUpdate.added);
      message.info(describeSubjectSync(subjectsUpdate));
    }
  }, [episodeId, firstFramePromptValue, updateEpisode]);

  const handleFirstFrameCancel = useCallback(() => {
    setIsEditingFirstFrame(false);
    setFirstFramePromptValue('');
  }, []);

  // 尾帧
  const openLastFrameModal = useCallback(() => {
    setLastFramePromptValue(lastFramePrompt || '');
    setIsEditingLastFrame(true);
  }, [lastFramePrompt]);

  const handleLastFrameConfirm = useCallback(() => {
    // 主体清单补全(同首帧)
    const subjectsUpdate = completeEpisodeSubjects(episodeId, {
      lastFramePrompt: lastFramePromptValue,
    });
    updateEpisode(episodeId, {
      lastFramePrompt: lastFramePromptValue,
      lastFrameDialogue: '',
      ...(subjectsUpdate ? { subjects: subjectsUpdate.specs } : {}),
    });
    setIsEditingLastFrame(false);
    message.success('尾帧提示词已保存');
    if (subjectsUpdate) {
      console.info('[useFrameEditor] 主体清单已自动补全(尾帧):', subjectsUpdate.added);
      message.info(describeSubjectSync(subjectsUpdate));
    }
  }, [episodeId, lastFramePromptValue, updateEpisode]);

  const handleLastFrameCancel = useCallback(() => {
    setIsEditingLastFrame(false);
    setLastFramePromptValue('');
  }, []);

  // 首尾帧视频提示词（编辑框剥离统一约束后缀，提交时由系统重新追加）
  const openFirstLastFramePromptModal = useCallback(() => {
    setFirstLastFrameVideoPromptValue(stripVideoPromptSuffix(firstLastFrameVideoPrompt || ''));
    setIsEditingFirstLastFramePrompt(true);
  }, [firstLastFrameVideoPrompt]);

  const handleFirstLastFramePromptConfirm = useCallback(() => {
    updateEpisode(episodeId, { firstLastFrameVideoPrompt: firstLastFrameVideoPromptValue });
    setIsEditingFirstLastFramePrompt(false);
    message.success('视频提示词已保存');
  }, [episodeId, firstLastFrameVideoPromptValue, updateEpisode]);

  const handleFirstLastFramePromptCancel = useCallback(() => {
    setIsEditingFirstLastFramePrompt(false);
    setFirstLastFrameVideoPromptValue('');
  }, []);

  return {
    isEditingFirstFrame,
    isEditingLastFrame,
    firstFramePromptValue,
    setFirstFramePromptValue,
    lastFramePromptValue,
    setLastFramePromptValue,
    isEditingFirstLastFramePrompt,
    firstLastFrameVideoPromptValue,
    setFirstLastFrameVideoPromptValue,
    openFirstFrameModal,
    handleFirstFrameConfirm,
    handleFirstFrameCancel,
    openLastFrameModal,
    handleLastFrameConfirm,
    handleLastFrameCancel,
    openFirstLastFramePromptModal,
    handleFirstLastFramePromptConfirm,
    handleFirstLastFramePromptCancel,
  };
}
