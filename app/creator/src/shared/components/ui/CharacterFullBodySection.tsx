import React from 'react';
import { Button, Select, Tooltip, Spin } from 'antd';
import { RefreshCw, Image as ImageIcon, ZoomIn, Upload, Check } from 'lucide-react';
import type { Character } from '@/shared/types';
import { FULL_BODY_LABELS } from '@/shared/types';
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
  supports?: { image_to_image?: boolean; [key: string]: unknown };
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
}) => {
  const resolvedFullBodyUrl = useResolvedImageUrl(fullBodyImage?.assetId, fullBodyImage?.imageUrl);
  const hasFullBodyResolved = !!resolvedFullBodyUrl;

  // 下拉框恢复全量图片模型(文生图+图生图):纯文生图模型不支持消费头像参考
  // (adapter 按 supports.image_to_image 静默丢弃),选择时给出提示,由用户自行权衡
  const refImageModels = imageModels;
  const effectiveViewsModel = selectedViewsModel;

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
            {getIsCompliant(fullBodyImage) && (
              <Tooltip title="已通过合规检查">
                <div className="absolute top-1 right-1 z-20 w-3 h-3 bg-cyan-500 text-white rounded-full flex items-center justify-center shadow-sm">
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

        {/* 悬浮重新生成按钮 */}
        {hasFullBodyResolved && !isGeneratingFullBody && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              onRegenerateFullBody();
            }}
            className="absolute top-1.5 right-1.5 w-7 h-7 rounded-full bg-black/50 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity z-10"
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
              <Tooltip
                title={
                  m.supports?.image_to_image === true
                    ? m.description
                    : `${m.description || m.name}（文生图：不使用头像参考，仅按描述生成）`
                }
              >
                <span>
                  {m.name}
                  {m.supports?.image_to_image !== true && (
                    <span className="text-text-muted text-xs ml-1">·文生图</span>
                  )}
                </span>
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
