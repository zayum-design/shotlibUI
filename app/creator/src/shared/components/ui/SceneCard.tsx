import { Card, Input, Select, Spin, Tooltip, Tag, Modal, Checkbox } from 'antd';
import { ModelPriceTag } from '@/shared/utils/modelPrice';
import {
  filterImageModelsByMode,
  resolveImageModelForMode,
} from '@/shared/utils/imageModelCapability';
import { MapPin, Sun, Cloud, RefreshCw, Image as ImageIcon, ChevronLeft, ChevronRight, Sparkles, ZoomIn, Upload, Eye, Bookmark, Trash2, Copy } from 'lucide-react';
import type { Scene } from '../../types';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { useProjectStore } from '../../stores/projectStore';
import { useState, useMemo } from 'react';
import { uploadFile } from '@/shared/utils/upload';
import { createLocalAsset } from '@/shared/api/userMaterialApi';
import type { UserMaterialItem } from '@/shared/api/userMaterialApi';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { ImagePreview } from './ImagePreview';
import { AvatarUploadDialog } from './AvatarUploadDialog';
import { SCENE_VIEWS } from '@/modules/create/drama/workflow/api/sceneApi';
import { message } from '../../utils/message';
import { useResolvedImageUrls } from '@/modules/create/drama/workflow/hooks/useWorkflowImageResolver';
import { assetDropTarget, type DraggedProjectAsset } from '@/shared/utils/assetDragDrop';
import { AssetDeleteButton } from './AssetDeleteButton';

// 场景视角标签（以 SCENE_VIEWS 为唯一事实源，避免多份副本漂移）
const VIEW_LABELS = SCENE_VIEWS.map((v) => v.name);
const VIEW_COLORS = ['blue', 'green', 'orange', 'purple'];

interface SceneCardProps {
  scene: Scene;
}

export const SceneCard: React.FC<SceneCardProps> = ({ scene }) => {
  const { updateScene, generateSceneImages, imageModels, currentProjectId, currentEpisodeNumber, sceneImageAspectRatio, activeSceneIds, duplicateScene } = useWorkflowStore();
  const [isEditingPrompt, setIsEditingPrompt] = useState(false);
  const [currentImageIndex, setCurrentImageIndex] = useState(0);
  const [sceneUploadDialogOpen, setSceneUploadDialogOpen] = useState(false);

  // 图片预览状态
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewIndex, setPreviewIndex] = useState(0);

  // 视角选择弹窗状态
  const [viewModalOpen, setViewModalOpen] = useState(false);
  const [selectedViews, setSelectedViews] = useState<number[]>([0]);

  // 添加到个人资产库状态
  const [isAddingToLibrary, setIsAddingToLibrary] = useState(false);

  // 批量解析场景图片资产
  const sceneAssetIds = useMemo(() => scene.imageAssetIds || [], [scene.imageAssetIds]);
  // resolvedMap 引用会随资产解析完成而变化 ⇒ 必须进 useMemo 依赖，
  // 否则解析完成后 memo 不重算，图片/视角标签停留在未解析的 fallback URL 上
  const { getUrl, resolvedMap } = useResolvedImageUrls(sceneAssetIds);

  // 获取当前要显示的图片URL（优先解析assetId，回退imageUrl）
  const getImageUrl = (index: number): string | undefined => {
    const assetId = scene.imageAssetIds?.[index];
    const fallbackUrl = scene.imageUrls?.[index];
    return (assetId ? getUrl(assetId) : undefined) || fallbackUrl;
  };

  // 解析后的图片 + 每张图对应的**原始槽位下标**（槽位下标 = 视角下标：
  // 0 正面 / 1 左侧 / 2 右侧 / 3 背面）。
  // 视角部分失败时压缩后的下标会与槽位错位，视角标签必须按原始槽位取，否则张冠李戴。
  const resolvedImageSlots = useMemo(() => {
    const urls: string[] = [];
    const slots: number[] = [];
    const count = Math.max(scene.imageUrls?.length || 0, scene.imageAssetIds?.length || 0);
    for (let i = 0; i < count; i++) {
      const url = getImageUrl(i);
      if (url) {
        urls.push(url);
        slots.push(i);
      }
    }
    return { urls, slots };
  }, [scene.imageUrls, scene.imageAssetIds, getUrl, resolvedMap]);

  const resolvedImageUrls = resolvedImageSlots.urls;
  // 图片数变少时（如某视角被删除/重生成失败清空）收敛当前下标，避免越界渲染破图
  const safeImageIndex =
    resolvedImageUrls.length === 0
      ? 0
      : Math.min(currentImageIndex, resolvedImageUrls.length - 1);
  // 当前显示图片对应的视角槽位（无视角语义时为 undefined）
  const currentSlotSafe = resolvedImageSlots.slots[safeImageIndex];

  // 打开场景图片预览
  const openPreview = (index: number) => {
    if (resolvedImageUrls.length === 0) return;
    setPreviewIndex(index);
    setPreviewOpen(true);
  };

  const projectAspectRatio = useProjectStore((s) => {
    const project = s.projects.find((p) => p.id === s.currentProjectId);
    return project?.aspectRatio || '16:9';
  });
  // 场景图比例优先用后端 env 下发值（sceneImageAspectRatio），未配置时回退到项目比例
  const aspectRatio = sceneImageAspectRatio || projectAspectRatio;
  const aspectClass =
    aspectRatio === '9:16'
      ? 'aspect-[9/16]'
      : aspectRatio === '21:9'
      ? 'aspect-[21/9]'
      : aspectRatio === '1:1'
      ? 'aspect-square'
      : 'aspect-video';

  const handleFieldChange = (field: keyof Scene, value: string) => {
    updateScene(scene.id, { [field]: value });
  };

  const handleModelChange = (model: string) => {
    updateScene(scene.id, { model });
  };

  // 场景 = 纯文生图（不消费参考图）：下拉框只列文生图模型
  const text2ImageModels = useMemo(
    () => filterImageModelsByMode(imageModels, 'text2image'),
    [imageModels],
  );
  // 实际生效的模型：存量数据的 scene.model 可能是图生图模型，需回退到文生图首个可用模型
  const effectiveModel = useMemo(
    () => resolveImageModelForMode(imageModels, 'text2image', scene.model),
    [imageModels, scene.model],
  );

  const handleOpenViewModal = () => {
    setSelectedViews([0]);
    setViewModalOpen(true);
  };

  const handleConfirmViews = async () => {
    setViewModalOpen(false);
    await generateSceneImages(scene.id, undefined, selectedViews);
    // ★视角槽位补记（2026-11-23）：视角标签依赖 scene.imageViewSlots，
    //   多视角生成（generateSceneImages）与批量生成（batchGenerateScenes →
    //   generateSceneImages）必须与「单张重生成」同口径记录槽位，
    //   否则用户选 4 个视角生成完，卡片上一个视角标签都不显示。
    //   store 侧已写，这里按**当前 store 值**补齐漏写的槽位
    //   （只补「确实出图」的视角，失败视角不记）——
    //   合并的是 store 里的最新值，不用闭包里的旧 scene，避免覆盖生成期间写入的槽位。
    const latest = useWorkflowStore.getState().scenes.find((s) => s.id === scene.id);
    if (!latest) return;
    const slots = new Set<number>(latest.imageViewSlots || []);
    let changed = false;
    for (const view of selectedViews) {
      if (slots.has(view)) continue;
      if (!latest.imageUrls?.[view]) continue;
      slots.add(view);
      changed = true;
    }
    if (changed) {
      updateScene(scene.id, { imageViewSlots: Array.from(slots).sort((a, b) => a - b) });
    }
  };

  // 本地上传场景照（由 AvatarUploadDialog 的 local tab 调用）
  const handleSceneFileConfirm = async (file: File) => {
    try {
      // 关键修复：场景图属于项目级资产（episode_number=0），跨集统一
      const result = await uploadFile(file, 'drama', 'scene', { projectId: currentProjectId, assetType: 'scene_image', episodeNumber: 0 });
      const newAssetIds = [...(scene.imageAssetIds || [])];
      const newUrls = [...(scene.imageUrls || []), result.url];
      // assetId 缺失也要补位：imageUrls 与 imageAssetIds 是**平行数组**，
      // 长度不一致会让 getImageUrl(i) 取到的 assetId 与 url 属于不同的图
      newAssetIds.push(result.assetId || '');
      updateScene(scene.id, { imageAssetIds: newAssetIds, imageUrls: newUrls });
      message.success('场景照已上传');
    } catch (err: any) {
      message.error(err?.message || '场景照上传失败');
    }
  };

  // 从素材库选择场景图加入（创建 image_asset 持久化，对齐头像修复 B：无 assetId 刷新后丢失）
  const handleSceneAssetSelect = async (asset: UserMaterialItem) => {
    let assetKey = '';
    if (currentProjectId && currentProjectId !== 'default') {
      try {
        const res = await projectSyncApi.createImageAssets(currentProjectId, {
          assets: [{
            episode_number: 0,
            asset_type: 'scene_image',
            original_url: asset.sourceUrl,
            source: 'asset',
            metadata: { source: 'user_asset', userAssetId: asset.id, name: asset.name },
          }],
        });
        assetKey = res?.data?.[0]?.id || '';
      } catch (e) {
        console.error('[handleSceneAssetSelect] createImageAssets 失败:', e);
      }
    }
    const newAssetIds = [...(scene.imageAssetIds || [])];
    const newUrls = [...(scene.imageUrls || []), asset.sourceUrl];
    // 平行数组必须等长（assetId 缺失补位，见上传处的说明）
    newAssetIds.push(assetKey);
    updateScene(scene.id, { imageAssetIds: newAssetIds, imageUrls: newUrls });
    setSceneUploadDialogOpen(false);
    message.success('已添加场景图');
  };

  // 从项目资产库拖入替换场景图（asset 已是 image_asset 行，直接引用 assetId）
  // 场景图只保留一张：拖入直接替换现有图片，不再追加
  const handleDropSceneImage = (asset: DraggedProjectAsset) => {
    // 拖入的图与视角语义无关 ⇒ 清空视角槽位记录（否则会沿用旧的视角标签）
    updateScene(scene.id, { imageAssetIds: [asset.assetId], imageUrls: [asset.url], imageViewSlots: [] });
    setCurrentImageIndex(0);
    message.success('已从资产库替换场景图');
  };

  // 删除当前显示的场景图（仅从场景移除引用，不删除 image_asset：资产库中的图片保留）
  // ⚠️ 按**槽位下标**（视角）删，不是展示下标：imageAssetIds/imageUrls 是按视角槽位
  //    索引的平行数组，用展示下标会删错槽位。且**置空而非过滤前移**——
  //    前移会让"背面"落到"右侧"槽位，破坏后续按视角写回的落位。
  const handleDeleteCurrentImage = () => {
    const slot = resolvedImageSlots.slots[safeImageIndex];
    if (slot == null) return;
    const newAssetIds = [...(scene.imageAssetIds || [])];
    const newUrls = [...(scene.imageUrls || [])];
    newUrls[slot] = '';
    newAssetIds[slot] = '';
    updateScene(scene.id, {
      imageAssetIds: newAssetIds,
      imageUrls: newUrls,
      imageViewSlots: (scene.imageViewSlots || []).filter((v) => v !== slot),
    });
    setCurrentImageIndex(0);
    message.success('已删除场景图');
  };

  // 将当前场景图片添加到个人资产库
  const handleAddToAssetLibrary = async () => {
    // getImageUrl 吃的是**槽位下标**；safeImageIndex 是展示下标 ⇒ 必须先做映射
    const slot = resolvedImageSlots.slots[safeImageIndex];
    if (slot == null) return;
    const imageUrl = getImageUrl(slot);
    if (!imageUrl) return;
    setIsAddingToLibrary(true);
    try {
      // 构造与 creator_instant_assets.data 一致的元数据（scene 行）
      const data = { ...scene };
      delete (data as any).id;
      delete (data as any).imageUrl;
      delete (data as any).imageUrls;
      const res = await createLocalAsset(imageUrl, 'scene', scene.name, undefined, data);
      if (res.success && res.data) {
        message.success('已添加到个人素材库');
      } else {
        message.error(res.message || '添加失败');
      }
    } catch (err: any) {
      message.error(err?.message || '添加失败');
    } finally {
      setIsAddingToLibrary(false);
    }
  };

  const handlePrevImage = () => {
    if (resolvedImageUrls.length === 0) return;
    setCurrentImageIndex((prev) => {
      // 先收敛到合法范围（图片数变少时 prev 可能已越界）
      const cur = Math.min(prev, resolvedImageUrls.length - 1);
      return cur === 0 ? resolvedImageUrls.length - 1 : cur - 1;
    });
  };

  const handleNextImage = () => {
    if (resolvedImageUrls.length === 0) return;
    setCurrentImageIndex((prev) => {
      const cur = Math.min(prev, resolvedImageUrls.length - 1);
      return cur === resolvedImageUrls.length - 1 ? 0 : cur + 1;
    });
  };

  // 新增角标：isNew 是项目级标记（最近任意一集分解都会写入并随资产行落库），
  // 仅对第2集+且属于当前分集活跃集的场景显示——第1集作为首集不应出现「新增」角标，
  // 也避免第2集新增场景的角标串到第1集视图
  const showNewBadge =
    !!scene.isNew &&
    (currentEpisodeNumber ?? 1) > 1 &&
    (!activeSceneIds?.length || activeSceneIds.includes(scene.id));

  return (
    <Card className="bg-bg-secondary border-border rounded-xl overflow-hidden relative">
      {/* 新增场景 45 度角标 */}
      {showNewBadge && (
        <div className="absolute top-0 right-0 w-16 h-16 overflow-hidden pointer-events-none z-10">
          <div className="absolute top-2 -right-8 w-28 bg-accent-primary text-white text-[10px] font-bold text-center py-0.5 shadow-sm transform rotate-45">
            新增
          </div>
        </div>
      )}
      {/* 场景头部 */}
      <div className="mb-4">
        <div className="flex items-center gap-2 mb-2">
          <Input
            value={scene.name}
            onChange={(e) => handleFieldChange('name', e.target.value)}
            className="text-lg font-semibold bg-transparent border-border flex-1 min-w-0"
            placeholder="场景名称"
          />
          {/* 删除场景（内部自带 Tooltip；已被片段引用时禁止删除） */}
          <AssetDeleteButton
            kind="scene"
            assetId={scene.id}
            assetName={scene.name}
            className="flex items-center justify-center w-8 h-8 flex-shrink-0 rounded-lg text-text-secondary hover:text-red-500 hover:bg-bg-tertiary transition-colors"
          />
        </div>
        <Input.TextArea
          value={scene.description}
          onChange={(e) => handleFieldChange('description', e.target.value)}
          className="text-sm text-text-secondary bg-transparent border-border mb-2"
          placeholder="场景描述"
          autoSize={{ minRows: 2, maxRows: 3 }}
        />
      </div>

      {/* 场景属性 */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 mb-4">
        <div className="flex items-center gap-2 text-xs text-text-secondary bg-bg-tertiary rounded p-2">
          <MapPin size={12} className="text-accent-primary" />
          <Input
            value={scene.location}
            onChange={(e) => handleFieldChange('location', e.target.value)}
            className="bg-transparent border-0 p-0 text-xs flex-1"
            placeholder="地点"
          />
        </div>
        <div className="flex items-center gap-2 text-xs text-text-secondary bg-bg-tertiary rounded p-2">
          <Sun size={12} className="text-accent-warning" />
          <Input
            value={scene.timeOfDay}
            onChange={(e) => handleFieldChange('timeOfDay', e.target.value)}
            className="bg-transparent border-0 p-0 text-xs flex-1"
            placeholder="时间段"
          />
        </div>
        <div className="flex items-center gap-2 text-xs text-text-secondary bg-bg-tertiary rounded p-2">
          <Cloud size={12} className="text-accent-info" />
          <Input
            value={scene.season}
            onChange={(e) => handleFieldChange('season', e.target.value)}
            className="bg-transparent border-0 p-0 text-xs flex-1"
            placeholder="季节"
          />
        </div>
        <div className="flex items-center gap-2 text-xs text-text-secondary bg-bg-tertiary rounded p-2">
          <Cloud size={12} className="text-text-muted" />
          <Input
            value={scene.weather}
            onChange={(e) => handleFieldChange('weather', e.target.value)}
            className="bg-transparent border-0 p-0 text-xs flex-1"
            placeholder="天气"
          />
        </div>
      </div>

      {/* 提示词编辑 */}
      <div className="mb-4">
        <label className="text-xs text-text-muted mb-1 block">场景提示词</label>
        {isEditingPrompt ? (
          <Input.TextArea
            value={scene.imagePrompt}
            onChange={(e) => handleFieldChange('imagePrompt', e.target.value)}
            onBlur={() => setIsEditingPrompt(false)}
            autoFocus
            autoSize={{ minRows: 2, maxRows: 4 }}
            className="bg-bg-tertiary border-border text-sm"
          />
        ) : (
          <div
            onClick={() => setIsEditingPrompt(true)}
            className="bg-bg-tertiary rounded p-2 text-sm text-text-secondary cursor-pointer hover:bg-bg-tertiary/80 transition-colors"
          >
            <span className="truncate block">{scene.imagePrompt}</span>
          </div>
        )}
      </div>

      {/* 图片计数 + 图片模型选择（放在生成按钮上方，先选模型再点生成） */}
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-2 flex-shrink-0 whitespace-nowrap">
          {resolvedImageUrls.length > 1 && (
            <span className="text-xs text-text-muted">
              ({safeImageIndex + 1}/{resolvedImageUrls.length})
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <Select
            value={effectiveModel}
            onChange={handleModelChange}
            options={text2ImageModels.map((m) => ({
              value: m.id,
              label: (
                <Tooltip title={m.description}>
                  <span>{m.name}</span>
                </Tooltip>
              ),
              disabled: m.disabled,
            }))}
            size="small" className="flex-1 min-w-0" popupMatchSelectWidth={false} />
          <ModelPriceTag model={imageModels.find(m => m.id === effectiveModel)} className="whitespace-nowrap" />
        </div>
      </div>

      {/* 生成场景图片按钮（生成按钮占满整行剩余宽度） */}
      <div className="flex mb-4 gap-2">
        <button
          onClick={handleOpenViewModal}
          disabled={scene.isGenerating}
          className="flex flex-1 items-center justify-center gap-2 px-4 py-2 bg-gradient-to-r from-accent-primary to-accent-secondary text-white rounded-lg hover:opacity-90 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed text-sm"
        >
          {scene.isGenerating ? (
            <>
              <Spin size="small" />
              <span>生成中...</span>
            </>
          ) : (
            <>
              <Sparkles size={14} />
              {resolvedImageUrls.length > 0 ? '重新生成' : '生成场景图片'}
            </>
          )}
        </button>
        <Tooltip title="上传场景图">
          <button
            onClick={() => setSceneUploadDialogOpen(true)}
            className="flex items-center gap-1.5 px-3 py-2 border border-border text-text-secondary rounded-lg hover:border-accent-primary/60 hover:text-accent-primary transition-colors text-sm"
          >
            <Upload size={14} />
            上传
          </button>
        </Tooltip>
        <Tooltip title="复制场景（仅复制文字，不带图片）">
          <button
            onClick={() => duplicateScene(scene.id)}
            className="flex items-center gap-1.5 px-3 py-2 border border-border text-text-secondary rounded-lg hover:border-accent-primary/60 hover:text-accent-primary transition-colors text-sm"
          >
            <Copy size={14} />
            复制
          </button>
        </Tooltip>
        <AvatarUploadDialog
          open={sceneUploadDialogOpen}
          onClose={() => setSceneUploadDialogOpen(false)}
          onConfirm={handleSceneFileConfirm}
          showSceneLibraryTab
          onSelectSceneAsset={handleSceneAssetSelect}
          title="选择场景图片来源"
          okText="确认"
          uploadLabel="场景图"
        />
      </div>

      {/* 场景图片预览 - 轮播样式 */}
      <div className="mb-4">
        {/* 单个大图 + 左右箭头切换（支持从项目资产库拖入场景图追加） */}
        <div
          className={`relative ${aspectClass} rounded bg-bg-tertiary overflow-hidden group`}
          {...assetDropTarget(['scene_image'], '场景图', handleDropSceneImage)}
        >
          {scene.isGenerating ? (
            <div className="absolute inset-0 flex items-center justify-center">
              <Spin size="small" />
            </div>
          ) : resolvedImageUrls.length > 0 ? (
            <>
              <div
                className="w-full h-full cursor-pointer"
                onClick={() => openPreview(safeImageIndex)}
              >
                <img
                  src={resolvedImageUrls[safeImageIndex]}
                  alt={`场景图片 ${safeImageIndex + 1}`}
                  className="w-full h-full object-cover"
                  onError={(e) => {
                    console.error(`图片加载失败: ${resolvedImageUrls[safeImageIndex]}`, e);
                    e.currentTarget.style.display = 'none';
                  }}
                />
                <div className="absolute inset-0 bg-black/30 opacity-0 group-hover:opacity-100 transition-opacity flex flex-col items-center justify-center gap-3 pointer-events-none">
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      openPreview(currentImageIndex);
                    }}
                    className="w-10 h-10 rounded-full bg-white/20 hover:bg-white/40 flex items-center justify-center pointer-events-auto transition-colors"
                    title="预览"
                  >
                    <ZoomIn size={20} className="text-white" />
                  </button>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      handleAddToAssetLibrary();
                    }}
                    disabled={isAddingToLibrary}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-white text-xs pointer-events-auto transition-colors bg-white/20 hover:bg-white/40 disabled:opacity-50"
                    title="添加到我的个人素材库"
                  >
                    {isAddingToLibrary ? (
                      <Spin size="small" />
                    ) : (
                      <Bookmark size={14} />
                    )}
                    添加到我的素材库
                  </button>
                </div>
              </div>
              <div className="absolute top-1 left-1 flex items-center gap-1">
                <div className="bg-black/50 text-white text-xs px-2 py-1 rounded">
                  图片 {safeImageIndex + 1}/{resolvedImageUrls.length}
                </div>
                {/* 视角标签：只有「视角图」槽位才显示——上传/拖入的图没有视角语义
                    （imageViewSlots 被显式清空为空数组）⇒ 不标视角。
                    存量数据兜底：imageViewSlots 是后加的字段，本次改动之前生成的场景
                    从未写过（undefined）⇒ 按「图数 = 视角数」判定是否显示，
                    否则存量场景的视角标签会永久消失。 */}
                {currentSlotSafe != null &&
                  currentSlotSafe < VIEW_LABELS.length &&
                  (scene.imageViewSlots
                    ? scene.imageViewSlots.includes(currentSlotSafe)
                    : resolvedImageSlots.slots.length === VIEW_LABELS.length) && (
                  <Tag color={VIEW_COLORS[currentSlotSafe]} className="m-0 text-xs">
                    {VIEW_LABELS[currentSlotSafe]}视角
                  </Tag>
                )}
              </div>
              {/* 右上角删除按钮（z-20：避免被右侧全高切换箭头遮挡） */}
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  handleDeleteCurrentImage();
                }}
                className="absolute top-1 right-1 z-20 w-7 h-7 rounded-full bg-black/50 hover:bg-red-500 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                title="删除图片"
              >
                <Trash2 size={13} className="text-white" />
              </button>
            </>
          ) : (
            <div className="absolute inset-0 flex items-center justify-center">
              <ImageIcon size={32} className="text-text-muted" />
            </div>
          )}

          {/* 左右切换箭头 */}
          {resolvedImageUrls.length > 1 && (
            <>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  handlePrevImage();
                }}
                className="absolute left-0 top-0 bottom-0 w-8 flex items-center justify-center bg-black/30 opacity-0 group-hover:opacity-100 transition-opacity z-10"
              >
                <ChevronLeft size={20} className="text-white" />
              </button>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  handleNextImage();
                }}
                className="absolute right-0 top-0 bottom-0 w-8 flex items-center justify-center bg-black/30 opacity-0 group-hover:opacity-100 transition-opacity z-10"
              >
                <ChevronRight size={20} className="text-white" />
              </button>
            </>
          )}

        </div>
      </div>

      {/* 图片预览 */}
      <ImagePreview
        images={resolvedImageUrls}
        visible={previewOpen}
        currentIndex={previewIndex}
        onClose={() => setPreviewOpen(false)}
        title={`${scene.name} - 场景图片`}
      />

      {/* 视角选择弹窗 */}
      <Modal
        title={
          <div className="flex items-center gap-2">
            <Eye size={18} className="text-accent-primary" />
            <span>选择场景生成视角</span>
          </div>
        }
        open={viewModalOpen}
        onOk={handleConfirmViews}
        onCancel={() => setViewModalOpen(false)}
        okText="确认生成"
        cancelText="取消"
        okButtonProps={{ disabled: selectedViews.length === 0 }}
      >
        <div className="py-4">
          <p className="text-sm text-text-secondary mb-4">
            请选择需要生成的场景视角，默认只生成正面视角。
            {scene.imageUrls && scene.imageUrls.length > 0 && (
              <span className="text-amber-500 ml-1">
                注意：将重新生成所选的 {selectedViews.length} 张图片，其它视角保持不变。
              </span>
            )}
          </p>
          <div className="grid grid-cols-2 gap-3">
            {SCENE_VIEWS.map((view, index) => (
              <div
                key={view.angle}
                className={`p-3 rounded-lg border cursor-pointer transition-all ${
                  selectedViews.includes(index)
                    ? 'border-accent-primary bg-accent-primary/10'
                    : 'border-border hover:border-accent-primary/50'
                }`}
                onClick={() => {
                  setSelectedViews((prev) =>
                    prev.includes(index)
                      ? prev.filter((v) => v !== index)
                      : [...prev, index]
                  );
                }}
              >
                <div className="flex items-center gap-2">
                  <Checkbox checked={selectedViews.includes(index)} />
                  <span className="font-medium text-sm">{view.name}</span>
                </div>
                <p className="text-xs text-text-muted mt-1 ml-6">{view.description}</p>
              </div>
            ))}
          </div>
          <div className="mt-4 text-xs text-text-muted bg-bg-tertiary rounded p-2">
            已选择 {selectedViews.length} 个视角，将生成 {selectedViews.length} 张图片
          </div>
        </div>
      </Modal>
    </Card>
  );
};
