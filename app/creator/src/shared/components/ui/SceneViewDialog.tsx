import React, { useEffect, useMemo, useState } from 'react';
import { Modal, Button, Input, Select, Tooltip } from 'antd';
import { Plus } from 'lucide-react';
import { ModelPriceTag } from '@/shared/utils/modelPrice';
import {
  canConsumeReferenceImage,
  canTextToImage,
} from '@/shared/utils/imageModelCapability';
import type { Scene } from '../../types';
import { ImagePreview } from './ImagePreview';
import { SCENE_VIEWS } from '@/modules/create/drama/workflow/api/sceneApi';
import { useResolvedImageUrl } from '@/modules/create/drama/workflow/hooks/useWorkflowImageResolver';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { message } from '../../utils/message';
import { uploadFile } from '@/shared/utils/upload';

/** 下拉框里使用的图片模型最小结构（与 CharacterPortraitDialog 同口径） */
interface ImageModel {
  id: string;
  name?: string;
  description?: string;
  disabled?: boolean;
  supports?: {
    text_to_image?: boolean;
    image_to_image?: boolean;
    reference_image_max_count?: number;
    [key: string]: unknown;
  };
}

interface SceneViewDialogProps {
  scene: Scene;
  /** 0 正面 / 1 左侧 / 2 右侧 / 3 背面（槽位下标 = 视角下标） */
  viewIndex: number;
  open: boolean;
  onClose: () => void;
  /** 确认写回：把预览图/上传图落到该视角槽位（调用方负责调 store.applySceneViewImage 并关弹窗） */
  onApply: (viewIndex: number, image: { imageUrl: string; assetId?: string }) => void;
  imageModels: ImageModel[];
  projectId?: string;
  /** 视角图模型选择写回（scene.viewModel 持久化）；正面不写回 */
  onModelChange?: (model: string) => void;
}

/**
 * 场景视角图生成弹窗（参照形象照弹窗的两段式：生成预览 → 确认写回）
 * - 正面（viewIndex=0）：纯文生图出图，无参考图；
 * - 左侧/右侧/背面：必须参照正面场景图（槽位 0）生成对应视角，
 *   模型只列支持参考图的图生图模型（纯文生图模型会把参考图静默丢弃，视角一致性丢失）。
 */
export const SceneViewDialog: React.FC<SceneViewDialogProps> = ({
  scene,
  viewIndex,
  open,
  onClose,
  onApply,
  imageModels,
  projectId,
  onModelChange,
}) => {
  const updateScene = useWorkflowStore((s) => s.updateScene);
  const view = SCENE_VIEWS[viewIndex] || { name: '正面', description: '' };
  const isFrontView = viewIndex === 0;

  // 提示词与场景级 imagePrompt 共享（实时写回，与卡片同步）
  const [prompt, setPrompt] = useState(scene.imagePrompt || '');
  // 生成预览结果（两段式第一步产物；确认前不写回槽位）
  const [generatedUrl, setGeneratedUrl] = useState('');
  const [generatedAssetId, setGeneratedAssetId] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  // 本地上传
  const [uploadPreviewUrl, setUploadPreviewUrl] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  // 模型本地选择值（生效值由 resolveImageModelForMode 兜底解析）
  const [selectedModel, setSelectedModel] = useState('');
  // 图片放大预览
  const [previewOpen, setPreviewOpen] = useState(false);

  // 打开时初始化（scene 引用随 store 更新变化，仅按 open/scene.id 重置一次）
  useEffect(() => {
    if (open) {
      setPrompt(scene.imagePrompt || '');
      setGeneratedUrl('');
      setGeneratedAssetId('');
      revokeBlob();
      setUploadPreviewUrl('');
      setSelectedFile(null);
      setIsConfirming(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, scene.id]);

  const revokeBlob = () => {
    if (uploadPreviewUrl.startsWith('blob:')) URL.revokeObjectURL(uploadPreviewUrl);
    setUploadPreviewUrl('');
  };

  // 模型候选：正面=文生图；视角图=**严格只列图生图模型**（不做「空表回退全部模型」兜底——
  // 视角图必须消费参考图，纯文生图模型会把参考图静默丢弃，视角一致性丢失；
  // 无候选时下拉为空 + hasCapableModel 提示并禁用生成）
  const modelCandidates = useMemo(
    () =>
      (imageModels || []).filter((m) =>
        isFrontView ? canTextToImage(m) : canConsumeReferenceImage(m),
      ),
    [imageModels, isFrontView],
  );
  // 项目里是否真的存在**可用**（未被禁用）的对应能力模型：全部候选都被禁用时同样视为不可用，
  // 否则生成按钮可点却会提交一个被禁用的模型
  const hasCapableModel = modelCandidates.some((m) => !m.disabled);
  // 实际生效模型：只在候选内解析（选中值在候选中则用之，否则取首个可用候选），
  // 保证「下拉显示」与「实际提交」始终同一模型；无候选时为空串（生成按钮已禁用）
  const effectiveModel = useMemo(() => {
    const preferred = selectedModel || (isFrontView ? scene.model : scene.viewModel || scene.model);
    if (modelCandidates.some((m) => m.id === preferred)) return preferred;
    return modelCandidates.find((m) => !m.disabled)?.id || modelCandidates[0]?.id || '';
  }, [modelCandidates, selectedModel, isFrontView, scene.model, scene.viewModel]);

  // 正面参考图（视角图的参考锚点）：解析正面槽位 assetId，回退 imageUrl
  const frontUrl = useResolvedImageUrl(scene.imageAssetIds?.[0], scene.imageUrls?.[0]);
  const frontReady = !!frontUrl;

  // 预览区显示优先级：生成结果 > 上传预览 > 槽位现有图 > 空态
  const currentSlotUrl = useResolvedImageUrl(
    scene.imageAssetIds?.[viewIndex],
    scene.imageUrls?.[viewIndex],
  );
  const previewUrl = generatedUrl || uploadPreviewUrl || currentSlotUrl || '';

  // 提示词编辑：实时写回场景（imagePrompt 是场景级共享字段，与卡片同步）
  const handlePromptChange = (next: string) => {
    setPrompt(next);
    updateScene(scene.id, { imagePrompt: next });
  };

  const handleModelChange = (model: string) => {
    setSelectedModel(model);
    // 视角图模型即时持久化（scene.viewModel），下次打开保持
    if (!isFrontView) onModelChange?.(model);
  };

  const handleGenerate = async () => {
    if (!prompt.trim()) {
      message.warning('请输入场景提示词');
      return;
    }
    if (!isFrontView && !frontReady) {
      message.warning('请先生成正面场景图，再生成其他视角');
      return;
    }
    setIsGenerating(true);
    try {
      const result = await useWorkflowStore
        .getState()
        .generateSceneViewPreview(scene.id, viewIndex, effectiveModel, prompt.trim());
      if (result) {
        setGeneratedUrl(result.imageUrl);
        setGeneratedAssetId(result.assetId);
        revokeBlob();
        setSelectedFile(null);
      }
    } catch {
      // ignore（store 内已提示）
    } finally {
      setIsGenerating(false);
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (uploadPreviewUrl.startsWith('blob:')) URL.revokeObjectURL(uploadPreviewUrl);
    setSelectedFile(file);
    setUploadPreviewUrl(URL.createObjectURL(file));
    setGeneratedUrl('');
    e.target.value = '';
  };

  const handleClose = () => {
    if (isGenerating || isConfirming) return;
    revokeBlob();
    setSelectedFile(null);
    onClose();
  };

  // 确认（两段式第二步）：上传文件优先（重新上传后以文件为准），否则写回生成结果
  const handleConfirm = async () => {
    if (isConfirming || isGenerating) return;
    if (!selectedFile && !generatedUrl) return;
    setIsConfirming(true);
    try {
      if (selectedFile) {
        // 场景图属于项目级资产（episode_number=0），跨集统一
        let result: { url: string; assetId?: string };
        try {
          result = await uploadFile(selectedFile, 'drama', 'scene', {
            projectId,
            assetType: 'scene_image',
            episodeNumber: 0,
          });
        } catch (err: any) {
          // 上传失败：保留已选文件与 blob 预览，弹窗不关，用户可直接重试
          message.error(err?.message || '场景图片上传失败');
          return;
        }
        onApply(viewIndex, { imageUrl: result.url, assetId: result.assetId });
        // 写回成功后才释放 blob：提前 revoke 会让上传期间的预览 <img> 指向失效地址而裂图
        if (uploadPreviewUrl.startsWith('blob:')) URL.revokeObjectURL(uploadPreviewUrl);
      } else {
        onApply(viewIndex, { imageUrl: generatedUrl, assetId: generatedAssetId || undefined });
      }
    } catch (err: any) {
      message.error(err?.message || '场景图写回失败');
    } finally {
      setIsConfirming(false);
    }
  };

  const canConfirm = (!!generatedUrl || !!selectedFile) && !isGenerating && !isConfirming;

  return (
    <Modal
      title={isFrontView ? '生成正面场景图' : `生成「${view.name}」视角场景图`}
      open={open}
      onCancel={handleClose}
      onOk={handleConfirm}
      okText="确认"
      cancelText="取消"
      width={640}
      destroyOnHidden
      maskClosable={!isGenerating && !isConfirming}
      keyboard={!isGenerating && !isConfirming}
      okButtonProps={{ disabled: !canConfirm, loading: isConfirming }}
      confirmLoading={isConfirming}
    >
      <div className="mt-2 flex gap-4">
        {/* 左侧：图片预览区 + 模型 + 生成/上传 */}
        <div className="w-52 flex-shrink-0 flex flex-col gap-2">
          <div
            className="w-full rounded-lg overflow-hidden border border-border bg-bg-tertiary flex items-center justify-center cursor-pointer hover:border-accent-primary/50 transition-colors"
            style={{ aspectRatio: '16/9' }}
            onClick={() => previewUrl && setPreviewOpen(true)}
          >
            {isGenerating ? (
              <div className="flex flex-col items-center gap-2 text-text-muted">
                <div className="w-6 h-6 border-2 border-accent-primary border-t-transparent rounded-full animate-spin" />
                <span className="text-xs">生成中...</span>
              </div>
            ) : previewUrl ? (
              <img src={previewUrl} alt={`${view.name}场景图预览`} className="w-full h-full object-cover" />
            ) : (
              <div className="flex flex-col items-center justify-center text-text-muted p-2">
                <Plus size={24} className="opacity-40" />
                <span className="text-xs mt-1 opacity-60">点击生成</span>
              </div>
            )}
          </div>
          {/* 模型选择：正面=文生图；视角图=图生图（参照正面图） */}
          <div className="flex items-center gap-1.5">
            <Select
              value={effectiveModel}
              onChange={handleModelChange}
              options={modelCandidates.map((m) => ({
                value: m.id,
                label: (
                  <Tooltip title={m.description}>
                    <span>{m.name}</span>
                  </Tooltip>
                ),
                disabled: m.disabled,
              }))}
              className="flex-1 min-w-0"
              size="small"
              disabled={isGenerating}
              popupMatchSelectWidth={false}
            />
            <ModelPriceTag model={imageModels.find((m) => m.id === effectiveModel)} className="whitespace-nowrap" />
          </div>
          <Button
            type="primary"
            block
            size="small"
            loading={isGenerating}
            onClick={handleGenerate}
            disabled={!hasCapableModel || (!isFrontView && !frontReady)}
            title={!isFrontView && !frontReady ? '请先生成正面场景图' : undefined}
          >
            {generatedUrl || currentSlotUrl
              ? `重新生成${isFrontView ? '正面' : `「${view.name}」视角`}`
              : `生成${isFrontView ? '正面' : `「${view.name}」视角`}`}
          </Button>
          <input
            type="file"
            accept="image/*"
            ref={fileInputRef}
            onChange={handleFileSelect}
            className="hidden"
          />
          <Button
            block
            size="small"
            onClick={() => fileInputRef.current?.click()}
            className="border-border"
            disabled={isGenerating}
          >
            {uploadPreviewUrl ? '重新上传' : '本地上传'}
          </Button>
        </div>

        {/* 右侧：视角说明 + 提示词 + 参考图提示 */}
        <div className="flex-1 space-y-3">
          <div className="text-xs text-text-muted bg-bg-tertiary rounded p-2">
            {isFrontView
              ? '正面视角：纯文生图出图，是其他视角图（左侧/右侧/背面）的生成参考。'
              : `参照正面场景图生成「${view.name}」视角：${view.description}`}
          </div>
          <div>
            <label className="text-xs font-medium text-text-secondary block mb-1">场景提示词</label>
            <Input.TextArea
              value={prompt}
              onChange={(e) => handlePromptChange(e.target.value)}
              placeholder="描述场景的环境、建筑、陈设..."
              rows={5}
              className="bg-bg-tertiary border-border rounded-lg"
              disabled={isGenerating}
            />
          </div>
          {isFrontView ? (
            <div className="flex items-center gap-2 p-2 bg-bg-tertiary rounded-lg">
              <span className="text-xs text-text-muted">正面视角为纯文生图，不使用参考图</span>
            </div>
          ) : frontUrl ? (
            <div className="flex items-center gap-2 p-2 bg-bg-tertiary rounded-lg">
              <img src={frontUrl} alt="参考正面场景图" className="w-12 h-9 rounded object-cover" />
              <span className="text-xs text-text-muted">使用正面场景图作为参考</span>
            </div>
          ) : (
            <div className="flex items-center gap-2 p-2 bg-amber-500/10 border border-amber-500/30 rounded-lg">
              <span className="text-xs text-amber-400">请先生成正面场景图作为参考</span>
            </div>
          )}
          {!hasCapableModel && (
            <div className="p-2 bg-amber-500/10 border border-amber-500/30 rounded-lg">
              <span className="text-xs text-amber-400">
                当前没有{isFrontView ? '文生图' : '支持参考图（图生图）'}的图片模型，无法生成；请在模型管理中启用对应模型
              </span>
            </div>
          )}
        </div>
      </div>

      {/* 图片放大预览 */}
      <ImagePreview
        images={[previewUrl].filter(Boolean)}
        visible={previewOpen}
        currentIndex={0}
        onClose={() => setPreviewOpen(false)}
        title={`${scene.name} - ${view.name}场景图预览`}
      />
    </Modal>
  );
};
