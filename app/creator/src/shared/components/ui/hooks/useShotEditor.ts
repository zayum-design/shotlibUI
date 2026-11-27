import { useState, useCallback } from 'react';
import type {
  Shot,
  ShotReferenceAsset,
  CameraMovement,
  ShotType,
  CameraAngle,
  LightingType,
  MoodType,
} from '../../../types';
import { generateShotPrompt } from '@/modules/create/drama/workflow/utils/workflowUtils';
import { stripVideoPromptSuffix } from '@/modules/create/drama/workflow/stores/workflowStore.episode.utils';
import { stripSubjectDetails } from '@/modules/create/drama/workflow/utils/subjectManifest';
import {
  completeEpisodeSubjects,
  describeSubjectSync,
} from '@/modules/create/drama/workflow/utils/subjectManifestSync';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { message } from '../../../utils/message';

const generateId = () => Math.random().toString(36).substring(2, 11);

interface UseShotEditorOptions {
  episodeId: string;
  shots: Shot[];
  updateEpisode: (id: string, data: Partial<unknown>) => void;
  generateShotReferenceImage?: (episodeId: string, shotIndex: number) => Promise<void>;
  /**
   * 该片段是否有 IR 主体清单(2026-11-11)
   *
   * 有 → 身份信息(年龄/形象照名)由 IR 的主体清单承载,分镜提示词里**不再需要**,
   *       编辑器按新样式显示(只留主体名),保存后也不会丢装束绑定。
   * 无(存量片段)→ 保留原样:形象照绑定还挂在提示词的括注里,剥了会丢装束参考。
   */
  hasIrSubjects?: boolean;
}

export function useShotEditor({ episodeId, shots, updateEpisode, generateShotReferenceImage, hasIrSubjects }: UseShotEditorOptions) {
  const [isAddingShot, setIsAddingShot] = useState(false);
  const [editingShot, setEditingShot] = useState<Shot | null>(null);

  const [shotDuration, setShotDuration] = useState(12);
  const [shotMovements, setShotMovements] = useState<CameraMovement[]>([]);
  const [shotType, setShotType] = useState<ShotType>('medium');
  const [shotAngle, setShotAngle] = useState<CameraAngle>('eye_level');
  const [shotLighting, setShotLighting] = useState<LightingType>('natural');
  const [shotMood, setShotMood] = useState<MoodType>('bright');
  const [shotPrompt, setShotPrompt] = useState('');
  const [shotReferencePrompt, setShotReferencePrompt] = useState('');
  const [shotReferenceAssets, setShotReferenceAssets] = useState<ShotReferenceAsset[]>([]);

  // 片段时长上限随项目设置(15s/30s,30s 仅长片段模型如 seedance2.5 支持)
  const maxDuration = useWorkflowStore((s) => s.episodeMaxDuration) || 15;
  const totalDuration = shots.reduce((sum, s) => sum + s.duration, 0);
  const remainingDuration = maxDuration - totalDuration;

  const openShotModal = useCallback(
    (shot?: Shot) => {
      if (shot) {
        setEditingShot(shot);
        setShotDuration(shot.duration);
        setShotMovements(shot.cameraMovements);
        setShotType(shot.shotType);
        setShotAngle(shot.cameraAngle);
        setShotLighting(shot.lighting);
        setShotMood(shot.mood);
        // 编辑框中剥离统一约束后缀（提交时由系统重新追加，不在输入框显示）
        const withoutSuffix = stripVideoPromptSuffix(shot.prompt);
        // 有 IR 主体清单时,身份信息(年龄/形象照)由主体清单承载 → 编辑器按新样式只显示主体名
        setShotPrompt(hasIrSubjects ? stripSubjectDetails(withoutSuffix) : withoutSuffix);
        setShotReferencePrompt(shot.rawReferencePrompt || '');
        setShotReferenceAssets(shot.referenceAssets || []);
      } else {
        if (remainingDuration <= 0) {
          message.warning(`总时长已达到${maxDuration}秒，无法再添加分镜`);
          return;
        }
        setEditingShot(null);
        setShotDuration(Math.min(remainingDuration, maxDuration));
        setShotMovements([]);
        setShotType('medium');
        setShotAngle('eye_level');
        setShotLighting('natural');
        setShotMood('bright');
        setShotPrompt('');
        setShotReferencePrompt('');
        setShotReferenceAssets([]);
      }
      setIsAddingShot(true);
    },
    [remainingDuration, hasIrSubjects],
  );

  const closeShotModal = useCallback(() => {
    setIsAddingShot(false);
    setShotPrompt('');
    setShotReferenceAssets([]);
  }, []);

  const handleSaveShot = useCallback(() => {
    if (!shotPrompt.trim()) {
      message.warning('请输入分镜提示词');
      return;
    }

    // 保留现有 shot 的衍生/参考图字段（referenceImageUrl、referenceImageAssetId、useReferenceAsFirstFrame、
    // rawPrompt 等），避免编辑提示词保存时重建 shot 导致首帧参考图等字段丢失
    const newShot: Shot = {
      ...(editingShot ?? {}),
      id: editingShot?.id || generateId(),
      duration: shotDuration,
      cameraMovements: shotMovements,
      shotType,
      cameraAngle: shotAngle,
      lighting: shotLighting,
      mood: shotMood,
      prompt: shotPrompt,
      referencePrompt: shotReferencePrompt?.trim() || undefined,
      rawReferencePrompt: shotReferencePrompt?.trim() || undefined,
      referenceAssets: shotReferenceAssets.length > 0 ? shotReferenceAssets : undefined,
    };

    let updatedShots: Shot[];
    if (editingShot) {
      updatedShots = shots.map((s) => (s.id === editingShot.id ? newShot : s));
    } else {
      updatedShots = [...shots, newShot];
    }

    const videoPrompt = updatedShots
      .map((s, i) => `【分镜${i + 1} | ${s.duration}s】${generateShotPrompt(s)}`)
      .join('\n\n');

    // 主体清单补全:提示词里 @/#/! 引用到、但清单里没有的主体 → 自动补进清单
    // (清单是参考图收集的权威名单:清单外的角色没有锁脸参考,清单外的道具退化成普通附件)
    const subjectsUpdate = completeEpisodeSubjects(episodeId, { shots: updatedShots });

    updateEpisode(episodeId, {
      shots: updatedShots,
      videoPrompt,
      ...(subjectsUpdate ? { subjects: subjectsUpdate.specs } : {}),
    });
    setIsAddingShot(false);
    setShotPrompt('');
    setShotReferenceAssets([]);
    message.success(editingShot ? '分镜已更新' : '分镜已添加');
    if (subjectsUpdate) {
      console.info(
        '[useShotEditor] 主体清单已自动补全:',
        subjectsUpdate.added,
        'episodeId=',
        episodeId,
      );
      message.info(describeSubjectSync(subjectsUpdate));
    }
  }, [
    episodeId,
    shots,
    editingShot,
    shotDuration,
    shotMovements,
    shotType,
    shotAngle,
    shotLighting,
    shotMood,
    shotPrompt,
    shotReferencePrompt,
    shotReferenceAssets,
    updateEpisode,
  ]);

  const handleDeleteShot = useCallback(
    (shotId: string) => {
      const updatedShots = shots.filter((s) => s.id !== shotId);
      const videoPrompt =
        updatedShots.length > 0
          ? updatedShots
              .map((s, i) => `【分镜${i + 1} | ${s.duration}s】${generateShotPrompt(s)}`)
              .join('\n\n')
          : '';

      updateEpisode(episodeId, { shots: updatedShots, videoPrompt });
      message.success('分镜已删除');
    },
    [episodeId, shots, updateEpisode],
  );

  const handleGenerateShotReference = useCallback(
    async (shotIndex: number) => {
      const shot = shots[shotIndex];
      if (!shot) return;
      if (!shot.prompt?.trim() && !shot.referencePrompt?.trim() && !shot.rawReferencePrompt?.trim()) {
        message.warning('分镜提示词为空，无法生成参考图');
        return;
      }
      if (generateShotReferenceImage) {
        await generateShotReferenceImage(episodeId, shotIndex);
      }
    },
    [episodeId, shots, generateShotReferenceImage],
  );

  return {
    isAddingShot,
    setIsAddingShot,
    editingShot,
    shotDuration,
    setShotDuration,
    shotMovements,
    setShotMovements,
    shotType,
    setShotType,
    shotAngle,
    setShotAngle,
    shotLighting,
    setShotLighting,
    shotMood,
    setShotMood,
    shotPrompt,
    setShotPrompt,
    shotReferencePrompt,
    setShotReferencePrompt,
    shotReferenceAssets,
    setShotReferenceAssets,
    totalDuration,
    remainingDuration,
    openShotModal,
    closeShotModal,
    handleSaveShot,
    handleDeleteShot,
    handleGenerateShotReference,
  };
}
