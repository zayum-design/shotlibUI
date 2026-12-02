import { Card, Input, Select, Spin, Tooltip, Modal } from 'antd';
import { ModelPriceTag } from '@/shared/utils/modelPrice';
import {
  canConsumeReferenceImage,
  filterImageModelsByMode,
  resolveImageModelForMode,
} from '@/shared/utils/imageModelCapability';
import { MapPin, Sun, Cloud, RefreshCw, Image as ImageIcon, Sparkles, Upload, Bookmark, Trash2, Copy, Pencil } from 'lucide-react';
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
import { PromptAiRewriteButton } from '@/modules/create/drama/workflow/components/PromptAiRewrite';
import { FuseStyleButton } from '@/modules/create/drama/workflow/components/FuseStyleButton';
import { SceneViewDialog } from './SceneViewDialog';

// 场景视角配色（槽位下标 = 视角下标：0 正面 / 1 左侧 / 2 右侧 / 3 背面，名称以 SCENE_VIEWS 为唯一事实源）
const VIEW_COLORS = ['blue', 'green', 'orange', 'purple'];

interface SceneCardProps {
  scene: Scene;
}

export const SceneCard: React.FC<SceneCardProps> = ({ scene }) => {
  const {
    updateScene,
    generateSceneImages,
    regenerateSceneImage,
    applySceneViewImage,
    imageModels,
    currentProjectId,
    currentEpisodeNumber,
    sceneImageAspectRatio,
    activeSceneIds,
    duplicateScene,
  } = useWorkflowStore();
  const [isEditingPrompt, setIsEditingPrompt] = useState(false);
  const [sceneUploadDialogOpen, setSceneUploadDialogOpen] = useState(false);

  // 视角生成弹窗：当前打开的视角槽位下标（null=关闭；两段式：生成预览 → 确认写回）
  const [viewDialogSlot, setViewDialogSlot] = useState<number | null>(null);
  // 原位重新生成中的视角槽位（spinner 展示；正面批量生成走 scene.isGenerating）
  const [regeneratingSlot, setRegeneratingSlot] = useState<number | null>(null);

  // 图片预览状态
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewIndex, setPreviewIndex] = useState(0);

  // 添加到个人资产库状态
  const [isAddingToLibrary, setIsAddingToLibrary] = useState(false);

  // 批量解析场景图片资产
  const sceneAssetIds = useMemo(() => scene.imageAssetIds || [], [scene.imageAssetIds]);
  const { getUrl } = useResolvedImageUrls(sceneAssetIds);

  // 槽位图 URL（槽位下标 = 视角下标）：assetId 解析优先，回退 imageUrl
  const slotUrl = (slot: number): string =>
    (scene.imageAssetIds?.[slot] ? getUrl(scene.imageAssetIds[slot]) : undefined) || scene.imageUrls?.[slot] || '';
  const frontUrl = slotUrl(0);
  // 非空槽位图列表（预览用，按槽位顺序）
  const allSlotUrls = SCENE_VIEWS.map((_, i) => slotUrl(i)).filter(Boolean);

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

  // 正面（与批量生成）= 纯文生图口径：下拉框只列文生图模型
  const text2ImageModels = useMemo(
    () => filterImageModelsByMode(imageModels, 'text2image'),
    [imageModels],
  );
  // 实际生效的模型：存量数据的 scene.model 可能是图生图模型，需回退到文生图首个可用模型
  const effectiveModel = useMemo(
    () => resolveImageModelForMode(imageModels, 'text2image', scene.model),
    [imageModels, scene.model],
  );

  // 项目里是否存在可用的图生图模型（视角图必须参照正面图，纯文生图模型会丢弃参考图）
  const hasRefCapableModel = useMemo(
    () => (imageModels || []).some((m) => !m.disabled && canConsumeReferenceImage(m)),
    [imageModels],
  );

  // ===== 生成 =====
  // 正面生成/重新生成：只出正面（不再弹视角选择弹窗）
  const handleGenerateFront = async () => {
    if (scene.isGenerating) return;
    await generateSceneImages(scene.id);
  };

  // 视角图原位重新生成：参照正面场景图（store 内已做「正面为空拦截 + 图生图模型口径」）
  const handleRegenerateView = async (slot: number) => {
    if (regeneratingSlot !== null || scene.isGenerating) return;
    if (!frontUrl) {
      message.warning('请先生成正面场景图，再生成其他视角');
      return;
    }
    if (!hasRefCapableModel) {
      message.warning('当前没有支持参考图（图生图）的图片模型，无法参照正面图生成视角图');
      return;
    }
    setRegeneratingSlot(slot);
    try {
      await regenerateSceneImage(scene.id, slot);
    } finally {
      setRegeneratingSlot(null);
    }
  };

  // 清空指定视角槽位（仅移除引用，不删除 image_asset：资产库中的图片保留）
  // 置空而非过滤前移——前移会让"背面"落到"右侧"槽位，破坏按视角写回的落位
  const handleClearSlot = (slot: number) => {
    const newUrls = [...(scene.imageUrls || [])];
    const newAssets = [...(scene.imageAssetIds || [])];
    while (newUrls.length <= slot) newUrls.push('');
    while (newAssets.length <= slot) newAssets.push('');
    newUrls[slot] = '';
    newAssets[slot] = '';
    updateScene(scene.id, {
      imageUrls: newUrls,
      imageAssetIds: newAssets,
      imageViewSlots: (scene.imageViewSlots || []).filter((v) => v !== slot),
    });
    message.success('已删除场景图');
  };

  // 删除正面：正面是其他视角图的生成参考，二次确认并明示影响
  const handleClearFront = () => {
    Modal.confirm({
      title: '删除正面场景图',
      content: '正面是其他视角图（左侧/右侧/背面）的生成参考，删除后这些视角将无法重新生成。确定删除吗？',
      okText: '删除',
      okType: 'danger',
      cancelText: '取消',
      onOk: () => handleClearSlot(0),
    });
  };

  // 从项目资产库拖入替换指定视角槽位（asset 已是 image_asset 行，直接引用 assetId）
  const handleDropToSlot = (slot: number, asset: DraggedProjectAsset) => {
    const newUrls = [...(scene.imageUrls || [])];
    const newAssets = [...(scene.imageAssetIds || [])];
    while (newUrls.length <= slot) newUrls.push('');
    while (newAssets.length <= slot) newAssets.push('');
    newUrls[slot] = asset.url;
    newAssets[slot] = asset.assetId;
    // 拖入的图没有「生成视角图」语义，移除该槽位标记（imageViewSlots 仅作数据语义保留）
    updateScene(scene.id, {
      imageAssetIds: newAssets,
      imageUrls: newUrls,
      imageViewSlots: (scene.imageViewSlots || []).filter((v) => v !== slot),
    });
    message.success('已从资产库替换场景图');
  };

  // ===== 写入正面槽位（上传/素材库）=====
  // 正面是场景代表图（下游使用）与其他视角图的生成参考，上传一律落在正面（槽位 0）。
  // 上传/素材库的图不是「多视角生成」产物 ⇒ 与拖入替换同口径，移除该槽位的视角图标记
  const writeFrontSlot = (url: string, assetId: string) => {
    const newUrls = [...(scene.imageUrls || [])];
    const newAssets = [...(scene.imageAssetIds || [])];
    while (newUrls.length <= 0) newUrls.push('');
    while (newAssets.length <= 0) newAssets.push('');
    newUrls[0] = url;
    newAssets[0] = assetId;
    updateScene(scene.id, {
      imageAssetIds: newAssets,
      imageUrls: newUrls,
      imageViewSlots: (scene.imageViewSlots || []).filter((v) => v !== 0),
    });
  };

  // 本地上传场景照（由 AvatarUploadDialog 的 local tab 调用）
  const handleSceneFileConfirm = async (file: File) => {
    try {
      // 关键修复：场景图属于项目级资产（episode_number=0），跨集统一
      const result = await uploadFile(file, 'drama', 'scene', { projectId: currentProjectId, assetType: 'scene_image', episodeNumber: 0 });
      writeFrontSlot(result.url, result.assetId || '');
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
    writeFrontSlot(asset.sourceUrl, assetKey);
    setSceneUploadDialogOpen(false);
    message.success('已添加场景图');
  };

  // 将正面场景图添加到个人资产库
  const handleAddToAssetLibrary = async () => {
    if (!frontUrl) return;
    setIsAddingToLibrary(true);
    try {
      // 构造与 creator_instant_assets.data 一致的元数据（scene 行）
      const data = { ...scene };
      delete (data as any).id;
      delete (data as any).imageUrl;
      delete (data as any).imageUrls;
      const res = await createLocalAsset(frontUrl, 'scene', scene.name, undefined, data);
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

  // 打开场景图片预览（全部非空槽位图，index 为预览列表下标）
  const openPreview = (index: number) => {
    if (allSlotUrls.length === 0) return;
    setPreviewIndex(Math.min(index, allSlotUrls.length - 1));
    setPreviewOpen(true);
  };

  // 新增角标：isNew 是项目级标记（最近任意一集分解都会写入并随资产行落库），
  // 仅对第2集+且属于当前分集活跃集的场景显示——第1集作为首集不应出现「新增」角标，
  // 也避免第2集新增场景的角标串到第1集视图
  const showNewBadge =
    !!scene.isNew &&
    (currentEpisodeNumber ?? 1) > 1 &&
    (!activeSceneIds?.length || activeSceneIds.includes(scene.id));

  // hover 三按钮（样式与形象照槽位一致）：修改=打开视角弹窗 / 重新生成=原位直出 / 删除=清空槽位
  // - 容器 pointer-events-none：点击按钮外的任意区域穿透到底层图片 → 触发放大预览
  // - 按钮外包一层 span 承接 pointer-events-auto 与 title：Chrome 对 disabled 按钮不派发鼠标事件、
  //   也不显示其 title；Firefox 会把 disabled 按钮的点击抛给父元素 ⇒ 统一由 span 承接
  // - 正面大图用 corner 布局（右上角、不带遮罩）：正面另有「添加到素材库」按钮层，
  //   若三按钮也居中会与之重叠（遮住文字，且点中心区域会误触素材库按钮）
  // - busy：任一生成进行中（正面批量/单卡 或 某视角原位生成）禁用「修改/重新生成」，
  //   避免并发写槽位、以及在正面重生成期间基于旧正面图生成视角图；「删除」不受 busy 影响
  //   （只取决于该槽位有无图，删除其他槽位与进行中的生成互不干扰）
  const renderSlotActions = (slot: number, layout: 'corner' | 'center' = 'center') => {
    const url = slotUrl(slot);
    const locked = slot > 0 && !frontUrl;
    const busy = scene.isGenerating || regeneratingSlot !== null;
    const buttonClass = layout === 'corner'
      ? 'w-6 h-6 rounded-full bg-black/60 flex items-center justify-center hover:bg-black/80 disabled:opacity-40 disabled:cursor-not-allowed'
      : 'w-6 h-6 rounded-full bg-white/20 flex items-center justify-center hover:bg-white/40 disabled:opacity-40 disabled:cursor-not-allowed';
    const action = (title: string, disabled: boolean, onClick: (e: React.MouseEvent) => void, icon: React.ReactNode) => (
      <span className="inline-flex pointer-events-auto" title={title}>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onClick(e);
          }}
          disabled={disabled}
          className={buttonClass}
        >
          {icon}
        </button>
      </span>
    );
    return (
      <div
        className={
          layout === 'corner'
            ? 'absolute top-1 right-1 z-20 flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none'
            : 'absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-1 pointer-events-none'
        }
      >
        {action(locked ? '请先生成正面场景图' : '修改', locked || busy, () => setViewDialogSlot(slot), <Pencil size={10} className="text-white" />)}
        {action(
          locked ? '请先生成正面场景图' : url ? '重新生成' : '生成图片',
          locked || busy,
          () => {
            if (slot === 0) {
              handleGenerateFront();
            } else {
              handleRegenerateView(slot);
            }
          },
          <RefreshCw size={10} className="text-white" />,
        )}
        {action(
          url ? '删除' : '暂无图片可删除',
          !url,
          () => {
            if (slot === 0) {
              handleClearFront();
            } else {
              Modal.confirm({
                title: '删除场景图',
                content: `确定删除「${SCENE_VIEWS[slot]?.name || ''}」视角场景图吗？`,
                okText: '删除',
                okType: 'danger',
                cancelText: '取消',
                onOk: () => handleClearSlot(slot),
              });
            }
          },
          <Trash2 size={10} className="text-white" />,
        )}
      </div>
    );
  };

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
        <div className="flex items-center justify-between mb-1">
          <label className="text-xs text-text-muted">场景提示词</label>
          <PromptAiRewriteButton
            label="场景提示词"
            kind="scene"
            value={scene.imagePrompt}
            asset={scene}
            onApply={(next) => updateScene(scene.id, { imagePrompt: next })}
          />
          <FuseStyleButton
            label="场景提示词"
            assetType="scene"
            prompt={scene.imagePrompt}
            onApply={(next) => updateScene(scene.id, { imagePrompt: next })}
          />
        </div>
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

      {/* 图片模型选择（放在生成按钮上方，先选模型再点生成） */}
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-2 flex-shrink-0 whitespace-nowrap">
          <span className="text-xs text-text-muted">正面模型</span>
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

      {/* 生成场景图按钮：只生成正面（不再弹视角选择弹窗） */}
      <div className="flex mb-4 gap-2">
        <button
          onClick={handleGenerateFront}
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
              {frontUrl ? '重新生成正面' : '生成场景图'}
            </>
          )}
        </button>
        <Tooltip title="上传场景图（写入正面槽位）">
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

      {/* 场景图：正面大图（槽位 0）+ 左侧/右侧/背面 3 个视角小占位 */}
      <div className="mb-4 space-y-2">
        {/* 正面（槽位 0）：下游使用的代表图，其他视角图的生成参考 */}
        <div
          className={`relative ${aspectClass} rounded bg-bg-tertiary overflow-hidden group`}
          {...assetDropTarget(['scene_image'], '正面场景图', (asset) => handleDropToSlot(0, asset))}
        >
          {/* 常驻视角标签 */}
          <span className="absolute top-1 left-1 z-20 text-[9px] leading-none px-1 py-0.5 rounded bg-black/60 text-blue-300 pointer-events-none">
            正面
          </span>
          {/* 生成中：仅正面批量/单卡生成时转圈（视角图原位生成走 regeneratingSlot，不误伤正面） */}
          {scene.isGenerating && regeneratingSlot === null ? (
            <div className="absolute inset-0 flex items-center justify-center">
              <Spin size="small" />
            </div>
          ) : frontUrl ? (
            <>
              <div
                className="w-full h-full cursor-pointer"
                onClick={() => openPreview(0)}
              >
                <img
                  src={frontUrl}
                  alt="正面场景图"
                  className="w-full h-full object-cover"
                  onError={(e) => {
                    console.error(`图片加载失败: ${frontUrl}`, e);
                    e.currentTarget.style.display = 'none';
                  }}
                />
                {/* 点击图片任意处放大预览（可切换查看 4 张视角图）；hover 仅保留素材库按钮，置于底部居中，
                    不遮挡画面中心，也不与右上角的三按钮重叠 */}
                <div className="absolute inset-0 bg-black/30 opacity-0 group-hover:opacity-100 transition-opacity flex items-end justify-center pb-2 pointer-events-none">
                  <span className="inline-flex pointer-events-auto" title="添加到我的个人素材库">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleAddToAssetLibrary();
                      }}
                      disabled={isAddingToLibrary}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-white text-xs transition-colors bg-white/20 hover:bg-white/40 disabled:opacity-50"
                    >
                      {isAddingToLibrary ? (
                        <Spin size="small" />
                      ) : (
                        <Bookmark size={14} />
                      )}
                      添加到我的素材库
                    </button>
                  </span>
                </div>
              </div>
            </>
          ) : (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-1">
              <ImageIcon size={32} className="text-text-muted" />
              <span className="text-xs text-text-muted">待生成</span>
            </div>
          )}
          {/* hover 三按钮（修改/重新生成/删除）：正面用右上角布局，不与素材库按钮重叠 */}
          {!scene.isGenerating && renderSlotActions(0, 'corner')}
        </div>

        {/* 左侧/右侧/背面 3 个视角小占位（正面生成成功后才可生成） */}
        <div className="grid grid-cols-3 gap-2">
          {SCENE_VIEWS.slice(1).map((view, idx) => {
            const slot = idx + 1;
            const url = slotUrl(slot);
            const isRegenerating = regeneratingSlot === slot;
            const locked = !frontUrl;
            return (
              <div
                key={view.angle}
                className={`relative ${aspectClass} rounded bg-bg-tertiary overflow-hidden group`}
                {...assetDropTarget(['scene_image'], `${view.name}场景图`, (asset) => handleDropToSlot(slot, asset))}
              >
                {/* 常驻视角标签 */}
                <span className={`absolute top-0.5 left-0.5 z-20 text-[8px] leading-none px-1 py-0.5 rounded bg-black/60 pointer-events-none ${VIEW_COLORS[slot] === 'green' ? 'text-green-300' : VIEW_COLORS[slot] === 'orange' ? 'text-orange-300' : 'text-purple-300'}`}>
                  {view.name}
                </span>
                {isRegenerating ? (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-1">
                    <Spin size="small" />
                    <span className="text-[9px] text-text-muted">生成中</span>
                  </div>
                ) : url ? (
                  <img
                    src={url}
                    alt={`${view.name}视角场景图`}
                    className="w-full h-full object-cover cursor-pointer"
                    onClick={() => openPreview(allSlotUrls.indexOf(url))}
                    onError={(e) => {
                      console.error(`图片加载失败: ${url}`, e);
                      e.currentTarget.style.display = 'none';
                    }}
                  />
                ) : (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-0.5">
                    <ImageIcon size={14} className="text-text-muted opacity-60" />
                    <span className="text-[9px] text-text-muted px-1 text-center leading-tight">
                      {locked ? '先生成正面' : '待生成'}
                    </span>
                  </div>
                )}
                {/* hover 三按钮（正面有图才可生成/修改视角图） */}
                {!isRegenerating && renderSlotActions(slot)}
              </div>
            );
          })}
        </div>
      </div>

      {/* 图片预览（全部非空槽位图） */}
      <ImagePreview
        images={allSlotUrls}
        visible={previewOpen}
        currentIndex={previewIndex}
        onClose={() => setPreviewOpen(false)}
        title={`${scene.name} - 场景图片`}
      />

      {/* 视角生成弹窗（两段式：生成预览 → 确认写回；参照形象照弹窗） */}
      {viewDialogSlot !== null && (
        <SceneViewDialog
          scene={scene}
          viewIndex={viewDialogSlot}
          open
          onClose={() => setViewDialogSlot(null)}
          onApply={(slot, image) => {
            applySceneViewImage(scene.id, slot, image);
            setViewDialogSlot(null);
            message.success(`已更新「${SCENE_VIEWS[slot]?.name || ''}」场景图`);
          }}
          imageModels={imageModels}
          projectId={currentProjectId}
          onModelChange={(model) => updateScene(scene.id, { viewModel: model })}
        />
      )}
    </Card>
  );
};
