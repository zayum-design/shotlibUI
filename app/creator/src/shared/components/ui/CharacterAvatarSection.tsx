import React, { useState, useEffect, useMemo } from 'react';
import { Button, Input, Select, Spin, Tooltip } from 'antd';
import { Image as ImageIcon, ZoomIn, Upload, Check, Bookmark, Copy, Crop } from 'lucide-react';
import { ModelPriceTag } from '@/shared/utils/modelPrice';
import {
  filterImageModelsByMode,
  resolveImageModelForMode,
} from '@/shared/utils/imageModelCapability';
import { createCharacterComplianceAsset } from '@/shared/api/userMaterialApi';
import { message } from '@/shared/utils/message';
import type { Character } from '@/shared/types';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import { useResolvedImageUrl } from '@/modules/create/drama/workflow/hooks/useWorkflowImageResolver';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { readAnyCompliance } from '@/modules/create/drama/workflow/providers/compliance-factory';
import { AssetDeleteButton } from './AssetDeleteButton';
import type { SeedanceCompliance } from '@/modules/create/drama/workflow/providers/volcengine/compliance';

/** 从 projectSyncApi 缓存读取图片合规信息（含 isCompliant/groupId/url 等） */
const getAvatarCompliance = (img: any): SeedanceCompliance | undefined => {
  if (!img?.assetId) return undefined;
  const imgData = projectSyncApi.getCachedImageData(img.assetId);
  return imgData ? readAnyCompliance(imgData) : undefined;
};

/** 从 projectSyncApi 缓存读取图片合规状态 */
const getIsCompliant = (img: any): boolean => !!getAvatarCompliance(img)?.isCompliant;

interface ImageModel {
  id: string;
  name: string;
  description?: string;
  disabled?: boolean;
  supports?: {
    text_to_image?: boolean;
    image_to_image?: boolean;
    reference_image_max_count?: number;
  };
}

interface CharacterAvatarSectionProps {
  character: Character;
  firstAvatarIndex: number;
  imageModels: ImageModel[];
  onUpdateCharacter: (id: string, data: Partial<Character>) => void;
  onModelChange: (model: string) => void;
  onGenerateAvatar: () => void;
  onOpenAvatarUpload: () => void;
  onAvatarPreview: () => void;
  /** 打开头像生成历史弹窗（右上角历史按钮） */
  onOpenHistory?: () => void;
  /** 是否有生成历史（无历史时按钮禁用） */
  hasHistory?: boolean;
  /** 打开头像裁剪弹窗（有当前头像且地址可覆盖时才传，不传不显示裁剪按钮） */
  onOpenCrop?: () => void;
  /** 裁剪是否进行中（覆盖上传期间禁用按钮） */
  isCropping?: boolean;
  /**
   * 裁剪版本号变更信号（仅触发重渲染）：
   * 真实的裁剪版本号从 projectSyncApi 缓存的 image_asset.data.croppedAt 读取——
   * 它随后端持久化，刷新后 resolve 重新填充缓存仍能读到。
   */
  cropSignal?: number;
}

/**
 * 角色头像 + 名称/描述/模型选择/生成按钮（左侧上半部分）
 */
export const CharacterAvatarSection: React.FC<CharacterAvatarSectionProps> = ({
  character,
  firstAvatarIndex,
  imageModels,
  onUpdateCharacter,
  onModelChange,
  onGenerateAvatar,
  onOpenAvatarUpload,
  onAvatarPreview,
  onOpenHistory,
  hasHistory,
  onOpenCrop,
  isCropping,
  cropSignal,
}) => {
  // 添加到个人资产库状态
  const [isAddingToLibrary, setIsAddingToLibrary] = useState(false);
  // 新增角标：isNew 是项目级标记，仅对第2集+且属于当前分集活跃集的角色显示——
  // 第1集作为首集不应出现「新增」角标，也避免第2集新增角色的角标串到第1集视图
  const { activeCharacterIds, currentEpisodeNumber, duplicateCharacter } = useWorkflowStore();
  const showNewBadge =
    !!character.isNew &&
    (currentEpisodeNumber ?? 1) > 1 &&
    (!activeCharacterIds?.length || activeCharacterIds.includes(character.id));

  const currentAvatarUrl = character.avatarImages?.[firstAvatarIndex]?.imageUrl;
  const resolvedAvatarUrl = useResolvedImageUrl(undefined, currentAvatarUrl);

  // 展示用 URL：头像被裁剪覆盖后对象地址不变，浏览器/CDN 会命中旧缓存 ⇒
  // 按 image_asset.data.croppedAt（裁剪时持久化写入）拼 ?v= 强制取新图。
  // 每次渲染直接读缓存（不 memo），刷新后 resolve 填充缓存的重渲染也能拿到。
  // 仅展示层加参：store 与后端存的 imageUrl 保持原地址不变。
  const avatarImgSrc = useMemo(() => {
    void cropSignal; // 裁剪后 bump 以触发重算
    if (!resolvedAvatarUrl) return resolvedAvatarUrl;
    const croppedAt = projectSyncApi.getCachedImageData(
      character.avatarImages?.[firstAvatarIndex]?.assetId || '',
    )?.croppedAt as number | undefined;
    if (!croppedAt) return resolvedAvatarUrl;
    return `${resolvedAvatarUrl}${resolvedAvatarUrl.includes('?') ? '&' : '?'}v=${croppedAt}`;
  }, [resolvedAvatarUrl, cropSignal, character.avatarImages, firstAvatarIndex]);

  // 头像 = 纯文生图（不消费参考图）：下拉框只列文生图模型，
  // 避免用户选到图生图编辑模型（无参考图时会走参考图分支直接报错）。
  const text2ImageModels = useMemo(
    () => filterImageModelsByMode(imageModels, 'text2image'),
    [imageModels],
  );
  // 实际生效的模型：存量数据的 character.model 可能是图生图模型，需回退到文生图首个可用模型
  const effectiveModel = useMemo(
    () => resolveImageModelForMode(imageModels, 'text2image', character.avatarModel || character.model),
    [imageModels, character.avatarModel, character.model],
  );

  // 将当前头像添加到个人素材库
  const handleAddToAssetLibrary = async () => {
    if (!currentAvatarUrl) return;

    setIsAddingToLibrary(true);
    try {
      const avatarImg = character.avatarImages?.[firstAvatarIndex];
      // 读取头像已记录的合规信息（含 isCompliant/groupId/url）
      const compliance = getAvatarCompliance(avatarImg);

      // 素材来源按角色头像来源映射：AI 生成 -> ai，本地上传 -> upload，素材/真人 -> asset
      const sourceMap: Record<string, string> = {
        generated: 'ai',
        upload: 'upload',
        asset: 'asset',
      };
      const source = sourceMap[character.avatarSource || ''] || 'ai';

      // 构造规范化 data（与 creator_instant_assets.data 结构对齐）
      const data: Record<string, any> = {
        asset_type: 'character_image',
        thumbnail_url: null,
        status: 'active',
        source,
        metadata: {
          characterName: character.name || '',
          name: '头像',
          prompt: character.avatarPrompt || '',
          kind: 'avatar',
        },
      };
      // 头像已通过合规检查时附加 seedance（火山引擎 assetId/资产 URL/素材组，便于后续追溯）
      if (compliance) {
        data.seedance = {
          assetId: compliance.assetId,
          isCompliant: compliance.isCompliant,
          groupId: compliance.groupId,
          url: compliance.url,
        };
      }

      const res = await createCharacterComplianceAsset(
        currentAvatarUrl,
        currentAvatarUrl,
        data,
        '头像',
      );
      if (res.success && res.data) {
        // 同步更新角色头像的素材库关联状态，使打勾立即显示
        const updatedAvatarImages = [...(character.avatarImages || [])];
        if (updatedAvatarImages[firstAvatarIndex]) {
          updatedAvatarImages[firstAvatarIndex] = {
            ...updatedAvatarImages[firstAvatarIndex],
            userAssetId: res.data.id,
            assetType: res.data.assetType,
          };
          onUpdateCharacter(character.id, { avatarImages: updatedAvatarImages });
        }
        message.success('已添加到个人素材库');
      } else {
        message.error(res.message || '添加失败');
      }
    } catch (err: any) {
      message.error(err?.message || '添加失败，请重试');
    } finally {
      setIsAddingToLibrary(false);
    }
  };

  return (
    <div className="flex items-start gap-4 mb-4">
      {/* 头像预览 */}
      <div
        className="relative w-24 h-24 rounded-lg overflow-hidden bg-bg-tertiary flex-shrink-0 group cursor-pointer"
        onClick={onAvatarPreview}
      >
        {/* 右上角标签（新增/合规/历史入口） */}
        <div className="absolute top-1 right-1 z-20 flex flex-col gap-1 items-end">
          {showNewBadge && (
            <span className="px-1.5 py-0.5 bg-accent-primary text-white text-[10px] font-bold rounded shadow-sm">
              新增
            </span>
          )}
          {resolvedAvatarUrl && getIsCompliant(character.avatarImages?.[firstAvatarIndex]) && (
            <Tooltip title="已通过合规检查">
              <div className="w-3 h-3 bg-cyan-500 text-white rounded-full flex items-center justify-center shadow-sm">
                <Check size={8} strokeWidth={4} />
              </div>
            </Tooltip>
          )}
          {hasHistory && onOpenHistory && (
            <Tooltip title="生成历史：罗列历次生成/替换前的旧头像，点选恢复为当前使用">
              <button
                className="px-1.5 py-0.5 bg-black/60 hover:bg-accent-primary text-white text-[10px] font-bold rounded shadow-sm transition-colors"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenHistory();
                }}
              >
                历史
              </button>
            </Tooltip>
          )}
        </div>
        {character.avatarSource === 'asset' ? (
          character.avatarImages?.[firstAvatarIndex]?.assetType === 'character' ? (
            <div className="absolute bottom-1 left-1 z-20 px-1.5 py-0.5 bg-emerald-500 text-white text-[10px] font-bold rounded shadow-sm">
              素材
            </div>
          ) : (
            <div className="absolute bottom-1 left-1 z-20 px-1.5 py-0.5 bg-amber-500 text-white text-[10px] font-bold rounded shadow-sm">
              真人
            </div>
          )
        ) : character.avatarSource === 'upload' ? (
          <div className="absolute bottom-1 left-1 z-20 px-1.5 py-0.5 bg-blue-500 text-white text-[10px] font-bold rounded shadow-sm">
            上传
          </div>
        ) : character.avatarSource === 'generated' ? (
          <div className="absolute bottom-1 left-1 z-20 px-1.5 py-0.5 bg-purple-500 text-white text-[10px] font-bold rounded shadow-sm">
            虚拟
          </div>
        ) : null}
        {character.isGeneratingAvatar ? (
          <div className="w-full h-full flex items-center justify-center">
            <Spin />
          </div>
        ) : resolvedAvatarUrl ? (
          <>
            <img
              src={avatarImgSrc}
              alt={character.name}
              className="w-full h-full object-cover"
            />
            {/* 裁剪保存中：在原头像上叠加遮罩 + loading（保留旧图可见，直到 OSS 覆盖完成） */}
            {isCropping && (
              <div className="absolute inset-0 z-20 bg-black/50 flex flex-col items-center justify-center gap-1">
                <Spin />
                <span className="text-white text-[10px]">保存中…</span>
              </div>
            )}
            <div className="absolute inset-0 bg-black/30 opacity-0 group-hover:opacity-100 transition-opacity flex flex-col items-center justify-center gap-2">
              <ZoomIn size={20} className="text-white" />
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  handleAddToAssetLibrary();
                }}
                disabled={isAddingToLibrary}
                className="flex items-center gap-1 px-2 py-1 rounded-full text-white text-[10px] pointer-events-auto transition-colors bg-white/20 hover:bg-white/40"
                title="添加到我的个人素材库"
              >
                {isAddingToLibrary ? (
                  <Spin size="small" />
                ) : (
                  <Bookmark size={10} />
                )}
                添加
              </button>
            </div>
          </>
        ) : character.gender === '女' ? (
          <div className="w-full h-full flex items-center justify-center text-pink-400">
            <span className="text-3xl">♀</span>
          </div>
        ) : character.gender === '男' ? (
          <div className="w-full h-full flex items-center justify-center text-blue-400">
            <span className="text-3xl">♂</span>
          </div>
        ) : (
          <div className="w-full h-full flex items-center justify-center text-text-muted">
            <ImageIcon size={24} />
          </div>
        )}
      </div>

      {/* 角色信息 */}
      <div className="flex-1 min-w-0 space-y-2">
        <Input
          value={character.name}
          onChange={(e) => onUpdateCharacter(character.id, { name: e.target.value })}
          className="text-base font-semibold bg-transparent border-border"
          placeholder="角色名称"
        />
        <Input
          value={character.description}
          onChange={(e) => onUpdateCharacter(character.id, { description: e.target.value })}
          className="text-sm text-text-secondary bg-transparent border-border"
          placeholder="角色描述"
        />
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs text-text-muted whitespace-nowrap">图片模型:</span>
          <Select
            value={effectiveModel}
            onChange={onModelChange}
            options={text2ImageModels.map((m) => ({
              value: m.id,
              label: (
                <Tooltip title={m.description}>
                  <span>{m.name}</span>
                </Tooltip>
              ),
              disabled: m.disabled,
            }))}
            size="small" popupMatchSelectWidth={false} />
          <ModelPriceTag model={imageModels.find(m => m.id === effectiveModel)} />
          <Button
            onClick={onGenerateAvatar}
            loading={character.isGeneratingAvatar}
            icon={<ImageIcon size={14} />}
            size="small"
            className="bg-accent-primary text-white"
          >
            {character.avatarImages && character.avatarImages.length > 0 ? '重生成头像' : '生成头像'}
          </Button>
          <Tooltip title="本地上传头像">
            <Button
              onClick={onOpenAvatarUpload}
              icon={<Upload size={14} />}
              size="small"
              className="text-text-secondary border-border"
            />
          </Tooltip>
          {onOpenCrop && (
            <Tooltip title="裁剪当前头像：裁剪结果按原地址原文件名覆盖保存（URL 不变）">
              <Button
                onClick={onOpenCrop}
                loading={isCropping}
                disabled={!resolvedAvatarUrl || character.isGeneratingAvatar}
                icon={<Crop size={14} />}
                size="small"
                className="text-text-secondary border-border"
              />
            </Tooltip>
          )}
          <Tooltip title="复制角色（仅复制文字，不带图片/音频）">
            <Button
              onClick={() => duplicateCharacter(character.id)}
              icon={<Copy size={14} />}
              size="small"
              className="text-text-secondary border-border"
            />
          </Tooltip>
          {/* 删除角色（内部自带 Tooltip；已被片段引用时禁止删除） */}
          <AssetDeleteButton
            kind="character"
            assetId={character.id}
            assetName={character.name}
            className="flex items-center justify-center h-8 px-1 flex-shrink-0 rounded-lg text-text-secondary border border-border hover:text-red-500 hover:border-red-500/60 transition-colors"
          />
        </div>
      </div>
    </div>
  );
};
