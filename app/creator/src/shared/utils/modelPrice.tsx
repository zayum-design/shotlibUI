/**
 * 模型积分价格显示工具
 */
import React from 'react';
import { Coins } from 'lucide-react';

const PRICE_TYPE_LABEL: Record<string, string> = {
  per_1k_tokens: '/百万tokens',
  per_image: '/张',
  per_second: '/秒',
  per_track: '/首',
};

interface ModelPriceTagProps {
  model?: Record<string, any> | null;
  duration?: number;
  className?: string;
  resolution?: string;
}

/**
 * 模型积分价格标签组件
 * 显示在 Select 后面：积分图标 + 数量 + 单位
 * 视频模型如 duration > 0 则额外显示 = 总积分
 */
export const ModelPriceTag: React.FC<ModelPriceTagProps> = ({
  model,
  duration,
  className = '',
  resolution,
}) => {
  if (!model || model.creditPrice == null || model.priceType == null) {
    return null;
  }

  const unit = PRICE_TYPE_LABEL[model.priceType] || '';
  // 分辨率定价优先级：resolutionPrices[resolution]（480p/720p/1080p/4k 分档）
  // > creditPrice1080p（旧字段兼容）> creditPrice 默认价
  const resolutionEntry = resolution
    ? model.resolutionPrices?.[resolution]
    : undefined;
  const effectivePrice =
    resolutionEntry?.credit_price ??
    (resolution === '1080p' && model.creditPrice1080p != null
      ? model.creditPrice1080p
      : model.creditPrice);

  if (model.priceType === 'per_second' && duration != null && duration > 0) {
    const total = effectivePrice * duration;
    return (
      <span className={`inline-flex items-center gap-1 text-xs text-text-muted ${className}`}>
        <Coins size={12} />
        {total}
      </span>
    );
  }

  return (
    <span className={`inline-flex items-center gap-1 text-xs text-text-muted ${className}`}>
      <Coins size={12} />
      {effectivePrice}{unit}
    </span>
  );
};
