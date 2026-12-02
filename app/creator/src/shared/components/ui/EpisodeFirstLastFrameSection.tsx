import React from 'react';
import { Button, Select, Spin, Tooltip } from 'antd';
import { Edit3, Image as ImageIcon, ZoomIn } from 'lucide-react';
import { ModelPriceTag } from '@/shared/utils/modelPrice';
import type { Episode, Character, Scene } from '../../types';
import { renderVisualPrompt } from '@/modules/create/drama/workflow/utils/workflowUtils';
import { resolveFrameImageModel, filterFrameImageModels } from '@/modules/create/drama/workflow/utils/frameImageModel';
import { stripPromptToText } from '@/modules/create/drama/workflow/stores/workflowStore.episode.utils';
import { useResolvedImageUrl } from '@/modules/create/drama/workflow/hooks/useWorkflowImageResolver';
import { useWorkflowStore } from '@/modules/create/drama/workflow/stores/workflowStore';
import {
  PromptAiRewriteButton,
  buildEpisodeRewriteContext,
} from '@/modules/create/drama/workflow/components/PromptAiRewrite';

interface ImageModel {
  id: string;
  name: string;
  description?: string;
  disabled?: boolean;
}

interface EpisodeFirstLastFrameSectionProps {
  episode: Episode;
  aspectRatioClass: string;
  imageModels: ImageModel[];
  characters: Character[];
  scenes: Scene[];

  handleFrameModelChange: (modelId: string) => void;
  handleLastFrameModelChange: (modelId: string) => void;
  openFirstFrameModal: () => void;
  openLastFrameModal: () => void;
  openFirstLastFramePromptModal: () => void;
  handleGenerateFirstFrame: () => void;
  handleGenerateLastFrame: () => void;

  openImagePreview: (url: string, title: string) => void;
  handlePromptClick: (e: React.MouseEvent) => void;
  sanitizeHtml: (html: string) => string;
}

/**
 * 首尾帧 Tab 内容：首帧 + 尾帧 + 首尾帧视频提示词
 */
export const EpisodeFirstLastFrameSection: React.FC<EpisodeFirstLastFrameSectionProps> = ({
  episode,
  aspectRatioClass,
  imageModels,
  characters,
  scenes,
  handleFrameModelChange,
  handleLastFrameModelChange,
  openFirstFrameModal,
  openLastFrameModal,
  openFirstLastFramePromptModal,
  handleGenerateFirstFrame,
  handleGenerateLastFrame,
  openImagePreview,
  handlePromptClick,
  sanitizeHtml,
}) => {
  const currentEpisodeNumber = useWorkflowStore((state) => state.currentEpisodeNumber);
  const updateEpisode = useWorkflowStore((state) => state.updateEpisode);
  // 道具清单：渲染首尾帧提示词里的【道具:名】标记用（2026-11-13）
  const workflowProps = useWorkflowStore((state) => state.props);
  // 全局图片模型：首尾帧模型未单独设置时的兜底（与 store 提交路径同一口径）
  const globalImageModel = useWorkflowStore((state) => state.imageModel);
  // 下拉框显示值必须与「实际提交给后端的模型」完全一致（2026-11-20 修复）：
  // 此前显示 imageModels[0]、实际提交全局 imageModel，且尾帧显示 lastFrameModel
  // 而提交读 frameModel ⇒ 用户选了图生图模型也不生效，参考图被纯文生图工作流丢弃。
  // 候选列表同样按**图生图口径**过滤：首尾帧画面必须与视频一致（参考形象照/场景图），
  // 纯文生图模型做不到（实测：尾帧用文生图模型 → 工作流里连参考图槽位都没有，图根本没传）。
  const frameModelOptions = filterFrameImageModels(imageModels);
  const firstFrameModelId = resolveFrameImageModel(
    frameModelOptions,
    'first',
    episode,
    globalImageModel,
  );
  const lastFrameModelId = resolveFrameImageModel(
    frameModelOptions,
    'last',
    episode,
    globalImageModel,
  );
  const resolvedFirstFrameUrl = useResolvedImageUrl(
    episode.firstFrameImageAssetId,
    episode.firstFrameImageUrl,
  );
  const resolvedLastFrameUrl = useResolvedImageUrl(
    episode.lastFrameImageAssetId,
    episode.lastFrameImageUrl,
  );

  return (
    <div className="space-y-4">
      {/* 首帧区域 */}
      <div className="mb-4 bg-bg-tertiary rounded-lg p-3 p-3 border border-border/50">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-accent-primary">首帧</span>
            <span className="text-xs text-text-muted">视频开始画面</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs text-text-muted">图片模型:</span>
            <Select
              value={firstFrameModelId}
              onChange={handleFrameModelChange}
              options={frameModelOptions.map((m) => ({
                value: m.id,
                label: (
                  <Tooltip title={m.description}>
                    <span className="text-xs">{m.name}</span>
                  </Tooltip>
                ),
                disabled: m.disabled,
              }))}
              size="small"
              popupMatchSelectWidth={false}
            />
            <ModelPriceTag model={frameModelOptions.find(m => m.id === firstFrameModelId)} />
            <Button
              size="small"
              type="text"
              onClick={openFirstFrameModal}
              icon={<Edit3 size={12} />}
              className="text-text-muted hover:text-accent-primary"
            >
              编辑
            </Button>
            <PromptAiRewriteButton
              label="首帧提示词"
              kind="firstFrame"
              value={episode.firstFramePrompt || ''}
              buildContext={() => buildEpisodeRewriteContext('firstFrame', episode)}
              onApply={(next) => updateEpisode(episode.id, { firstFramePrompt: next })}
            />
          </div>
        </div>

        {/* 首帧预览和提示词 */}
        <div className="flex gap-3">
          {/* 左侧：首帧图片预览 */}
          <div
            className={`w-24 ${aspectRatioClass} rounded-lg bg-bg-secondary overflow-hidden flex-shrink-0 cursor-pointer relative group`}
            onClick={() => resolvedFirstFrameUrl && openImagePreview(resolvedFirstFrameUrl, '首帧预览')}
          >
            {episode.isGeneratingFirstFrame ? (
              <div className="w-full h-full flex items-center justify-center">
                <Spin size="small" />
              </div>
            ) : resolvedFirstFrameUrl ? (
              <>
                <img
                  src={resolvedFirstFrameUrl}
                  alt="首帧"
                  className="w-full h-full object-cover"
                />
                <div className="absolute inset-0 bg-black/30 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                  <ZoomIn size={20} className="text-white" />
                </div>
              </>
            ) : (
              <div className="w-full h-full flex items-center justify-center text-text-muted">
                <ImageIcon size={24} />
              </div>
            )}
          </div>

          {/* 右侧：首帧提示词显示 + 生成按钮 */}
          <div className="flex-1 min-w-0 flex flex-col gap-2">
            <div
              onClick={openFirstFrameModal}
              className="bg-bg-secondary rounded-lg p-2 text-sm text-text-secondary cursor-pointer hover:bg-bg-secondary/80 transition-colors flex-1 overflow-y-auto"
            >
              {episode.firstFramePrompt ? (
                <div
                  className="html-content"
                  onClick={handlePromptClick}
                  dangerouslySetInnerHTML={{
                    __html: sanitizeHtml(renderVisualPrompt(episode.firstFramePrompt, characters, scenes, currentEpisodeNumber, workflowProps))
                  }}
                />
              ) : (
                <span className="text-text-muted">点击设置首帧提示词...</span>
              )}
            </div>
            <Button
              size="small"
              type="primary"
              onClick={handleGenerateFirstFrame}
              loading={episode.isGeneratingFirstFrame}
              icon={<ImageIcon size={12} />}
              disabled={!episode.firstFramePrompt?.trim()}
              className="bg-accent-primary border-0 w-full"
            >
              {resolvedFirstFrameUrl ? '重新生成' : '生成图片'}
            </Button>
          </div>
        </div>
      </div>

      {/* 尾帧区域 */}
      <div className="mb-4 bg-bg-tertiary rounded-lg p-3 p-3 border border-border/50">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-accent-secondary">尾帧</span>
            <span className="text-xs text-text-muted">视频结束画面</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs text-text-muted">图片模型:</span>
            <Select
              value={lastFrameModelId}
              onChange={handleLastFrameModelChange}
              options={frameModelOptions.map((m) => ({
                value: m.id,
                label: (
                  <Tooltip title={m.description}>
                    <span className="text-xs">{m.name}</span>
                  </Tooltip>
                ),
                disabled: m.disabled,
              }))}
              size="small"
              popupMatchSelectWidth={false}
            />
            <ModelPriceTag model={frameModelOptions.find(m => m.id === lastFrameModelId)} />
            <Button
              size="small"
              type="text"
              onClick={openLastFrameModal}
              icon={<Edit3 size={12} />}
              className="text-text-muted hover:text-accent-primary"
            >
              编辑
            </Button>
            <PromptAiRewriteButton
              label="尾帧提示词"
              kind="lastFrame"
              value={episode.lastFramePrompt || ''}
              buildContext={() => buildEpisodeRewriteContext('lastFrame', episode)}
              onApply={(next) => updateEpisode(episode.id, { lastFramePrompt: next })}
            />
          </div>
        </div>

        {/* 尾帧预览和提示词 */}
        <div className="flex gap-3">
          {/* 左侧：尾帧图片预览 */}
          <div
            className={`w-24 ${aspectRatioClass} rounded-lg bg-bg-secondary overflow-hidden flex-shrink-0 cursor-pointer relative group`}
            onClick={() => resolvedLastFrameUrl && openImagePreview(resolvedLastFrameUrl, '尾帧预览')}
          >
            {episode.isGeneratingLastFrame ? (
              <div className="w-full h-full flex items-center justify-center">
                <Spin size="small" />
              </div>
            ) : resolvedLastFrameUrl ? (
              <>
                <img
                  src={resolvedLastFrameUrl}
                  alt="尾帧"
                  className="w-full h-full object-cover"
                />
                <div className="absolute inset-0 bg-black/30 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                  <ZoomIn size={20} className="text-white" />
                </div>
              </>
            ) : (
              <div className="w-full h-full flex items-center justify-center text-text-muted">
                <ImageIcon size={24} />
              </div>
            )}
          </div>

          {/* 右侧：尾帧提示词显示 + 生成按钮 */}
          <div className="flex-1 min-w-0 flex flex-col gap-2">
            <div
              onClick={openLastFrameModal}
              className="bg-bg-secondary rounded-lg p-2 text-sm text-text-secondary cursor-pointer hover:bg-bg-secondary/80 transition-colors flex-1 overflow-y-auto"
            >
              {episode.lastFramePrompt ? (
                <div
                  className="html-content"
                  onClick={handlePromptClick}
                  dangerouslySetInnerHTML={{
                    __html: sanitizeHtml(renderVisualPrompt(episode.lastFramePrompt, characters, scenes, currentEpisodeNumber, workflowProps))
                  }}
                />
              ) : (
                <span className="text-text-muted">点击设置尾帧提示词...</span>
              )}
            </div>
            <Button
              size="small"
              type="primary"
              onClick={handleGenerateLastFrame}
              loading={episode.isGeneratingLastFrame}
              icon={<ImageIcon size={12} />}
              disabled={!episode.lastFramePrompt?.trim()}
              className="bg-accent-secondary border-0 w-full"
            >
              {resolvedLastFrameUrl ? '重新生成' : '生成图片'}
            </Button>
          </div>
        </div>
      </div>

      {/* 首尾帧视频提示词区域 */}
      <div className="mb-4 bg-bg-tertiary rounded-lg p-3 p-3 border border-border/50">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-accent-primary">首尾帧视频提示词</span>
            <span className="text-xs text-text-muted">用于首尾帧视频生成</span>
          </div>
          <Button
            size="small"
            type="text"
            onClick={openFirstLastFramePromptModal}
            icon={<Edit3 size={12} />}
            className="text-text-muted hover:text-accent-primary"
          >
            编辑
          </Button>
          <PromptAiRewriteButton
            label="首尾帧视频提示词"
            kind="firstLastFrameVideo"
            value={stripPromptToText(episode.firstLastFrameVideoPrompt || '')}
            buildContext={() => buildEpisodeRewriteContext('firstLastFrameVideo', episode)}
            onApply={(next) => updateEpisode(episode.id, { firstLastFrameVideoPrompt: next })}
          />
        </div>
        <div
          onClick={openFirstLastFramePromptModal}
          className="bg-bg-secondary rounded-lg p-2 text-sm text-text-secondary cursor-pointer hover:bg-bg-secondary/80 transition-colors min-h-[60px] max-h-32 overflow-y-auto"
        >
          {episode.firstLastFrameVideoPrompt ? (
            <div
              className="html-content"
              onClick={handlePromptClick}
              dangerouslySetInnerHTML={{
                __html: sanitizeHtml(renderVisualPrompt(stripPromptToText(episode.firstLastFrameVideoPrompt || ''), characters, scenes, currentEpisodeNumber, workflowProps))
              }}
            />
          ) : (
            <span className="text-text-muted">点击设置首尾帧视频提示词...</span>
          )}
        </div>
      </div>
    </div>
  );
};
