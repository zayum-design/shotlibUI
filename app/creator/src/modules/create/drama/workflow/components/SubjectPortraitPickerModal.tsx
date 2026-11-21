import React, { useMemo } from 'react';
import { Modal, Empty, Tooltip } from 'antd';
import { Check, Image as ImageIcon, RotateCcw } from 'lucide-react';
import type { PortraitOverrideSpec } from '@/shared/types/index';
import { useResolvedImageUrls } from '../hooks/useWorkflowImageResolver';

/** 候选项：某角色的一张形象照 */
export interface SubjectPortraitItem {
  /** 稳定 key（角色 id + 原始下标） */
  key: string;
  /** 形象照名 —— 提交侧的身份标识（覆盖存名字，见 Episode.portraitOverrides） */
  name: string;
  /** 持久化的图片 URL（assetId 解析失败时回退用它） */
  imageUrl: string;
  /** 资产 id（用于解析可访问 URL） */
  assetId?: string;
  /** 所属分集；undefined = 未标记（旧数据，按当前集处理） */
  episodeNumber?: number;
}

interface SubjectPortraitPickerModalProps {
  open: boolean;
  /** 角色名（弹窗标题） */
  characterName: string;
  /** 候选项（调用方算好：过滤未来分集 / 非形象照条目 / 无可用图的槽位） */
  items: SubjectPortraitItem[];
  /** 当前生效的形象照（名字 + 所属分集）——「名字 + 分集」才是完整身份（同名多槽时会撞） */
  current?: PortraitOverrideSpec;
  /** 是否处于「用户手动指定」状态（决定是否显示「恢复自动选择」） */
  hasOverride: boolean;
  onCancel: () => void;
  /** 选中一张（点选即生效，调用方负责落库并关闭弹窗） */
  onSelect: (spec: PortraitOverrideSpec) => void;
  /** 恢复为系统自动选择（清除覆盖） */
  onReset: () => void;
}

/**
 * 形象照选择弹窗（主体清单 → 角色 → 形象照 → 修改）
 *
 * 列出该角色**所有可用的形象照**（本集 + 历史分集），点选一张即把它设为本片段的形象照。
 *
 * 关键约束：
 * - 身份用「名字」而不是 URL/下标 —— 名字是提交侧（`@<portrait>` / IR 清单 portraitName）
 *   唯一的身份标识，下标会随增删形象照漂移；
 * - 选中的结果写进 `episode.portraitOverrides`（角色 id → { name, episodeNumber }），
 *   由 buildUniversalReferenceRequest 在提交时解析成真正的参考图。
 */
export const SubjectPortraitPickerModal: React.FC<SubjectPortraitPickerModalProps> = ({
  open,
  characterName,
  items,
  current,
  hasOverride,
  onCancel,
  onSelect,
  onReset,
}) => {
  const { getUrl } = useResolvedImageUrls(items.map((i) => i.assetId));

  // 按「本集 → 历史分集」排序：同一角色的常用照在本集，历史照排后面
  const sortedItems = useMemo(() => {
    return [...items].sort((a, b) => {
      const aCur = a.episodeNumber === undefined ? 0 : 1;
      const bCur = b.episodeNumber === undefined ? 0 : 1;
      if (aCur !== bCur) return bCur - aCur;
      return (b.episodeNumber || 0) - (a.episodeNumber || 0);
    });
  }, [items]);

  return (
    <Modal
      open={open}
      title={`修改「${characterName}」的形象照`}
      onCancel={onCancel}
      width={720}
      destroyOnHidden
      footer={
        <div className="flex items-center justify-between">
          <Tooltip title="清除手动指定，恢复为系统自动选择的形象照">
            <button
              type="button"
              onClick={onReset}
              disabled={!hasOverride}
              className={`text-xs flex items-center gap-1 ${
                hasOverride ? 'text-accent-primary hover:opacity-80' : 'text-text-muted opacity-50 cursor-not-allowed'
              }`}
            >
              <RotateCcw size={12} />
              恢复自动选择
            </button>
          </Tooltip>
          <button
            type="button"
            onClick={onCancel}
            className="text-xs px-3 py-1 rounded border border-border text-text-secondary hover:border-accent-primary/60"
          >
            取消
          </button>
        </div>
      }
    >
      <div className="text-[11px] text-text-muted mb-2">
        点选一张形象照，即可把它设为<b className="text-text-secondary">本片段</b>该角色使用的形象照（只影响本片段，不改角色本身）。
      </div>
      {sortedItems.length === 0 ? (
        <Empty
          image={<ImageIcon size={28} className="text-text-muted" />}
          description={
            <span className="text-xs text-text-muted">
              该角色没有可用形象照 —— 请先到「剧本分解 → 角色」里生成或上传形象照。
            </span>
          }
        />
      ) : (
        <div className="grid gap-2 max-h-[52vh] overflow-y-auto fixed-scrollbar" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
          {sortedItems.map((item) => {
            const resolvedUrl = getUrl(item.assetId) || item.imageUrl;
            // 「名字 + 所属分集」才是完整身份：同名多槽(复用历史形象照会复制同名条目)时
            // 只按名字比会同时标两个「当前使用」。
            const isCurrent =
              !!current &&
              current.name === item.name &&
              current.episodeNumber === item.episodeNumber;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() =>
                  onSelect({ name: item.name, episodeNumber: item.episodeNumber })
                }
                className={`relative rounded-lg overflow-hidden border text-left transition-colors ${
                  isCurrent
                    ? 'border-accent-primary ring-1 ring-accent-primary/60'
                    : 'border-border hover:border-accent-primary/60'
                }`}
              >
                <div className="w-full bg-bg-tertiary" style={{ aspectRatio: '16/9' }}>
                  {resolvedUrl ? (
                    <img src={resolvedUrl} alt={item.name} className="w-full h-full object-cover" />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center">
                      <ImageIcon size={22} className="text-text-muted" />
                    </div>
                  )}
                </div>
                {/* 当前使用标记 */}
                {isCurrent && (
                  <div className="absolute top-1 right-1 w-4 h-4 rounded-full bg-accent-primary text-white flex items-center justify-center">
                    <Check size={10} strokeWidth={3} />
                  </div>
                )}
                {/* 所属分集角标 */}
                {item.episodeNumber !== undefined && (
                  <span className="absolute top-1 left-1 text-[9px] leading-none px-1 py-0.5 rounded bg-black/60 text-white">
                    第{item.episodeNumber}集
                  </span>
                )}
                <div className="px-1.5 py-1 text-[11px] text-text-secondary truncate">
                  {item.name}
                  {isCurrent && <span className="ml-1 text-accent-primary">（当前使用）</span>}
                </div>
              </button>
            );
          })}
        </div>
      )}
    </Modal>
  );
};

export default SubjectPortraitPickerModal;
