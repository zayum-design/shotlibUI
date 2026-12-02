import React, { useState } from 'react';
import { Tooltip, Spin, Modal, Input, Button } from 'antd';
import { RefreshCw, Image as ImageIcon, Plus, Trash2, Check, Pencil } from 'lucide-react';
import type { Character } from '@/shared/types';
import { MAX_PORTRAITS_PER_CHARACTER } from '@/shared/types';
import { useResolvedImageUrls } from '@/modules/create/drama/workflow/hooks/useWorkflowImageResolver';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { readAnyCompliance } from '@/modules/create/drama/workflow/providers/compliance-factory';
import { assetDropTarget, type DraggedProjectAsset } from '@/shared/utils/assetDragDrop';
import { pushCharacterImageHistory } from '@/shared/utils/characterImageHistory';
import { message } from '@/shared/utils/message';
import { PromptAiRewriteButton } from '@/modules/create/drama/workflow/components/PromptAiRewrite';

/** 从缓存读取图片合规状态 */
const getIsCompliant = (assetId?: string): boolean => {
  if (!assetId) return false;
  const imgData = projectSyncApi.getCachedImageData(assetId);
  const compliance = imgData ? readAnyCompliance(imgData) : undefined;
  return !!compliance?.isCompliant;
};

interface CharacterPortraitGridProps {
  character: Character;
  /** 打开形象照编辑弹窗（修改名称/提示词/参考图后生成） */
  onOpenPortraitDialog: (actualIndex?: number) => void;
  /** 槽位原位直接重新生成（跳过弹窗，沿用槽位提示词/名称） */
  onRegeneratePortrait: (actualIndex: number) => void;
  onRemovePortrait: (actualIndex: number) => void;
  onPreviewPortrait: (actualIndex: number) => void;
  /** 打开形象照生成历史弹窗（标题行右侧历史按钮） */
  onOpenHistory?: () => void;
  /** 生成历史条数（0 时按钮禁用） */
  historyCount?: number;
}

/**
 * 角色形象照网格：9 张形象照展示 + 添加按钮
 * 按当前分集过滤，只展示属于当前分集的形象照；历史分集（含未标记分集的旧照，
 * 第 2 集起）归入「复用历史形象照」区，由用户点选后才复制到本集。
 */
export const CharacterPortraitGrid: React.FC<CharacterPortraitGridProps> = ({
  character,
  onOpenPortraitDialog,
  onRegeneratePortrait,
  onRemovePortrait,
  onPreviewPortrait,
  onOpenHistory,
  historyCount,
}) => {
  const currentEpisodeNumber = useWorkflowStore((state) => state.currentEpisodeNumber);
  const updateCharacter = useWorkflowStore((state) => state.updateCharacter);

  // 分集归属口径（本组件内统一）：未标记分集的旧数据（episodeNumber === undefined）
  // 是引入分集标记前的存量形象照，仅第 1 集视为本集；第 2 集起一律视为历史照，
  // 进「复用历史形象照」区供用户选择，不再每集都被当成本集形象照直接展示
  // （2026-11-29 事故：刘爷/家仆导入的旧照在第 4 集直接显示为本集形象照、无复用入口）
  const isFirstEpisode = (currentEpisodeNumber ?? 1) <= 1;
  const isCurrentEpisodePortrait = (
    img: NonNullable<Character['fullBodyImages']>[number] | undefined,
  ) =>
    !!img &&
    (img.episodeNumber === currentEpisodeNumber ||
      (img.episodeNumber === undefined && isFirstEpisode));

  // 本集配额计数（store 口径：未标记分集的旧照也占名额），与 addPortraitImages /
  // useCharacterPortrait.handleFileSelect 的当前分集计数一致，避免 UI 可加但提交被截断
  const episodeQuotaCount = (character.fullBodyImages || []).filter(
    (img) =>
      img?.isPortrait !== false &&
      (img?.episodeNumber === undefined || img?.episodeNumber === currentEpisodeNumber),
  ).length;

  // 形象照名称编辑：双击名称进入编辑，点对号（或回车）保存
  const [editingNameIndex, setEditingNameIndex] = useState<number | null>(null);
  const [editingNameValue, setEditingNameValue] = useState('');

  const handleStartEditName = (actualIndex: number, currentName: string) => {
    setEditingNameIndex(actualIndex);
    setEditingNameValue(currentName);
  };

  const handleSaveName = (actualIndex: number) => {
    const newName = editingNameValue.trim();
    if (!newName) {
      message.warning('形象照名称不能为空');
      return;
    }
    const images = [...(character.fullBodyImages || [])];
    if (!images[actualIndex]) return;
    if (images[actualIndex].name === newName) {
      setEditingNameIndex(null);
      return;
    }
    // 同一角色【同一分集】下形象照名不得重复（名称会用于分镜提示词的形象照引用匹配）。
    // 关键修复（2026-11-19）：fullBodyImages 是跨集共享数组，同名形象照在不同分集
    // 合法共存（如「苏杰-晚间男装照」第 10~18 集各一条）；旧写法按整条数组查重，
    // 会把「本集唯一」误判为「全角色重名」而拒绝改名。
    const duplicated = images.some(
      (img, idx) =>
        idx !== actualIndex &&
        img?.isPortrait !== false &&
        img?.name === newName &&
        // 只查本集槽位（与 portraitItems 展示口径一致）：历史照跨集同名合法共存
        isCurrentEpisodePortrait(img),
    );
    if (duplicated) {
      message.warning(`本集已存在同名形象照「${newName}」，请换一个名称`);
      return;
    }
    images[actualIndex] = { ...images[actualIndex], name: newName };
    updateCharacter(character.id, { fullBodyImages: images });
    setEditingNameIndex(null);
    message.success('形象照名称已更新');
  };

  // 从项目资产库拖入替换指定槽位形象照（保留槽位元数据 name/prompt/episodeNumber）
  const handleDropToSlot = (actualIndex: number, asset: DraggedProjectAsset) => {
    const images = [...(character.fullBodyImages || [])];
    if (!images[actualIndex]) return;
    // 旧槽位图入生成历史（拖拽替换不删除旧资产文件，直接引用）
    pushCharacterImageHistory(useWorkflowStore, character.id, 'portrait', images[actualIndex], { slotIndex: actualIndex });
    images[actualIndex] = { ...images[actualIndex], assetId: asset.assetId, imageUrl: asset.url, isGenerating: false };
    updateCharacter(character.id, { fullBodyImages: images });
    message.success('已从资产库替换形象照');
  };

  // 从项目资产库拖入到「添加」按钮：追加新形象照槽位
  // 关键修复（2026-11-19）：fullBodyImages 是跨集共享数组，旧写法用整条数组长度
  // 当上限（images.length >= 9），别的集占满后本集就再也加不了形象照。
  // 改为按【当前分集】的槽位数判上限，命名也按本集序号。
  const handleDropToAdd = (asset: DraggedProjectAsset) => {
    const images = [...(character.fullBodyImages || [])];
    // 上限沿用配额口径（含未标记分集的旧照），与组件级 episodeQuotaCount 同源
    const episodeSlotCount = episodeQuotaCount;
    if (episodeSlotCount >= MAX_PORTRAITS_PER_CHARACTER) {
      message.warning(`本集形象照已达 ${MAX_PORTRAITS_PER_CHARACTER} 张上限`);
      return;
    }
    images.push({
      assetId: asset.assetId,
      imageUrl: asset.url,
      name: `形象照 ${episodeSlotCount + 1}`,
      isPortrait: true,
      isGenerating: false,
      episodeNumber: currentEpisodeNumber,
    } as any);
    updateCharacter(character.id, { fullBodyImages: images });
    message.success('已从资产库添加形象照');
  };


  // 按当前分集过滤形象照，保留真实索引用于回调
  const portraitItems = (character.fullBodyImages || [])
    .map((img, index) => ({ img, actualIndex: index }))
    .filter(({ img }) => isCurrentEpisodePortrait(img));

  // 历史分集的形象照（有图）：仅早于当前分集的可复用到当前分集；
  // 第1集没有历史分集，不展示复用区；后续分集的形象照对当前集是"未来"而非"历史"，也不展示；
  // 未标记分集的旧照（episodeNumber === undefined）第 2 集起同样视为历史，进本区供复用
  // 复用 = 追加一条 episodeNumber=当前分集的副本（共享同一 assetId/imageUrl），
  // 原分集的形象照保持不变；副本即成为本集形象照，视频生成/提示词标记自然可用
  const reusableItems = (character.fullBodyImages || [])
    .map((img, index) => ({ img, actualIndex: index }))
    .filter(({ img }) =>
      // 槽位可能是稀疏数组的空位（undefined）⇒ 可选链，与 episodeQuotaCount 口径一致
      !!img &&
      img.isPortrait !== false &&
      !!(img.imageUrl || img.assetId) &&
      ((img.episodeNumber !== undefined && img.episodeNumber < currentEpisodeNumber) ||
        (img.episodeNumber === undefined && !isFirstEpisode)),
    );

  // 添加上限沿用配额口径（含未标记分集的旧照占名额），与 store 配额一致
  const canAddPortrait = episodeQuotaCount < MAX_PORTRAITS_PER_CHARACTER;

  // 复用历史形象照到当前分集；本集已有同名形象照时弹确认框，确认后覆盖同名条目
  const handleReusePortrait = (img: NonNullable<Character['fullBodyImages']>[number]) => {
    const images = [...(character.fullBodyImages || [])];
    const name = img.name || '形象照';
    // 同一角色同一分集下形象照名不得重复（名称用于分镜提示词的形象照引用匹配）
    // 只查【本集】同名槽位（与 portraitItems 口径一致）且排除源槽位自身：
    // 未标记分集的历史照若被查重命中，会被改写成当前集（episodeNumber 被覆盖），
    // 其他分集就再也看不到这张照
    const duplicateIndex = images.findIndex(
      (x) =>
        x !== img &&
        x?.isPortrait !== false &&
        x?.name === name &&
        x?.episodeNumber === currentEpisodeNumber,
    );
    const doReuse = () => {
      if (duplicateIndex >= 0) {
        // 覆盖本集同名条目（保留槽位位置，不占用新名额）
        images[duplicateIndex] = { ...img, isGenerating: false, episodeNumber: currentEpisodeNumber };
      } else {
        if (!canAddPortrait) {
          message.warning('本集形象照已达 9 张上限，请先删除后再复用');
          return;
        }
        images.push({ ...img, isGenerating: false, episodeNumber: currentEpisodeNumber });
      }
      updateCharacter(character.id, { fullBodyImages: images });
      message.success(
        duplicateIndex >= 0 ? `已覆盖本集形象照「${name}」` : `已复用形象照「${name}」到本集`,
      );
    };
    if (duplicateIndex >= 0) {
      Modal.confirm({
        title: '覆盖同名形象照',
        content: `本集已存在同名形象照「${name}」，确认用复用的形象照覆盖它吗？`,
        okText: '覆盖',
        cancelText: '取消',
        onOk: doReuse,
      });
      return;
    }
    doReuse();
  };

  const portraitImages = [...portraitItems, ...reusableItems].map(({ img }) => img);
  const { getUrl } = useResolvedImageUrls(portraitImages.map((img) => img.assetId));

  return (
    <div className="mt-3">
      <div className="flex items-center gap-2 mb-2">
        <span className="text-xs text-text-muted">形象照</span>
        <span className="text-xs text-text-muted">
          ({portraitItems.length}/9)
        </span>
        <Tooltip title="形象照生成历史：罗列历次生成/替换前的旧图，点选可恢复为当前使用">
          <Button
            size="small"
            type="text"
            onClick={onOpenHistory}
            disabled={!historyCount}
            className="ml-auto text-text-secondary hover:text-accent-primary"
          >
            历史{historyCount ? `(${historyCount})` : ''}
          </Button>
        </Tooltip>
      </div>
      {/* 固定 5 列，条目尺寸不随数量变化 */}
      <div
        className="grid gap-2"
        style={{ gridTemplateColumns: 'repeat(5, minmax(0, 1fr))' }}
      >
        {portraitItems.map(({ img, actualIndex }, displayIndex) => {
          const resolvedUrl = getUrl(img.assetId) || img.imageUrl || '';
          return (
            <div key={`portrait-${actualIndex}`} className="flex flex-col items-center gap-1 min-w-0">
              <div
                className="relative w-full rounded-lg overflow-hidden bg-bg-tertiary flex-shrink-0 group cursor-pointer border border-border"
                style={{ aspectRatio: '16/9' }}
                onClick={() => resolvedUrl ? onPreviewPortrait(actualIndex) : undefined}
                {...assetDropTarget(['character_image'], '形象照', (asset) => handleDropToSlot(actualIndex, asset))}
              >
                {resolvedUrl && getIsCompliant(img.assetId) && (
                  <Tooltip title="已通过合规检查">
                    <div className="absolute top-1 right-1 z-20 w-3 h-3 bg-cyan-500 text-white rounded-full flex items-center justify-center shadow-sm">
                      <Check size={8} strokeWidth={4} />
                    </div>
                  </Tooltip>
                )}
                {resolvedUrl ? (
                  <img
                    src={resolvedUrl}
                    alt={img.name || `形象照 ${displayIndex + 1}`}
                    className="w-full h-full object-cover"
                  />
                ) : img.isGenerating ? (
                  <div className="w-full h-full flex flex-col items-center justify-center gap-1.5">
                    <Spin size="small" />
                    <span className="text-xs text-text-muted">生成中...</span>
                  </div>
                ) : (
                  <div className="w-full h-full flex flex-col items-center justify-center gap-1.5">
                    <ImageIcon size={28} className="text-text-muted" />
                    <span className="text-xs text-text-muted truncate px-1.5 max-w-full">
                      {img.name || '未生成'}
                    </span>
                  </div>
                )}
                {/* hover 操作按钮：生成中不展示，避免遮挡槽位 spinner */}
                {!img.isGenerating && (
                  <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-1">
                    {/* 修改：打开形象照编辑弹窗（原刷新按钮的行为） */}
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenPortraitDialog(actualIndex);
                      }}
                      className="w-6 h-6 rounded-full bg-white/20 flex items-center justify-center hover:bg-white/40"
                      title="修改"
                    >
                      <Pencil size={10} className="text-white" />
                    </button>
                    {/* 重新生成：跳过弹窗，沿用槽位提示词直接生成图片 */}
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onRegeneratePortrait(actualIndex);
                      }}
                      className="w-6 h-6 rounded-full bg-white/20 flex items-center justify-center hover:bg-white/40"
                      title={resolvedUrl ? '重新生成' : '生成图片'}
                    >
                      <RefreshCw size={10} className="text-white" />
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        Modal.confirm({
                          title: '删除形象照',
                          content: `确定要删除形象照「${img.name || `形象照${displayIndex + 1}`}」吗？`,
                          okText: '删除',
                          okType: 'danger',
                          cancelText: '取消',
                          onOk: () => onRemovePortrait(actualIndex),
                        });
                      }}
                      className="w-6 h-6 rounded-full bg-white/20 flex items-center justify-center hover:bg-white/40"
                      title="删除"
                    >
                      <Trash2 size={10} className="text-white" />
                    </button>
                  </div>
                )}
              </div>
              {/* 形象照名称：双击进入编辑，对号/回车保存，Esc 取消 */}
              {editingNameIndex === actualIndex ? (
                <div className="flex items-center gap-0.5 w-full">
                  <Input
                    size="small"
                    value={editingNameValue}
                    autoFocus
                    onChange={(e) => setEditingNameValue(e.target.value)}
                    onPressEnter={() => handleSaveName(actualIndex)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') setEditingNameIndex(null);
                    }}
                    className="text-xs"
                    maxLength={20}
                  />
                  <button
                    onClick={() => handleSaveName(actualIndex)}
                    className="flex-shrink-0 w-5 h-5 rounded-full bg-accent-primary/20 flex items-center justify-center hover:bg-accent-primary/40"
                    title="保存"
                  >
                    <Check size={12} className="text-accent-primary" />
                  </button>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-0.5 w-full min-w-0">
                  <span
                    className="text-xs text-text-secondary text-center truncate w-full cursor-text hover:text-accent-primary"
                    title={`${img.name || ''}（双击编辑）`}
                    onDoubleClick={() => handleStartEditName(actualIndex, img.name || `形象照${displayIndex + 1}`)}
                  >
                    {img.name || `形象照${displayIndex + 1}`}
                  </span>
                  {/* AI改写：改写该形象照的提示词（与卡片其他提示词输入框同一功能） */}
                  <PromptAiRewriteButton
                    label={`形象照「${img.name || `形象照${displayIndex + 1}`}」提示词`}
                    kind="portrait"
                    value={img.prompt || ''}
                    asset={character}
                    onApply={(next) => {
                      const images = [...(character.fullBodyImages || [])];
                      if (!images[actualIndex]) return;
                      images[actualIndex] = { ...images[actualIndex], prompt: next };
                      updateCharacter(character.id, { fullBodyImages: images });
                    }}
                  />
                </div>
              )}
            </div>
          );
        })}
        {/* Add 按钮 */}
        {canAddPortrait && (
          <div key="add-portrait" className="flex flex-col items-center gap-1 min-w-0">
            <button
              onClick={() => onOpenPortraitDialog()}
              className="w-full rounded-lg border-2 border-dashed border-border hover:border-accent-primary/60 flex items-center justify-center text-text-muted hover:text-accent-primary transition-colors bg-bg-tertiary/50"
              style={{ aspectRatio: '16/9' }}
              title="添加形象照"
              {...assetDropTarget(['character_image'], '形象照', handleDropToAdd)}
            >
              <Plus size={20} />
            </button>
            <span className="text-xs text-text-muted text-center w-full">添加</span>
          </div>
        )}
      </div>

      {/* 复用历史形象照：其他分集已生成的形象照，一键复制到本集 */}
      {reusableItems.length > 0 && (
        <div className="mt-4">
          <div className="flex items-center gap-2 mb-2">
            <span className="text-xs text-text-muted">复用历史形象照</span>
            <span className="text-xs text-text-muted">（{reusableItems.length}）</span>
          </div>
          <div
            className="grid gap-2"
            style={{ gridTemplateColumns: 'repeat(5, minmax(0, 1fr))' }}
          >
            {reusableItems.map(({ img, actualIndex }) => {
              const resolvedUrl = getUrl(img.assetId) || img.imageUrl || '';
              return (
                <div key={`reusable-${actualIndex}`} className="flex flex-col items-center gap-1 min-w-0">
                  <div
                    className="relative w-full rounded-lg overflow-hidden bg-bg-tertiary flex-shrink-0 group cursor-pointer border border-border"
                    style={{ aspectRatio: '16/9' }}
                    onClick={() => resolvedUrl ? onPreviewPortrait(actualIndex) : undefined}
                  >
                    {/* 来源分集角标（未标记分集的旧照显示「历史」） */}
                    <span className="absolute top-1 left-1 z-20 text-[9px] leading-none px-1 py-0.5 rounded bg-black/60 text-white pointer-events-none">
                      {img.episodeNumber === undefined ? '历史' : `第${img.episodeNumber}集`}
                    </span>
                    {resolvedUrl ? (
                      <img
                        src={resolvedUrl}
                        alt={img.name || '形象照'}
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center">
                        <ImageIcon size={28} className="text-text-muted" />
                      </div>
                    )}
                    {/* hover 复用按钮 */}
                    <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleReusePortrait(img);
                        }}
                        className="px-2 h-6 rounded-full bg-accent-primary text-white text-[10px] font-medium flex items-center justify-center hover:bg-accent-primary/85"
                        title="复制此形象照到当前分集"
                      >
                        复用到本集
                      </button>
                    </div>
                  </div>
                  <span className="text-xs text-text-secondary text-center truncate w-full">
                    {img.name || '形象照'}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
