import { Modal, Empty, Tooltip } from 'antd';
import { History, Check } from 'lucide-react';
import type { CharacterImage } from '@/shared/types';
import { useResolvedImageUrls } from '@/modules/create/drama/workflow/hooks/useWorkflowImageResolver';

interface CharacterImageHistoryDialogProps {
  open: boolean;
  title: string;
  /** 生成历史（新的在前） */
  history: CharacterImage[];
  /** 当前使用中的 assetId 集合（命中的条目显示「当前使用」角标） */
  currentAssetIds?: string[];
  /**
   * 缩略图排版：
   * - 'flow'（头像）：高度固定、宽度按原图比例自适应，横向流式排列；
   * - 'grid'（多视图/形象照）：固定 16:9 网格裁切。
   */
  variant?: 'flow' | 'grid';
  onClose: () => void;
  /** 点选一条历史 → 设为当前使用 */
  onSelect: (img: CharacterImage) => void;
}

/** 快照时间展示：MM-DD HH:mm */
const formatSnapshotTime = (iso?: string) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/**
 * 角色图片生成历史弹窗（头像/多视图/形象照共用）：
 * 罗列全部生成历史，点选一条即设为当前使用；当前使用中的条目带角标。
 */
export const CharacterImageHistoryDialog: React.FC<CharacterImageHistoryDialogProps> = ({
  open,
  title,
  history,
  currentAssetIds,
  variant = 'grid',
  onClose,
  onSelect,
}) => {
  const { getUrl } = useResolvedImageUrls(
    // 弹窗打开期间按需解析历史条目缩略图
    open ? history.map((img) => img.assetId).filter(Boolean) as string[] : [],
  );
  const currentSet = new Set(currentAssetIds || []);
  const isFlow = variant === 'flow';

  return (
    <Modal
      title={
        <div className="flex items-center gap-2">
          <History size={18} className="text-accent-primary" />
          <span>{title}</span>
          <span className="text-xs text-text-muted font-normal">共 {history.length} 条</span>
        </div>
      }
      open={open}
      onCancel={onClose}
      footer={null}
      width={760}
      styles={{ body: { maxHeight: '60vh', overflow: 'auto' } }}
    >
      {history.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="暂无生成历史（重新生成/替换图片后会自动保留旧图）"
          className="text-text-muted py-8"
        />
      ) : (
        <div
          className={
            isFlow
              ? 'flex flex-wrap gap-4 py-2' // 头像：高度固定、宽度自由
              : 'grid gap-3 py-2'           // 多视图/形象照：16:9 网格
          }
          style={isFlow ? undefined : { gridTemplateColumns: 'repeat(4, minmax(0, 1fr))' }}
        >
          {history.map((img, index) => {
            const resolvedUrl = getUrl(img.assetId) || img.imageUrl || '';
            const isCurrent = !!(img.assetId && currentSet.has(img.assetId));
            const timeText = formatSnapshotTime(img.snapshotAt);
            const clickable = !isCurrent && !!resolvedUrl;
            return (
              <div
                key={`${img.assetId || 'unknown'}-${index}`}
                className={`flex flex-col items-center gap-1 min-w-0 ${isFlow ? '' : ''}`}
                style={isFlow ? { maxWidth: '46%' } : undefined}
              >
                <Tooltip title={isCurrent ? '当前使用中' : clickable ? '点击设为当前使用' : ''}>
                  <div
                    className={`relative rounded-lg overflow-hidden bg-bg-tertiary group cursor-pointer transition-all ${
                      isCurrent
                        ? 'ring-2 ring-accent-primary border-0'
                        : 'border border-border hover:border-accent-primary/60'
                    } ${isFlow ? 'h-28 flex items-center justify-center' : 'w-full'}`}
                    style={isFlow ? undefined : { aspectRatio: '16/9' }}
                    onClick={() => {
                      if (!clickable) return;
                      onSelect(img);
                      onClose();
                    }}
                  >
                    {resolvedUrl ? (
                      <img
                        src={resolvedUrl}
                        alt={img.name || '历史图片'}
                        // 头像（flow）：高度固定 h-full、宽度按原图比例自适应；
                        // 网格（grid）：铺满裁切
                        className={isFlow ? 'h-full w-auto max-w-full object-contain' : 'w-full h-full object-cover'}
                      />
                    ) : (
                      <div className={isFlow ? 'h-28 px-3 flex items-center justify-center text-xs text-text-muted' : 'w-full h-full flex items-center justify-center text-xs text-text-muted'}>
                        图片不可用
                      </div>
                    )}
                    {isCurrent && (
                      <div className="absolute top-1 right-1 z-20 px-1.5 py-0.5 bg-accent-primary text-white text-[10px] font-bold rounded shadow-sm flex items-center gap-0.5">
                        <Check size={9} strokeWidth={3} />
                        当前使用
                      </div>
                    )}
                    {/* hover 遮罩：设为当前使用 */}
                    {clickable && (
                      <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                        <span className="px-2 h-6 rounded-full bg-accent-primary text-white text-[10px] font-medium flex items-center">
                          设为当前使用
                        </span>
                      </div>
                    )}
                  </div>
                </Tooltip>
                <span className="text-xs text-text-secondary text-center truncate w-full">
                  {img.name || '未命名'}
                </span>
                {timeText && (
                  <span className="text-[10px] text-text-muted -mt-0.5">{timeText}</span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Modal>
  );
};
