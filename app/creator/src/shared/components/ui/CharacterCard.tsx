import { useEffect, useRef, useState, useMemo } from 'react';
import { Card, Input, Modal, Checkbox } from 'antd';
import type { Character, CharacterImage } from '@/shared/types';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { ImagePreviewModal } from './ImagePreviewModal';
import { AvatarUploadDialog } from './AvatarUploadDialog';
import { AvatarCropDialog } from './AvatarCropDialog';
import { CharacterImageHistoryDialog } from './CharacterImageHistoryDialog';
import { useCharacterPortrait } from './hooks/useCharacterPortrait';
import { useImagePreview } from './hooks/useImagePreview';
import { useCharacterTTSPreview } from './hooks/useCharacterTTSPreview';
import type { UserMaterialItem } from '@/shared/api/userMaterialApi';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { syncWorkflowToCloudApi } from '@/modules/create/drama/workflow/api/syncApi';
import { uploadFile, overwriteFileAtUrl } from '@/shared/utils/upload';
import { CharacterAvatarSection } from './CharacterAvatarSection';
import { CharacterPortraitGrid } from './CharacterPortraitGrid';
import { CharacterFullBodySection } from './CharacterFullBodySection';
import { CharacterTTSSection } from './CharacterTTSSection';
import { CharacterPortraitDialog } from './CharacterPortraitDialog';
import { message } from '../../utils/message';
import { useResolvedImageUrls } from '@/modules/create/drama/workflow/hooks/useWorkflowImageResolver';
import { buildSeedanceCompliance, type SeedanceCompliance } from '@/modules/create/drama/workflow/providers/volcengine/compliance';
import { assetDropTarget, type DraggedProjectAsset } from '@/shared/utils/assetDragDrop';
import { resolveImageModelForMode } from '@/shared/utils/imageModelCapability';
import { pushCharacterImageHistory } from '@/shared/utils/characterImageHistory';
import { PromptAiRewriteButton } from '@/modules/create/drama/workflow/components/PromptAiRewrite';
import { FuseStyleButton } from '@/modules/create/drama/workflow/components/FuseStyleButton';

interface CharacterCardProps {
  character: Character;
}

export const CharacterCard: React.FC<CharacterCardProps> = ({ character }) => {
  // 只使用第一张头像，移除切换功能
  const firstAvatarIndex = 0;

  const {
    updateCharacter,
    updateCharacterFullBody,
    generateAvatar,
    generateCharacterViews,
    regenerateFullBody,
    generatePortrait,
    addPortraitImages,
    removePortraitImage,
    restoreCharacterHistoryImage,
    imageModels,
    ttsVoices,
    isLoadingTTSVoices,
    loadTTSVoices,
    currentProjectId,
    currentEpisodeNumber,
  } = useWorkflowStore();

  // 生成历史弹窗类型（null=关闭；头像/多视图/形象照共用一个弹窗实例）
  const [historyKind, setHistoryKind] = useState<'avatar' | 'views' | 'portrait' | null>(null);

  // 组件挂载时自动修复脏状态：如果之前生成失败导致 isGenerating 卡住，重置它
  useEffect(() => {
    const multiViewImage = character.multiViewImages?.[0];
    if (multiViewImage?.isGenerating && !character.isGeneratingViews) {
      updateCharacterFullBody(character.id, 0, { isGenerating: false }, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [character.id]);

  // 旧图入生成历史（非覆盖替换：上传/拖拽/素材库替换不删除旧资产文件，直接引用旧 assetId）
  const pushHistory = (
    kind: 'avatar' | 'views' | 'portrait',
    img?: { assetId?: string; imageUrl?: string; name?: string; isPortrait?: boolean; prompt?: string; model?: string; sheetAssetId?: string },
    slotIndex?: number,
  ) => {
    pushCharacterImageHistory(useWorkflowStore, character.id, kind, img as any, slotIndex !== undefined ? { slotIndex } : undefined);
  };

  // 历史弹窗数据（按当前弹窗类型取对应历史数组）
  const historyList = historyKind === 'avatar'
    ? character.avatarHistory || []
    : historyKind === 'views'
      ? character.viewsHistory || []
      : character.portraitHistory || [];
  const historyDialogTitle = historyKind === 'avatar'
    ? `${character.name} - 头像生成历史`
    : historyKind === 'views'
      ? `${character.name} - 多视图生成历史`
      : `${character.name} - 形象照生成历史`;
  // 当前使用中的 assetId 集合（历史条目命中时显示「当前使用」角标并不可再选）
  const currentHistoryAssetIds = historyKind === 'avatar'
    ? [character.avatarImages?.[character.currentAvatarIndex || 0]?.assetId].filter(Boolean) as string[]
    : historyKind === 'views'
      ? (character.multiViewImages || []).map((i) => i.assetId).filter(Boolean) as string[]
      : (character.fullBodyImages || []).filter((i) => i.isPortrait !== false).map((i) => i.assetId).filter(Boolean) as string[];

  // 点选历史 → 恢复为当前使用
  const handleSelectHistory = (img: CharacterImage) => {
    if (!historyKind) return;
    if (historyKind === 'avatar') {
      const hasDerived = character.multiViewImages?.some(i => i.imageUrl) || character.fullBodyImages?.some(i => i.imageUrl);
      if (hasDerived) {
        // 与「更换头像」同一确认口径：新头像可能导致多视图/形象照不匹配，用户选择是否清空
        (window as any).__avatarClearChecked = false;
        Modal.confirm({
          title: '恢复历史头像',
          content: (
            <div className="space-y-2">
              <p className="text-sm text-text-secondary">头像变更后会导致多视图和形象照与新头像不匹配，请选择处理方式：</p>
              <Checkbox
                className="avatar-clear-checkbox"
                onChange={(e) => {
                  (window as any).__avatarClearChecked = e.target.checked;
                }}
              >
                清空多视图和形象照
              </Checkbox>
            </div>
          ),
          okText: '确定',
          cancelText: '取消',
          onOk() {
            restoreCharacterHistoryImage(character.id, 'avatar', img, { clearDerived: !!(window as any).__avatarClearChecked });
            message.success('已恢复历史头像');
          },
        });
        return;
      }
      restoreCharacterHistoryImage(character.id, 'avatar', img);
      message.success('已恢复历史头像');
      return;
    }
    restoreCharacterHistoryImage(character.id, historyKind, img);
    message.success('已恢复为当前使用');
  };

  const [selectedViewsModel, setSelectedViewsModel] = useState(character.viewsModel || character.model);

  // 初值竞态修复:后端数据晚到时 character.model 才有值,同步到本地下拉
  useEffect(() => {
    setSelectedViewsModel(character.viewsModel || character.model);
  }, [character.viewsModel, character.model]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const fullbodyFileInputRef = useRef<HTMLInputElement>(null);

  const {
    previewModalOpen,
    previewImages,
    previewCurrentIndex,
    previewTitle,
    openImagePreview,
    handlePreviewPrev,
    handlePreviewNext,
    closePreview,
  } = useImagePreview();

  // TTS 预览 hook
  const {
    isLoadingTTSPreview,
    ttsPreviewUrl,
    setTtsPreviewUrl,
    handleVoiceSpeakerEnter,
    handleVoiceSpeakerLeave,
  } = useCharacterTTSPreview(character.ttsSpeakerId);

  const [isUploadingVoice, setIsUploadingVoice] = useState(false);

  // 头像模型选择写回:即时保存到 character.avatarModel(随角色数据持久化)
  // 头像=文生图,形象照/多视图=图生图编辑,三者能力口径不同,必须分字段存储,
  // 否则共用 character.model 会互相覆盖(选完形象照模型,头像下拉框就被顶掉)
  const handleModelChange = (model: string) => {
    updateCharacter(character.id, { avatarModel: model });
  };

  // 多视图模型选择:本地 state + 即时写回保存(原先仅改本地 state,刷新后丢失选择)
  const handleViewsModelChange = (model: string) => {
    setSelectedViewsModel(model);
    updateCharacter(character.id, { viewsModel: model });
  };

  // 形象照模型选择写回:即时保存到 character.portraitModel
  // (形象照=图生图编辑,与头像的文生图口径不同,必须独立字段)
  const handlePortraitModelChange = (model: string) => {
    updateCharacter(character.id, { portraitModel: model });
  };

  const {
    portraitDialogOpen,
    avatarUploadDialogOpen,
    setAvatarUploadDialogOpen,
    portraitAssetDialogOpen,
    setPortraitAssetDialogOpen,
    portraitPrompt,
    setPortraitPrompt,
    portraitName,
    setPortraitName,
    generatedPortraitUrl,
    selectedPortraitModel,
    setSelectedPortraitModel,
    uploadPreviewUrls,
    isGeneratingPortrait,
    isConfirming,
    editingPortraitIndex,
    handleOpenPortraitDialog,
    handleClosePortraitDialog,
    handleGeneratePortrait,
    handleConfirmAddPortrait,
    handleFileSelect,
  } = useCharacterPortrait({
    character,
    generatePortrait,
    updateCharacterFullBody,
    addPortraitImages,
    projectId: currentProjectId,
    episodeNumber: currentEpisodeNumber,
    syncToCloud: async () => {
      const projectId = currentProjectId;
      if (!projectId || projectId === 'default') return;
      try {
        const state = useWorkflowStore.getState();
        const workflowData = {
          version: 2,
          projectAssets: {
            characters: state.characters,
            scenes: state.scenes,
            era: state.era,
            relationshipNetwork: state.relationshipNetwork,
            agentType: state.agentType,
            artStyle: state.artStyle,
            artStylePromptHint: state.artStylePromptHint,
            skills: state.skills,
            textModel: state.textModel,
            imageModel: state.imageModel,
            videoModel: state.videoModel,
            audioAssets: state.audioAssets,
          },
          currentEpisodeData: {
            currentStep: state.currentStep,
            topic: state.topic,
            script: state.script,
            previousEpisodeScript: state.previousEpisodeScript,
            isSimplifiedMode: state.isSimplifiedMode,
            activeCharacterIds: state.activeCharacterIds,
            activeSceneIds: state.activeSceneIds,
            episodes: state.episodes,
          },
        };
        const response = await syncWorkflowToCloudApi(projectId, 'aliyun', workflowData);
        if (response.success && response.data?.urlMapping) {
          const urlMapping = response.data.urlMapping;
          const updatedCharacters = state.characters.map((c) => {
            if (c.id !== character.id) return c;
            return {
              ...c,
              avatarImages: c.avatarImages?.map((img) => ({ ...img, imageUrl: img.imageUrl ? (urlMapping[img.imageUrl] || img.imageUrl) : img.imageUrl })),
              voiceUrl: c.voiceUrl ? (urlMapping[c.voiceUrl] || c.voiceUrl) : c.voiceUrl,
              multiViewImages: c.multiViewImages?.map((img) => ({
                ...img,
                imageUrl: img.imageUrl ? (urlMapping[img.imageUrl] || img.imageUrl) : img.imageUrl,
              })),
              fullBodyImages: c.fullBodyImages?.map((img) => ({
                ...img,
                imageUrl: img.imageUrl ? (urlMapping[img.imageUrl] || img.imageUrl) : img.imageUrl,
              })),
            };
          });
          useWorkflowStore.setState({ characters: updatedCharacters });
        }
      } catch (e) {
        console.error('[CharacterCard] 同步到云端失败:', e);
      }
    },
    onPortraitModelChange: handlePortraitModelChange,
    imageModels,
  });



  const handleGenerateAvatar = async () => {
    const hasAvatarImage = character.avatarImages?.some(img => img.imageUrl);
    const hasMultiViewImage = character.multiViewImages?.some(img => img.imageUrl);
    const hasPortraitImages = character.fullBodyImages?.some(img => img.imageUrl);
    if (hasAvatarImage && (hasMultiViewImage || hasPortraitImages)) {
      Modal.confirm({
        title: '更换头像',
        content: (
          <div className="space-y-2">
            <p className="text-sm text-text-secondary">头像生成后会导致多视图和形象照与新头像不匹配，请选择处理方式：</p>
            <Checkbox
              className="avatar-clear-checkbox"
              onChange={(e) => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                (window as any).__avatarClearChecked = e.target.checked;
              }}
            >
              清空多视图和形象照
            </Checkbox>
          </div>
        ),
        okText: '确定',
        cancelText: '取消',
        onOk() {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const shouldClear = (window as any).__avatarClearChecked;
          if (shouldClear) {
            // 清空多视图和形象照，并软删除对应 image_asset
            softDeleteCharacterImageAssets([
              ...(character.multiViewImages || []),
              ...(character.fullBodyImages || []),
            ]);
            updateCharacter(character.id, buildAvatarClearUpdates());
          }
          // 不 await：弹窗立即关闭，头像生成在后台进行（角色卡片自身有生成中状态展示）
          generateAvatar(character.id);
        },
      });
    } else {
      await generateAvatar(character.id);
    }
  };

  // 全身照/多视图 = 图生图编辑口径:以头像为参考图,必须选能消费参考图的模型。
  // 存量数据的 character.model 可能是纯文生图模型 → 回退到图生图首个可用模型,
  // 保证「下拉框显示」与「实际提交给后端」一致
  const effectiveViewsModel = useMemo(
    () => resolveImageModelForMode(imageModels, 'image2image', selectedViewsModel),
    [imageModels, selectedViewsModel],
  );

  const handleGenerateViews = async () => {
    // 使用当前显示的头像作为参考
    const avatarIndex = character.avatarImages && character.avatarImages.length > 0 ? firstAvatarIndex : undefined;
    await generateCharacterViews(character.id, avatarIndex, effectiveViewsModel);
  };

  const handleRegenerateFullBody = async () => {
    await regenerateFullBody(character.id, 0, true);
  };

  // 从项目资产库拖入替换头像（asset 已是 image_asset 行，直接引用 assetId）
  // avatarSource 用 'generated'：资产库图片为项目内 AI 生成，角标应显示「虚拟」，
  // 用 'asset' 会被角标逻辑（asset + 无 assetType=character → 真人）误判为「真人」
  const handleDropAvatar = (asset: DraggedProjectAsset) => {
    // 旧头像入生成历史（拖拽替换不删除旧资产文件，历史直接引用旧 assetId）
    pushHistory('avatar', character.avatarImages?.[character.currentAvatarIndex || 0]);
    const avatarImage = { assetId: asset.assetId, imageUrl: asset.url, name: '头像', isPortrait: true };
    const hasExistingAssets = character.multiViewImages?.some(img => img.imageUrl) || character.fullBodyImages?.some(img => img.imageUrl);
    if (hasExistingAssets) {
      Modal.confirm({
        title: '更换头像',
        content: '头像已更新，是否清空多视图和形象照？',
        okText: '是，清空',
        cancelText: '否，保留',
        onOk() {
          softDeleteCharacterImageAssets([
            ...(character.multiViewImages || []),
            ...(character.fullBodyImages || []),
          ]);
          updateCharacter(character.id, { avatarImages: [avatarImage], currentAvatarIndex: 0, avatarSource: 'generated', ...buildAvatarClearUpdates() });
          message.success('已从资产库替换头像');
        },
        onCancel() {
          updateCharacter(character.id, { avatarImages: [avatarImage], currentAvatarIndex: 0, avatarSource: 'generated' });
          message.success('已从资产库替换头像');
        },
      });
    } else {
      updateCharacter(character.id, { avatarImages: [avatarImage], currentAvatarIndex: 0, avatarSource: 'generated' });
      message.success('已从资产库替换头像');
    }
  };

  // 从项目资产库拖入替换多视图（全身照）
  const handleDropMultiView = (asset: DraggedProjectAsset) => {
    // 旧多视图入生成历史（拖拽替换不删除旧资产文件，直接引用）
    pushHistory('views', (character.multiViewImages || [])[0]);
    updateCharacterFullBody(character.id, 0, { assetId: asset.assetId, imageUrl: asset.url, isGenerating: false, name: '人物多视图', isPortrait: false }, true);
    message.success('已从资产库替换多视图');
  };

  // TTS 音色选择：与自定义音色互斥，选中平台音色时清除上传/音色库的自定义音色
  const handleTTSSpeakerChange = (speakerId: string | undefined) => {
    updateCharacter(character.id, {
      ttsSpeakerId: speakerId || '',
      ...(speakerId ? { voiceUrl: '', characterAudios: [] } : {}),
    });
    // 清空当前预览 URL，触发重新加载
    setTtsPreviewUrl('');
  };

  // 设为自定义音色：清除平台 TTS 音色，voiceUrl 用于展示，
  // characterAudios(vocal) 供视频生成参考音频收集（buildUniversalReferenceRequest）
  const applyCustomVoice = (url: string) => {
    updateCharacter(character.id, {
      voiceUrl: url,
      ttsSpeakerId: '',
      characterAudios: [{ audioType: 'vocal', cosUrl: url }],
    });
    setTtsPreviewUrl('');
  };

  // 本地上传音色文件：先入项目资产库（voice_asset），再设为角色音色
  const handleUploadVoiceFile = async (file: File) => {
    const projectId = currentProjectId;
    if (!projectId || projectId === 'default') {
      message.error('请先保存项目后再上传音色');
      return;
    }
    setIsUploadingVoice(true);
    try {
      const result = await uploadFile(file, 'drama', 'voice', {
        projectId,
        assetType: 'character_voice',
        episodeNumber: 0, // 角色音色为项目级资产，跨集统一
      });
      applyCustomVoice(result.url);
      message.success('音色已上传并设为角色音色');
    } catch (err: unknown) {
      message.error(err instanceof Error ? err.message : '音色上传失败');
    } finally {
      setIsUploadingVoice(false);
    }
  };

  // 从项目资产库拖入替换音色
  const handleDropVoice = (asset: DraggedProjectAsset) => {
    applyCustomVoice(asset.url);
    message.success('已从资产库替换音色');
  };

  // 清除自定义音色（不影响平台 TTS 音色选择）
  const handleClearCustomVoice = () => {
    updateCharacter(character.id, { voiceUrl: '', characterAudios: [] });
  };

  // 组件挂载时加载 TTS 音色列表
  useEffect(() => {
    loadTTSVoices();
  }, [loadTTSVoices]);

  const handleRemovePortrait = (index: number) => {
    removePortraitImage(character.id, index);
  };

  // 形象照槽位直接重新生成：跳过弹窗，沿用槽位已有提示词/名称原位重绘，
  // 生成中在槽位上展示 spinner，成功后原位替换图片（保留 assetId 兜底）
  const handleRegeneratePortrait = async (actualIndex: number) => {
    const img = character.fullBodyImages?.[actualIndex];
    if (!img || img.isGenerating) return;
    const prompt = (img.prompt || character.imagePrompt || '').trim();
    if (!prompt) {
      message.warning('该形象照暂无提示词，请点击「修改」按钮编辑后再生成');
      return;
    }
    updateCharacterFullBody(character.id, actualIndex, { isGenerating: true });
    try {
      const result = await generatePortrait(character.id, prompt, character.portraitModel, img.name || undefined, img.assetId);
      if (result) {
        // 旧槽位图入生成历史：携带 overwriteAssetId 走覆盖写 ⇒ 复制快照（记录来源槽位）
        pushCharacterImageHistory(useWorkflowStore, character.id, 'portrait', img, { copyWhenOverwritten: true, slotIndex: actualIndex });
        updateCharacterFullBody(character.id, actualIndex, {
          imageUrl: result.imageUrl,
          assetId: result.assetId || img.assetId,
          isGenerating: false,
          prompt,
          // 设定图标记：以响应回传的实际版式为准（经典版式为 undefined，显式清除残留）
          sheetAssetId: result.sheetAssetId,
        });
      } else {
        updateCharacterFullBody(character.id, actualIndex, { isGenerating: false });
      }
    } catch {
      updateCharacterFullBody(character.id, actualIndex, { isGenerating: false });
    }
  };

  // 本地上传头像 - 打开上传弹窗
  const handleOpenAvatarUpload = () => {
    setAvatarUploadDialogOpen(true);
  };

  // ===== 头像裁剪（原地址原名称覆盖 OSS 保存） =====
  const [cropDialogOpen, setCropDialogOpen] = useState(false);
  const [isCropping, setIsCropping] = useState(false);
  // 裁剪版本号变更信号：仅用于触发子组件重渲染（真实版本号从 projectSyncApi 缓存读取）
  const [cropSignal, setCropSignal] = useState(0);
  const currentAvatarUrl = character.avatarImages?.[firstAvatarIndex]?.imageUrl;
  const currentAvatarAssetId = character.avatarImages?.[firstAvatarIndex]?.assetId;
  // 仅本站存储路径（/uploads/）可原地址覆盖：素材库/真人资产等外链地址不支持；
  // gif 裁剪后 canvas 导出为静帧（会变成 jpeg 内容配 .gif 扩展名）→ 不允许裁剪
  const canCropAvatar =
    !!currentAvatarUrl &&
    currentAvatarUrl.includes('/uploads/') &&
    !currentAvatarUrl.split('?')[0].toLowerCase().endsWith('.gif');

  // 裁剪确认：以原文件名（含扩展名）构造 File 覆盖上传；store 的 imageUrl 保持原样不动。
  // 覆盖后对象地址不变 ⇒ 浏览器/CDN 会命中旧缓存，必须把裁剪版本号持久化进
  // image_asset.data（croppedAt），展示层按它拼 ?v= 才能在刷新后仍看到新图。
  //
  // 返回的 Promise 在保存完成时 resolve、失败时 reject：弹窗据此保持 loading/关闭，
  // isCropping 同步驱动头像占位的 loading（两层 loading 同起同止）。
  // 弹窗关闭由 AvatarCropDialog 在 Promise resolve 后负责，此处不再 setCropDialogOpen(false)。
  const handleCropConfirm = async (blob: Blob, mime: string): Promise<void> => {
    if (!currentAvatarUrl) return;
    setIsCropping(true);
    try {
      const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
      const filename = currentAvatarUrl.split('?')[0].split('/').pop() || `avatar.${ext}`;
      const file = new File([blob], filename, { type: mime });
      await overwriteFileAtUrl(file, currentAvatarUrl);
      // 持久化裁剪版本号：后端写进 image_asset.data，并自动合并进本地缓存
      const projectId = currentProjectId;
      if (projectId && projectId !== 'default' && currentAvatarAssetId) {
        try {
          await projectSyncApi.patchImageAssetData(projectId, currentAvatarAssetId, {
            croppedAt: Date.now(),
          });
        } catch (e) {
          console.error('[CharacterCard] 写入裁剪版本号失败（刷新后可能显示旧缓存图）:', e);
        }
      }
      setCropSignal((v) => v + 1);
      message.success('头像已裁剪并覆盖保存');
    } catch (e: unknown) {
      message.error(e instanceof Error ? e.message : '头像裁剪保存失败');
      throw e;
    } finally {
      setIsCropping(false);
    }
  };

  // 清空多视图和形象照图片引用：
  // - 多视图：直接清空数组
  // - 形象照：保留元数据（name/prompt/episodeNumber），只清空 imageUrl 和 assetId
  const buildAvatarClearUpdates = (): Partial<Character> => {
    return {
      multiViewImages: [],
      fullBodyImages: (character.fullBodyImages || []).map((img) => ({
        ...img,
        imageUrl: '',
        assetId: '',
        isGenerating: false,
      })),
    };
  };

  // 软删除角色多视图和形象照对应的后端 image_asset
  const softDeleteCharacterImageAssets = (images: { assetId?: string; imageUrl?: string; episodeNumber?: number; isPortrait?: boolean }[]) => {
    const projectId = currentProjectId;
    // 清空前的派生图入生成历史：软删除后旧 assetId 无法再解析 ⇒ 必须复制快照为独立新资产
    if (projectId && projectId !== 'default') {
      for (const img of images) {
        if (!img?.assetId && !img?.imageUrl) continue;
        const isViews = img.isPortrait === false;
        // 形象照条目按元素引用匹配原槽位下标（恢复时优先原位替换）
        const slotIndex = isViews
          ? undefined
          : (character.fullBodyImages || []).findIndex((x) => x === (img as any));
        pushCharacterImageHistory(
          useWorkflowStore,
          character.id,
          isViews ? 'views' : 'portrait',
          img as any,
          {
            copyWhenOverwritten: true,
            ...(typeof slotIndex === 'number' && slotIndex >= 0 ? { slotIndex } : {}),
          },
        );
      }
    }
    if (!projectId || projectId === 'default') return;
    for (const img of images) {
      if (img?.assetId) {
        const assetEpisodeNumber = img.episodeNumber ?? currentEpisodeNumber;
        projectSyncApi.deleteProjectAsset(projectId, 'image_asset', img.assetId, assetEpisodeNumber).catch((e) => {
          console.error(`[softDeleteCharacterImageAssets] 软删除 image_asset 失败: ${img.assetId}`, e);
        });
      }
    }
  };

  // 为素材库/真人头像创建 image_asset，返回 assetId（持久化必需：character 行只存 assetId，
  // 刷新后由 hydrateCharacterImages 用 assetId 还原 imageUrl；缺 assetId 会刷新后丢失）
  const ensureAvatarImageAssetId = async (
    asset: UserMaterialItem,
    metadata: Record<string, any>,
    label: string,
  ): Promise<string> => {
    const projectId = currentProjectId;
    if (!projectId || projectId === 'default') return '';
    try {
      const res = await projectSyncApi.createImageAssets(projectId, {
        assets: [
          {
            episode_number: 0, // 角色头像为项目级资产
            asset_type: 'character_image',
            original_url: asset.sourceUrl,
            source: 'asset',
            metadata,
          },
        ],
      });
      const id = res?.data?.[0]?.id || '';
      if (!id) console.warn(`[${label}] createImageAssets 未返回 assetId`, res);
      return id;
    } catch (e) {
      console.error(`[${label}] createImageAssets 失败:`, e);
      return '';
    }
  };

  // 头像上传确认回调
  const handleAvatarUploadConfirm = async (file: File) => {
    // 旧头像入生成历史（上传替换不删除旧头像资产文件，直接引用）
    pushHistory('avatar', character.avatarImages?.[character.currentAvatarIndex || 0]);
    const hasExistingAssets = character.multiViewImages?.some(img => img.imageUrl) || character.fullBodyImages?.some(img => img.imageUrl);
    if (hasExistingAssets) {
      Modal.confirm({
        title: '更换头像',
        content: '头像已更新，是否清空多视图和形象照？',
        okText: '是，清空',
        cancelText: '否，保留',
        async onOk() {
          // 关键修复：角色头像属于项目级资产（episode_number=0），跨集统一
          const result = await uploadFile(file, 'drama', 'avatar', { projectId: currentProjectId, assetType: 'character_image', episodeNumber: 0 });
          // 清空多视图和形象照，并软删除对应 image_asset
          softDeleteCharacterImageAssets([
            ...(character.multiViewImages || []),
            ...(character.fullBodyImages || []),
          ]);
          updateCharacter(character.id, { avatarImages: [{ assetId: result.assetId, imageUrl: result.url, name: "头像", isPortrait: true }], currentAvatarIndex: 0, avatarSource: 'upload', ...buildAvatarClearUpdates() });
          message.success('头像已上传');
        },
        async onCancel() {
          // 关键修复：角色头像属于项目级资产（episode_number=0），跨集统一
          const result = await uploadFile(file, 'drama', 'avatar', { projectId: currentProjectId, assetType: 'character_image', episodeNumber: 0 });
          updateCharacter(character.id, { avatarImages: [{ assetId: result.assetId, imageUrl: result.url, name: "头像", isPortrait: true }], currentAvatarIndex: 0, avatarSource: 'upload' });
          message.success('头像已上传');
        },
      });
    } else {
      // 关键修复：角色头像属于项目级资产（episode_number=0），跨集统一
      const result = await uploadFile(file, 'drama', 'avatar', { projectId: currentProjectId, assetType: 'character_image', episodeNumber: 0 });
      updateCharacter(character.id, { avatarImages: [{ assetId: result.assetId, imageUrl: result.url, name: "头像", isPortrait: true }], currentAvatarIndex: 0, avatarSource: 'upload' });
      message.success('头像已上传');
    }
  };

  // 从真人资产中选择头像
  const handleUserMaterialSelect = async (asset: UserMaterialItem) => {
    // 旧头像入生成历史（替换不删除旧头像资产文件，直接引用）
    pushHistory('avatar', character.avatarImages?.[character.currentAvatarIndex || 0]);
    // 创建 image_asset 拿到 assetId，保证头像可持久化与刷新还原（修复刷新后头像丢失）
    const assetId = await ensureAvatarImageAssetId(
      asset,
      { source: 'user_asset', userAssetId: asset.id, name: asset.name },
      'handleUserMaterialSelect',
    );

    // real_person 头像已通过真人验证（user_assets.data 带 seedance assetId/groupId）；
    // 迁移合规信息到新 image_asset.data.seedance，使 getAvatarCompliance 识别为已合规，
    // 视频生成也能复用该火山 assetId 作为参考图。
    const projectId = currentProjectId;
    const seedanceAssetId = asset.data?.assetId as string | undefined;
    if (assetId && projectId && projectId !== 'default' && seedanceAssetId) {
      try {
        const patch = buildSeedanceCompliance({
          assetId: seedanceAssetId,
          isCompliant: true,
          groupId: asset.data?.groupId,
          url: asset.sourceUrl,
        });
        await projectSyncApi.patchImageAssetData(projectId, assetId, patch);
      } catch (e) {
        console.error('[handleUserMaterialSelect] 迁移合规信息失败:', e);
      }
    }

    const avatarImage = { assetId, imageUrl: asset.sourceUrl, name: asset.name || '头像', isPortrait: true };

    const hasExistingAssets = character.multiViewImages?.some(img => img.imageUrl) || character.fullBodyImages?.some(img => img.imageUrl);
    if (hasExistingAssets) {
      Modal.confirm({
        title: '更换头像',
        content: '头像已更新，是否清空多视图和形象照？',
        okText: '是，清空',
        cancelText: '否，保留',
        async onOk() {
          // 清空多视图和形象照，并软删除对应 image_asset
          softDeleteCharacterImageAssets([
            ...(character.multiViewImages || []),
            ...(character.fullBodyImages || []),
          ]);
          updateCharacter(character.id, { avatarImages: [avatarImage], currentAvatarIndex: 0, avatarSource: 'asset', ...buildAvatarClearUpdates() });
          setAvatarUploadDialogOpen(false);
          message.success('已使用真人资产作为头像');
        },
        onCancel() {
          updateCharacter(character.id, { avatarImages: [avatarImage], currentAvatarIndex: 0, avatarSource: 'asset' });
          setAvatarUploadDialogOpen(false);
          message.success('已使用真人资产作为头像');
        },
      });
    } else {
      updateCharacter(character.id, { avatarImages: [avatarImage], currentAvatarIndex: 0, avatarSource: 'asset' });
      setAvatarUploadDialogOpen(false);
      message.success('已使用真人资产作为头像');
    }
  };

  // 从素材库中选择头像（character 类型）
  const buildAvatarFromCharacterAsset = (asset: UserMaterialItem) => ({
    imageUrl: asset.sourceUrl,
    name: asset.name || '头像',
    isPortrait: true,
    // 素材库关联数据
    userAssetId: asset.id,
    assetType: asset.assetType,
    // 已入库即视为合规
    isCompliant: true,
  });

  const handleCharacterAssetSelect = async (asset: UserMaterialItem) => {
    // 旧头像入生成历史（替换不删除旧头像资产文件，直接引用）
    pushHistory('avatar', character.avatarImages?.[character.currentAvatarIndex || 0]);
    // 创建 image_asset 拿到 assetId，保证头像可持久化与刷新还原（修复刷新后头像丢失）
    const assetId = await ensureAvatarImageAssetId(
      asset,
      { source: 'user_asset', userAssetId: asset.id, name: asset.name },
      'handleCharacterAssetSelect',
    );

    // character 素材库头像的合规信息存在 user_assets.data.seedance（含火山 assetId/groupId/isCompliant/url）；
    // 迁移到新 image_asset.data.seedance，使 getAvatarCompliance 识别为已合规，视频生成也能复用火山 assetId。
    const projectId = currentProjectId;
    const seedance = asset.data?.seedance as SeedanceCompliance | undefined;
    if (assetId && projectId && projectId !== 'default' && seedance?.assetId) {
      try {
        const patch = buildSeedanceCompliance({
          assetId: seedance.assetId,
          isCompliant: seedance.isCompliant ?? true,
          groupId: seedance.groupId,
          url: seedance.url,
        });
        await projectSyncApi.patchImageAssetData(projectId, assetId, patch);
      } catch (e) {
        console.error('[handleCharacterAssetSelect] 迁移合规信息失败:', e);
      }
    }

    const avatarImage = { ...buildAvatarFromCharacterAsset(asset), assetId };
    const hasExistingAssets = character.multiViewImages?.some(img => img.imageUrl) || character.fullBodyImages?.some(img => img.imageUrl);
    if (hasExistingAssets) {
      Modal.confirm({
        title: '更换头像',
        content: '头像已更新，是否清空多视图和形象照？',
        okText: '是，清空',
        cancelText: '否，保留',
        async onOk() {
          // 清空多视图和形象照，并软删除对应 image_asset
          softDeleteCharacterImageAssets([
            ...(character.multiViewImages || []),
            ...(character.fullBodyImages || []),
          ]);
          updateCharacter(character.id, { avatarImages: [avatarImage], currentAvatarIndex: 0, avatarSource: 'asset', ...buildAvatarClearUpdates() });
          setAvatarUploadDialogOpen(false);
          message.success('已使用素材库图片作为头像');
        },
        onCancel() {
          updateCharacter(character.id, { avatarImages: [avatarImage], currentAvatarIndex: 0, avatarSource: 'asset' });
          setAvatarUploadDialogOpen(false);
          message.success('已使用素材库图片作为头像');
        },
      });
    } else {
      updateCharacter(character.id, { avatarImages: [avatarImage], currentAvatarIndex: 0, avatarSource: 'asset' });
      setAvatarUploadDialogOpen(false);
      message.success('已使用素材库图片作为头像');
    }
  };

  // 从真人资产中选择形象照
  const handlePortraitAssetSelect = async (asset: UserMaterialItem) => {
    // 关键修复：不传 name，让 store addPortraitImages 按 actualIndex 自动生成唯一名
    // （如"形象照 1"、"形象照 2"），避免多次添加时全部显示为同一个名字
    addPortraitImages(character.id, [{
      imageUrl: asset.sourceUrl,
      prompt: '',
    }]);
    message.success('已添加真人形象照');
    setPortraitAssetDialogOpen(false);
  };

  // 本地上传全身照
  const handleFullbodyUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    // 旧多视图入生成历史（上传替换不删除旧资产文件，直接引用）
    pushHistory('views', (character.multiViewImages || [])[0]);
    try {
      // 关键修复：角色全身照属于项目级资产（episode_number=0），跨集统一
      const result = await uploadFile(file, 'drama', 'fullbody', { projectId: currentProjectId, assetType: 'character_image', episodeNumber: 0 });
      updateCharacterFullBody(character.id, 0, { assetId: result.assetId, imageUrl: result.url, isGenerating: false, name: '人物多视图', isPortrait: false }, true);
      message.success('全身照已上传');
    } catch (err: unknown) {
      message.error(err instanceof Error ? err.message : '全身照上传失败');
    }
    e.target.value = '';
  };

  // 批量解析当前角色的所有图片资产
  const allAssetIds = useMemo(() => {
    const ids: string[] = [];
    character.avatarImages?.forEach((img) => { if (img.assetId) ids.push(img.assetId); });
    character.multiViewImages?.forEach((img) => { if (img.assetId) ids.push(img.assetId); });
    character.fullBodyImages?.forEach((img) => { if (img.assetId) ids.push(img.assetId); });
    return ids;
  }, [character.avatarImages, character.multiViewImages, character.fullBodyImages]);
  const { getUrl } = useResolvedImageUrls(allAssetIds);

  const handlePreviewPortrait = (index: number) => {
    const img = character.fullBodyImages?.[index];
    const resolvedUrl = getUrl(img?.assetId) || img?.imageUrl;
    if (!resolvedUrl) return;
    openImagePreview(resolvedUrl, `${character.name} - ${img?.name || '形象照'}`);
  };

  const openAvatarPreview = () => {
    const avatarImg = character.avatarImages?.[firstAvatarIndex];
    const url = avatarImg ? (getUrl(avatarImg.assetId) || avatarImg.imageUrl) : '';
    if (!url) return;
    // 与缩略图同口径：裁剪覆盖后地址不变，按持久化的 croppedAt 拼 ?v= 绕过旧缓存
    const croppedAt = projectSyncApi.getCachedImageData(avatarImg?.assetId || '')?.croppedAt as number | undefined;
    openImagePreview(
      croppedAt ? `${url}${url.includes('?') ? '&' : '?'}v=${croppedAt}` : url,
      `${character.name} - 头像`,
    );
  };

  const openFullBodyPreview = () => {
    const urls = multiViewImages.map((img) => getUrl(img.assetId) || img.imageUrl).filter((url): url is string => !!url);
    if (urls.length === 0) return;
    openImagePreview(urls[0], `${character.name} - 全身照`);
  };

  // 获取全身照数据（现只有1张）
  const multiViewImages = character.multiViewImages || [];
  const multiViewImage = multiViewImages[0];
  const hasFullBody = !!multiViewImage?.imageUrl;
  const isGeneratingFullBody = multiViewImage?.isGenerating || character.isGeneratingViews;

  return (
    <>
      <Card className="bg-bg-secondary border-border rounded-xl overflow-hidden">
        {/* 主体：左右分栏布局 */}
        <div className="flex gap-5 items-start">
          {/* 左侧：角色信息与头像 */}
          <div className="flex-1 min-w-0">
            {/* 头像 + 名称/描述/操作（支持从项目资产库拖入替换头像） */}
            <div {...assetDropTarget(['character_image'], '头像', handleDropAvatar)}>
              <CharacterAvatarSection
                character={character}
                firstAvatarIndex={firstAvatarIndex}
                imageModels={imageModels}
                onUpdateCharacter={updateCharacter}
                onModelChange={handleModelChange}
                onGenerateAvatar={handleGenerateAvatar}
                onOpenAvatarUpload={handleOpenAvatarUpload}
                onAvatarPreview={openAvatarPreview}
                onOpenHistory={() => setHistoryKind('avatar')}
                hasHistory={(character.avatarHistory?.length ?? 0) > 0}
                onOpenCrop={canCropAvatar ? () => setCropDialogOpen(true) : undefined}
                isCropping={isCropping}
                cropSignal={cropSignal}
              />
            </div>

            {/* 头像提示词 */}
            <div className="flex items-start gap-2 mb-3">
              <div className="flex flex-col items-start gap-0.5 flex-shrink-0">
                <span className="text-xs text-text-muted whitespace-nowrap mt-1.5">头像提示词</span>
                <PromptAiRewriteButton
                  label="头像提示词"
                  kind="avatar"
                  value={character.avatarPrompt}
                  asset={character}
                  onApply={(next) => updateCharacter(character.id, { avatarPrompt: next })}
                />
                <FuseStyleButton
                  label="头像提示词"
                  assetType="avatar"
                  prompt={character.avatarPrompt}
                  onApply={(next) => updateCharacter(character.id, { avatarPrompt: next })}
                />
              </div>
              <Input.TextArea
                value={character.avatarPrompt}
                onChange={(e) => updateCharacter(character.id, { avatarPrompt: e.target.value })}
                autoSize={{ minRows: 2, maxRows: 4 }}
                className="flex-1 bg-bg-tertiary border-border text-sm"
                placeholder="请输入头像生成提示词"
              />
            </div>

            {/* 全身提示词 */}
            <div className="flex items-start gap-2">
              <div className="flex flex-col items-start gap-0.5 flex-shrink-0">
                <span className="text-xs text-text-muted whitespace-nowrap mt-1.5">全身提示词</span>
                <PromptAiRewriteButton
                  label="全身提示词"
                  kind="fullbody"
                  value={character.imagePrompt}
                  asset={character}
                  onApply={(next) => updateCharacter(character.id, { imagePrompt: next })}
                />
                <FuseStyleButton
                  label="全身提示词"
                  assetType="views"
                  prompt={character.imagePrompt}
                  onApply={(next) => updateCharacter(character.id, { imagePrompt: next })}
                />
              </div>
              <Input.TextArea
                value={character.imagePrompt}
                onChange={(e) => updateCharacter(character.id, { imagePrompt: e.target.value })}
                autoSize={{ minRows: 2, maxRows: 4 }}
                className="flex-1 bg-bg-tertiary border-border text-sm"
                placeholder="请输入全身照生成提示词"
              />
            </div>

            {/* 音色提示词 */}
            <div className="flex items-start gap-2 mt-3">
              <div className="flex flex-col items-start gap-0.5 flex-shrink-0">
                <span className="text-xs text-text-muted whitespace-nowrap mt-1.5">音色提示词</span>
                <PromptAiRewriteButton
                  label="音色提示词"
                  kind="voice"
                  value={character.voicePrompt || ''}
                  asset={character}
                  onApply={(next) => updateCharacter(character.id, { voicePrompt: next })}
                />
              </div>
              <Input.TextArea
                value={character.voicePrompt || ''}
                onChange={(e) => updateCharacter(character.id, { voicePrompt: e.target.value })}
                autoSize={{ minRows: 2, maxRows: 4 }}
                className="flex-1 bg-bg-tertiary border-border text-sm"
                placeholder="描述角色的声音特征，如：年轻女性，普通话，语速中等，温柔细腻..."
              />
            </div>
          </div>

          {/* 右侧：全身照展示（支持从项目资产库拖入替换多视图） */}
          <div className="w-44 sm:w-48 md:w-52 flex-shrink-0 flex flex-col">
            <div {...assetDropTarget(['character_image'], '多视图', handleDropMultiView)}>
              <CharacterFullBodySection
              character={character}
              fullBodyImage={multiViewImage}
              hasFullBody={hasFullBody}
              isGeneratingFullBody={!!isGeneratingFullBody}
              imageModels={imageModels}
              selectedViewsModel={effectiveViewsModel}
              setSelectedViewsModel={handleViewsModelChange}
              fullbodyFileInputRef={fullbodyFileInputRef}
              onGenerateViews={handleGenerateViews}
              onRegenerateFullBody={handleRegenerateFullBody}
              onFullbodyUpload={handleFullbodyUpload}
              onFullBodyPreview={openFullBodyPreview}
              onOpenHistory={() => setHistoryKind('views')}
              hasHistory={(character.viewsHistory?.length ?? 0) > 0}
            />
            </div>

            {/* TTS 音色区域（支持从项目资产库拖入音色替换） */}
            <div {...assetDropTarget(['character_voice'], '音色', handleDropVoice)}>
              <CharacterTTSSection
                character={character}
                ttsVoices={ttsVoices}
                isLoadingTTSVoices={isLoadingTTSVoices}
                isLoadingTTSPreview={isLoadingTTSPreview}
                ttsPreviewUrl={ttsPreviewUrl}
                setTtsPreviewUrl={setTtsPreviewUrl}
                onTTSSpeakerChange={handleTTSSpeakerChange}
                onVoiceSpeakerEnter={handleVoiceSpeakerEnter}
                onVoiceSpeakerLeave={handleVoiceSpeakerLeave}
                isUploadingVoice={isUploadingVoice}
                onUploadVoiceFile={handleUploadVoiceFile}
                onClearCustomVoice={handleClearCustomVoice}
              />
            </div>
          </div>
        </div>

        {/* 形象照网格：独占卡片整行宽度，保证一行 5 个尺寸可用 */}
        <CharacterPortraitGrid
          character={character}
          onOpenPortraitDialog={handleOpenPortraitDialog}
          onRegeneratePortrait={handleRegeneratePortrait}
          onRemovePortrait={handleRemovePortrait}
          onPreviewPortrait={handlePreviewPortrait}
          onOpenHistory={() => setHistoryKind('portrait')}
          historyCount={character.portraitHistory?.length ?? 0}
        />
      </Card>

      {/* 形象照添加弹窗 */}
      <CharacterPortraitDialog
        character={character}
        open={portraitDialogOpen}
        editingPortraitIndex={editingPortraitIndex}
        isGeneratingPortrait={isGeneratingPortrait}
        generatedPortraitUrl={generatedPortraitUrl}
        uploadPreviewUrls={uploadPreviewUrls}
        isConfirming={isConfirming}
        portraitName={portraitName}
        setPortraitName={setPortraitName}
        portraitPrompt={portraitPrompt}
        setPortraitPrompt={setPortraitPrompt}
        selectedPortraitModel={selectedPortraitModel}
        setSelectedPortraitModel={setSelectedPortraitModel}
        imageModels={imageModels}
        fileInputRef={fileInputRef}
        onFileSelect={handleFileSelect}
        onClose={handleClosePortraitDialog}
        onConfirm={handleConfirmAddPortrait}
        onGenerate={handleGeneratePortrait}
        firstAvatarIndex={firstAvatarIndex}
      />

      {/* 图片预览模态框 */}
      <ImagePreviewModal
        isOpen={previewModalOpen}
        images={previewImages}
        currentIndex={previewCurrentIndex}
        onClose={closePreview}
        onPrev={handlePreviewPrev}
        onNext={handlePreviewNext}
        title={previewTitle}
      />

      {/* 生成历史弹窗（头像/多视图/形象照共用，点选历史恢复为当前使用） */}
      <CharacterImageHistoryDialog
        open={historyKind !== null}
        title={historyDialogTitle}
        history={historyList}
        currentAssetIds={currentHistoryAssetIds}
        variant={historyKind === 'avatar' ? 'flow' : 'grid'}
        onClose={() => setHistoryKind(null)}
        onSelect={handleSelectHistory}
      />

      {/* 本地上传头像弹窗 */}
      <AvatarUploadDialog
        open={avatarUploadDialogOpen}
        onClose={() => setAvatarUploadDialogOpen(false)}
        onConfirm={handleAvatarUploadConfirm}
        showAssetTab
        onSelectAsset={handleUserMaterialSelect}
        showCharacterLibraryTab
        onSelectCharacterAsset={handleCharacterAssetSelect}
        title="选择头像图片来源"
        okText="确认"
        uploadLabel="头像"
      />

      {/* 头像裁剪弹窗（原地址原名称覆盖 OSS 保存） */}
      <AvatarCropDialog
        open={cropDialogOpen}
        imageUrl={currentAvatarUrl || ''}
        title={`裁剪头像 - ${character.name}`}
        onClose={() => setCropDialogOpen(false)}
        onConfirm={handleCropConfirm}
      />

      {/* 形象照真人资产选择弹窗（头像是真人时使用） */}
      <AvatarUploadDialog
        open={portraitAssetDialogOpen}
        onClose={() => setPortraitAssetDialogOpen(false)}
        onConfirm={async () => {}}
        showAssetTab
        hideLocalTab
        onSelectAsset={handlePortraitAssetSelect}
        title="选择形象照图片来源"
        okText="确认"
        uploadLabel="形象照"
      />
    </>
  );
};
