import { useState, useCallback, useEffect, useMemo } from 'react';
import { shouldPreview, useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { uploadFile } from '@/shared/utils/upload';
import { pushCharacterImageHistory } from '@/shared/utils/characterImageHistory';
import { resolveImageModelForMode, filterImageModelsByMode } from '@/shared/utils/imageModelCapability';
import type { Character, ModelConfig } from '../../../types';
import { message } from '../../../utils/message';

interface UseCharacterPortraitOptions {
  character: Character;
  generatePortrait: (characterId: string, portraitPrompt: string, model?: string, name?: string) => Promise<{ imageUrl: string; assetId?: string; sheetAssetId?: string } | null>;
  updateCharacterFullBody: (id: string, index: number, data: Partial<unknown>) => void;
  addPortraitImages: (id: string, images: { imageUrl: string; assetId?: string; prompt: string; name: string; episodeNumber?: number; sheetAssetId?: string }[]) => void;
  projectId: string;
  episodeNumber: number;
  syncToCloud: () => Promise<void>;
  /** 形象照模型选择写回(即时持久化到 character.portraitModel);不传则仅本地 state */
  onPortraitModelChange?: (model: string) => void;
  /** 可用图片模型列表(用于过滤出参考图模型,形象照只准选参考图模型) */
  imageModels?: ModelConfig[];
}

export function useCharacterPortrait({
  character,
  generatePortrait,
  updateCharacterFullBody,
  addPortraitImages,
  projectId,
  episodeNumber,
  syncToCloud,
  onPortraitModelChange,
  imageModels,
}: UseCharacterPortraitOptions) {
  const [portraitDialogOpen, setPortraitDialogOpen] = useState(false);
  const [avatarUploadDialogOpen, setAvatarUploadDialogOpen] = useState(false);
  const [portraitAssetDialogOpen, setPortraitAssetDialogOpen] = useState(false);
  const [portraitPrompt, setPortraitPrompt] = useState('');
  const [portraitName, setPortraitName] = useState('');
  const [generatedPortraitUrl, setGeneratedPortraitUrl] = useState<string>('');
  const [generatedPortraitAssetId, setGeneratedPortraitAssetId] = useState<string>('');
  // 设定图标记（2026-11-27）：AI 生成的新版式形象照记录 sheetAssetId，随确认写入槽位；
  // 上传/素材库路径不经过该 state，不会带标记
  const [generatedPortraitSheetAssetId, setGeneratedPortraitSheetAssetId] = useState<string>('');
  const [selectedPortraitModel, setSelectedPortraitModel] = useState(character.portraitModel || character.model);

  // 形象照 = 图生图编辑:必须消费头像参考图,只列支持参考图的模型
  const refImageModels = useMemo(
    () => filterImageModelsByMode(imageModels, 'image2image'),
    [imageModels],
  );
  // 实际生效的模型:存量数据的 character.model 可能是纯文生图模型,需回退到图生图首个可用模型
  // ——保证「下拉框显示」与「实际提交给后端」始终是同一个模型
  const effectivePortraitModel = useMemo(
    () => resolveImageModelForMode(imageModels, 'image2image', selectedPortraitModel),
    [imageModels, selectedPortraitModel],
  );

  // 初值竞态修复:characters 从缓存/后端异步加载后 character.model 才有值,
  // useState 初值不会跟随更新——用 effect 同步,否则下拉显示空/旧模型
  useEffect(() => {
    setSelectedPortraitModel(character.portraitModel || character.model);
  }, [character.portraitModel, character.model]);

  /** 选择形象照模型:写本地 state 并即时写回保存(随角色数据持久化) */
  const handlePortraitModelChange = useCallback((model: string) => {
    setSelectedPortraitModel(model);
    onPortraitModelChange?.(model);
  }, [onPortraitModelChange]);
  const [uploadPreviewUrls, setUploadPreviewUrls] = useState<string[]>([]);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [isGeneratingPortrait, setIsGeneratingPortrait] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  const [editingPortraitIndex, setEditingPortraitIndex] = useState<number | null>(null);

  const handleOpenPortraitDialog = useCallback(
    (index?: number) => {
      if (index === undefined && character.avatarSource === 'asset') {
        setPortraitAssetDialogOpen(true);
        return;
      }

      if (index !== undefined) {
        const img = character.fullBodyImages?.[index];
        setPortraitPrompt(img?.prompt || character.imagePrompt || '');
        setPortraitName(img?.name || '');
        setEditingPortraitIndex(index);
        setGeneratedPortraitUrl(img?.imageUrl || '');
      } else {
        setPortraitPrompt(character.imagePrompt || '');
        setPortraitName('');
        setEditingPortraitIndex(null);
        setGeneratedPortraitUrl('');
      }
      setSelectedPortraitModel(character.portraitModel || character.model);
      setUploadPreviewUrls([]);
      setPortraitDialogOpen(true);
    },
    [character],
  );

  const handleClosePortraitDialog = useCallback(() => {
    uploadPreviewUrls.forEach((url) => {
      if (url.startsWith('blob:')) URL.revokeObjectURL(url);
    });
    setPortraitDialogOpen(false);
    setUploadPreviewUrls([]);
    setSelectedFiles([]);
    setGeneratedPortraitUrl('');
    setGeneratedPortraitAssetId('');
    setGeneratedPortraitSheetAssetId('');
    setPortraitName('');
    setEditingPortraitIndex(null);
  }, [uploadPreviewUrls]);

  const handleGeneratePortrait = useCallback(async () => {
    if (!portraitPrompt.trim()) {
      message.warning('请输入提示词');
      return;
    }
    setIsGeneratingPortrait(true);
    try {
      const result = await generatePortrait(character.id, portraitPrompt.trim(), effectivePortraitModel, portraitName.trim() || undefined);
      if (result) {
        setGeneratedPortraitUrl(result.imageUrl);
        setGeneratedPortraitAssetId(result.assetId || '');
        setGeneratedPortraitSheetAssetId(result.sheetAssetId || '');
      }
    } catch {
      // ignore
    } finally {
      setIsGeneratingPortrait(false);
    }
  }, [character.id, portraitPrompt, portraitName, effectivePortraitModel, generatePortrait]);

  const handleConfirmAddPortrait = useCallback(async () => {
    if (!generatedPortraitUrl && selectedFiles.length === 0) return;
    if (isConfirming) return;
    setIsConfirming(true);
    try {
      if (selectedFiles.length > 0) {
        console.log('[PortraitUpload] 确认添加:本地上传文件提交:', {
          fileCount: selectedFiles.length,
          fileNames: selectedFiles.map((f) => f.name),
          projectId,
          episodeNumber,
          editingPortraitIndex,
        });
        const results = await Promise.all(
          // 形象照按当前分集隔离上传
          selectedFiles.map((file) => uploadFile(file, 'drama', 'portrait', { projectId, assetType: 'character_image', episodeNumber })),
        );
        console.log('[PortraitUpload] 上传接口返回:', {
          count: results.length,
          urls: results.map((r) => r.url?.slice(0, 60)),
        });
        if (editingPortraitIndex !== null && results.length === 1) {
          // 旧槽位图入生成历史（弹窗修改替换不删除旧资产文件，直接引用）
          pushCharacterImageHistory(useWorkflowStore, character.id, 'portrait', character.fullBodyImages?.[editingPortraitIndex], { slotIndex: editingPortraitIndex });
          updateCharacterFullBody(character.id, editingPortraitIndex, {
            assetId: results[0].assetId,
            imageUrl: results[0].url,
            prompt: portraitPrompt,
            name: portraitName || results[0].filename,
            episodeNumber,
            // 上传图不是设定图：显式清除残留标记（assetId 已变，旧标记本就失效，这里显式归零更清晰）
            sheetAssetId: undefined,
          });
          message.success('形象照已更新');
        } else {
          const images = results.map((r) => ({
            assetId: r.assetId,
            imageUrl: r.url,
            prompt: portraitPrompt,
            name: portraitName || r.filename,
            episodeNumber,
          }));
          addPortraitImages(character.id, images);
          message.success(`已添加 ${results.length} 张形象照`);
        }
      } else if (generatedPortraitUrl) {
        let portraitAssetId = generatedPortraitAssetId;
        let portraitImageUrl = generatedPortraitUrl;

        // 形象照仅在确认添加时才创建 image_asset 资产行
        if (!portraitAssetId && projectId && projectId !== 'default') {
          const assetRes = await projectSyncApi.createImageAssets(projectId, {
            assets: [{
              episode_number: episodeNumber,
              asset_type: 'character_image',
              original_url: generatedPortraitUrl,
              source: 'ai',
              metadata: {
                prompt: portraitPrompt,
                name: portraitName,
                characterId: character.id,
              },
            }],
          });
          if (!assetRes.success || !assetRes.data?.length) {
            throw new Error('创建图片资产失败');
          }
          const created = assetRes.data[0] as any;
          portraitAssetId = created.id;
          portraitImageUrl = created.data?.original_url || generatedPortraitUrl;
        }

        if (editingPortraitIndex !== null) {
          // 旧槽位图入生成历史（弹窗修改替换不删除旧资产文件，直接引用）
          pushCharacterImageHistory(useWorkflowStore, character.id, 'portrait', character.fullBodyImages?.[editingPortraitIndex], { slotIndex: editingPortraitIndex });
          updateCharacterFullBody(character.id, editingPortraitIndex, {
            imageUrl: portraitImageUrl,
            assetId: portraitAssetId || character.fullBodyImages?.[editingPortraitIndex]?.assetId,
            prompt: portraitPrompt,
            name: portraitName || character.fullBodyImages?.[editingPortraitIndex]?.name,
            episodeNumber,
            // 设定图标记：AI 生成的新版式形象照才带（经典版式为 undefined，显式清除残留）
            sheetAssetId: generatedPortraitSheetAssetId || undefined,
          });
          message.success('形象照已更新');
        } else {
          addPortraitImages(character.id, [{ imageUrl: portraitImageUrl, assetId: portraitAssetId, prompt: portraitPrompt, name: portraitName, episodeNumber, sheetAssetId: generatedPortraitSheetAssetId || undefined }]);
          message.success('形象照已添加');
        }
      }
      handleClosePortraitDialog();
      await syncToCloud();
    } catch (err: unknown) {
      message.error(err instanceof Error ? err.message : '操作失败');
    } finally {
      setIsConfirming(false);
    }
  }, [
    character.id,
    character.fullBodyImages,
    generatedPortraitUrl,
    selectedFiles,
    editingPortraitIndex,
    portraitPrompt,
    portraitName,
    projectId,
    episodeNumber,
    updateCharacterFullBody,
    addPortraitImages,
    syncToCloud,
    handleClosePortraitDialog,
  ]);

  const handleFileSelect = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      // [PortraitUpload-fix-20261027-1] onChange 触发即留痕:此前所有静默 return
      // (无文件/槽位算尽)均无日志无提示,build 环境"选完图无任何反应"无从定位
      const files = e.target.files;
      console.log('[PortraitUpload] onChange 触发:', {
        fileCount: files?.length || 0,
        fileNames: files ? Array.from(files).map((f) => f.name) : [],
        editingPortraitIndex,
      });
      if (!files || files.length === 0) {
        console.warn('[PortraitUpload] 未选择任何文件,返回');
        return;
      }

      // 槽位口径修复:与 CharacterPortraitGrid 的 canAddPortrait 同口径——
      // 按【当前分集】的形象照计数(episodeNumber 未标记的旧数据计入当前集,
      // isPortrait===false 的多视图残留不计入),而非全量 fullBodyImages。
      // 旧口径把所有分集的形象照累计到 9 就静默吞掉新选文件(slice(0,0)=[]),
      // 表现为"选完图无任何反应"(跨分集堆满 9 张的角色必现,UI 的"+"仍显示)
      const currentEpisodePortraits = (character.fullBodyImages || []).filter(
        (img) =>
          img.isPortrait !== false &&
          (img.episodeNumber === undefined || img.episodeNumber === episodeNumber),
      );
      const remainingSlots =
        editingPortraitIndex !== null ? 1 : 9 - currentEpisodePortraits.length;

      if (remainingSlots <= 0) {
        console.warn('[PortraitUpload] 槽位已满(当前分集口径),静默吞文件 → 改为显性提示:', {
          currentEpisode: episodeNumber,
          currentEpisodePortraits: currentEpisodePortraits.length,
          totalFullBodyImages: (character.fullBodyImages || []).length,
        });
        message.warning(`本集形象照已达 9 张上限，请先删除后再上传`);
        e.target.value = ''; // 清空以允许重选同一文件
        return;
      }

      const validFiles = Array.from(files).slice(0, remainingSlots);
      if (validFiles.length < files.length) {
        console.log('[PortraitUpload] 超出剩余槽位,截断:', {
          selected: files.length,
          remainingSlots,
          adopted: validFiles.length,
        });
        message.info(`剩余槽位 ${remainingSlots} 张，已选取前 ${validFiles.length} 张`);
      }

      const previewUrls = validFiles.map((f) => URL.createObjectURL(f));
      setUploadPreviewUrls(previewUrls);
      setSelectedFiles(validFiles);
      console.log('[PortraitUpload] 已选文件进入预览:', {
        adopted: validFiles.map((f) => f.name),
        remainingSlots,
      });
      // 清空 input.value:否则同一文件第二次选择不触发 onChange(表现为"没反应")
      e.target.value = '';
    },
    [character.fullBodyImages, editingPortraitIndex, episodeNumber],
  );

  return {
    portraitDialogOpen,
    setPortraitDialogOpen,
    avatarUploadDialogOpen,
    setAvatarUploadDialogOpen,
    portraitAssetDialogOpen,
    setPortraitAssetDialogOpen,
    portraitPrompt,
    setPortraitPrompt,
    portraitName,
    setPortraitName,
    generatedPortraitUrl,
    setGeneratedPortraitUrl,
    selectedPortraitModel: effectivePortraitModel,
    setSelectedPortraitModel: handlePortraitModelChange,
    /** 参考图(图生图)模型过滤后的列表,形象照下拉专用 */
    refImageModels,
    uploadPreviewUrls,
    setUploadPreviewUrls,
    selectedFiles,
    setSelectedFiles,
    isGeneratingPortrait,
    setIsGeneratingPortrait,
    isConfirming,
    editingPortraitIndex,
    setEditingPortraitIndex,
    handleOpenPortraitDialog,
    handleClosePortraitDialog,
    handleGeneratePortrait,
    handleConfirmAddPortrait,
    handleFileSelect,
  };
}
