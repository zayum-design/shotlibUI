import React, { useMemo } from 'react';
import { Button, Select, Tooltip, Spin } from 'antd';
import { RefreshCw, Image as ImageIcon, ZoomIn, Upload, Check } from 'lucide-react';
import type { Character } from '@/shared/types';
import { FULL_BODY_LABELS } from '@/shared/types';
import {
  filterImageModelsByMode,
  resolveImageModelForMode,
} from '@/shared/utils/imageModelCapability';
import { useResolvedImageUrl } from '@/modules/create/drama/workflow/hooks/useWorkflowImageResolver';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import { readAnyCompliance } from '@/modules/create/drama/workflow/providers/compliance-factory';

/** 从 projectSyncApi 缓存读取图片合规状态 */
const getIsCompliant = (img: any): boolean => {
  if (!img?.assetId) return false;
  const imgData = projectSyncApi.getCachedImageData(img.assetId);
  const compliance = imgData ? readAnyCompliance(imgData) : undefined;
  return !!compliance?.isCompliant;
};

interface ImageModel {
  id: string;
  name: string;
  description?: string;
  disabled?: boolean;
  supports?: {
    text_to_image?: boolean;
    image_to_image?: boolean;
    reference_image_max_count?: number;
    [key: string]: unknown;
  };
}

interface CharacterFullBodySectionProps {
  character: Character;
  fullBodyImage: Character['fullBodyImages'] extends (infer U)[] | undefined ? U : never;
  hasFullBody: boolean;
  isGeneratingFullBody: boolean;
  imageModels: ImageModel[];
  selectedViewsModel: string;
  setSelectedViewsModel: (v: string) => void;
  fullbodyFileInputRef: React.RefObject<HTMLInputElement | null>;
  onGenerateViews: () => void;
  onRegenerateFullBody: () => void;
  onFullbodyUpload: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onFullBodyPreview: () => void;
  /** 打开多视图生成历史弹窗 */
  onOpenHistory?: () => void;
  /** 是否有生成历史（无历史时按钮禁用） */
  hasHistory?: boolean;
}

/**
 * 角色右侧全身照区：图片展示 + 模型选择 + 操作按钮
 */
export const CharacterFullBodySection: React.FC<CharacterFullBodySectionProps> = ({
  character,
  fullBodyImage,
  hasFullBody,
  isGeneratingFullBody,
  imageModels,
  selectedViewsModel,
  setSelectedViewsModel,
  fullbodyFileInputRef,
  onGenerateViews,
  onRegenerateFullBody,
  onFullbodyUpload,
  onFullBodyPreview,
  onOpenHistory,
  hasHistory,
}) => {
  const resolvedFullBodyUrl = useResolvedImageUrl(fullBodyImage?.assetId, fullBodyImage?.imageUrl);
  const hasFullBodyResolved = !!resolvedFullBodyUrl;

  // 全身照/多视图 = 图生图编辑：必须以头像为参考图（保证人物一致性），
  // 下拉框只列支持参考图的模型，避免选到纯文生图模型导致参考图被 adapter 静默丢弃。
  const refImageModels = useMemo(
    () => filterImageModelsByMode(imageModels, 'image2image'),
    [imageModels],
  );
  const effectiveViewsModel = useMemo(
    () => resolveImageModelForMode(imageModels, 'image2image', selectedViewsModel),
    [imageModels, selectedViewsModel],
  );

  return (
    <>
      <div
        className="aspect-video w-full rounded-lg bg-bg-tertiary overflow-hidden relative cursor-pointer border border-border group"
        onClick={() => hasFullBodyResolved && onFullBodyPreview()}
      >
        {isGeneratingFullBody ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/40 z-10">
            <Spin size="default" />
            <span className="mt-2 text-xs text-white">生成中...</span>
          </div>
        ) : hasFullBodyResolved ? (
          <>
            {/* 合规角标：右上角「历史」标签存在时移到其左侧，避免重叠 */}
            {getIsCompliant(fullBodyImage) && (
              <Tooltip title="已通过合规检查">
                <div className={`absolute top-1 z-20 w-3 h-3 bg-cyan-500 text-white rounded-full flex items-center justify-center shadow-sm ${hasHistory ? 'right-9' : 'right-1'}`}>
                  <Check size={8} strokeWidth={4} />
                </div>
              </Tooltip>
            )}
            <img
              src={resolvedFullBodyUrl}
              alt={FULL_BODY_LABELS[0]}
              className="w-full h-full object-cover"
            />
            <div className="absolute inset-0 bg-black/30 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
              <ZoomIn size={24} className="text-white" />
            </div>
          </>
        ) : (
          <div className="absolute inset-0 flex flex-col items-center justify-center text-text-muted">
            <ImageIcon size={32} className="mb-1 opacity-50" />
            <span className="text-xs">暂无全身照</span>
          </div>
        )}

        {/* 右上角历史入口（常显，含无图状态——清空后仍可从历史恢复）： */}
        {hasHistory && onOpenHistory && (
          <button
            className="absolute top-1 right-1 z-30 px-1.5 py-0.5 bg-black/60 hover:bg-accent-primary text-white text-[10px] font-bold rounded shadow-sm transition-colors"
            onClick={(e) => {
              e.stopPropagation();
              onOpenHistory();
            }}
          >
            历史
          </button>
        )}

        {/* 悬浮重新生成按钮（hover 显示；原右上角让位给「历史」标签，移至左上角） */}
        {hasFullBodyResolved && !isGeneratingFullBody && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              onRegenerateFullBody();
            }}
            className="absolute top-1.5 left-1.5 w-7 h-7 rounded-full bg-black/50 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity z-10"
            title="重新生成"
          >
            <RefreshCw size={12} className="text-white" />
          </button>
        )}

        {/* 图片内部底部悬浮标题 */}
        <div className="absolute bottom-0 left-0 right-0 px-2 py-2 bg-gradient-to-t from-black/70 to-transparent opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center pointer-events-none">
          <span className="text-sm font-medium text-white drop-shadow">{FULL_BODY_LABELS[0]}</span>
        </div>
      </div>

      {/* 图片下方：模型下拉框 + 操作按钮（两行） */}
      <div className="flex flex-col gap-2 mt-2.5">
        <Select
          value={effectiveViewsModel}
          onChange={(v) => setSelectedViewsModel(v)}
          options={refImageModels.map((m) => ({
            value: m.id,
            label: (
              <Tooltip title={m.description}>
                <span>{m.name}</span>
              </Tooltip>
            ),
            disabled: m.disabled,
          }))}
          size="small"
          popupMatchSelectWidth={false}
          style={{ minWidth: 90 }}
        />
        <div className="flex items-center gap-2">
          <Button
            type="text"
            size="small"
            onClick={onGenerateViews}
            loading={character.isGeneratingViews}
            disabled={!character.avatarImages || character.avatarImages.length === 0}
            className="text-accent-primary hover:text-accent-primary/80 px-3 h-[24px] py-0 border border-border flex-1 text-xs"
            title={character.avatarImages && character.avatarImages.length > 0
              ? '使用当前头像作为参考生成全身照'
              : '请先生成头像'}
          >
            {hasFullBody ? '重新生成' : '生成多视图'}
          </Button>
          <Button
            size="small"
            onClick={() => fullbodyFileInputRef.current?.click()}
            icon={<Upload size={12} />}
            className="flex-1 text-xs"
          >
            本地上传
          </Button>
        </div>
        <input
          type="file"
          accept="image/*"
          ref={fullbodyFileInputRef}
          onChange={onFullbodyUpload}
          className="hidden"
        />
      </div>
    </>
  );
};
