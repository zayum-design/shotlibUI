/**
 * 图片分辨率档位（业务语义）——2026-11-23
 *
 * 为什么单独有一层「档位」：
 *   业务层（头像 / 形象照 / 场景图）只需要表达「我要 4K」；
 *   每个厂商最终能出多少像素是**厂商知识**，由厂商 model.json 的能力声明决定：
 *     - supports.max_resolution：厂商可交付的最大画布 "WxH"
 *     - supports.resolutions：该厂商支持的档位列表
 *   声明不支持 4K 的厂商**各自在自己的适配器里降级**到自身最高档
 *   （降级逻辑属厂商层，公共层不硬编码任何厂商差异）。
 *
 * 档位 = **最终交付分辨率**，不是生成画布分辨率
 *   （与视频侧 4K 档同语义：ComfyUI 的 4K 走「低清生成 + 超分」，
 *     生成画布仍是低清，最终交付才是 4K）。
 */

/** 支持的图片分辨率档位 */
export const IMAGE_RESOLUTION_TIERS = ['1k', '2k', '4k'] as const;
export type ImageResolutionTier = (typeof IMAGE_RESOLUTION_TIERS)[number];

/** 各档位的长边像素（4K = 长边 4096） */
export const IMAGE_RESOLUTION_LONG_SIDE: Record<ImageResolutionTier, number> = {
  '1k': 1024,
  '2k': 2048,
  '4k': 4096,
};

/**
 * 归一化档位名（大小写不敏感，兼容 "4K" / "2160p" / "4k" 等写法）
 * 非法值返回 undefined —— 调用方按「未指定档位」处理（走厂商默认）
 */
export function normalizeImageResolutionTier(
  value: unknown,
): ImageResolutionTier | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim().toLowerCase();
  if (!v) return undefined;
  if (v === '4k' || v === '2160p' || v === '3840p') return '4k';
  if (v === '2k' || v === '1440p' || v === '2048p') return '2k';
  if (v === '1k' || v === '720p' || v === '1024p') return '1k';
  return undefined;
}

/** 档位 → 长边像素；未指定/非法档位返回 undefined */
export function imageResolutionLongSide(value: unknown): number | undefined {
  const tier = normalizeImageResolutionTier(value);
  return tier ? IMAGE_RESOLUTION_LONG_SIDE[tier] : undefined;
}

/**
 * 业务语义比例 + 长边 → 像素尺寸
 * 比例非法时按正方形兜底（与历史 MAX_SIDE 派生口径一致）
 */
export function deriveImageDimensions(
  aspectRatio: string | undefined,
  longSide: number,
): { width: number; height: number } {
  const parts = (aspectRatio || '').split(':').map(Number);
  if (
    parts.length !== 2 ||
    parts.some((v) => Number.isNaN(v)) ||
    parts.some((v) => v <= 0)
  ) {
    return { width: longSide, height: longSide };
  }
  const [w, h] = parts;
  if (w >= h) {
    return { width: longSide, height: Math.round((longSide * h) / w) };
  }
  return { width: Math.round((longSide * w) / h), height: longSide };
}

/**
 * 解析厂商能力声明里的最大画布 "WxH"（也兼容 "W*H" / "W×H"）
 * 解析失败返回 undefined（调用方按「未声明上限」处理）
 */
export function parseMaxResolution(spec: unknown):
  | { width: number; height: number }
  | undefined {
  if (typeof spec !== 'string') return undefined;
  const m = spec.trim().match(/^(\d+)\s*[x×*]\s*(\d+)$/i);
  if (!m) return undefined;
  const width = Number(m[1]);
  const height = Number(m[2]);
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return undefined;
  }
  return { width, height };
}

/**
 * 未指定档位时的默认长边（历史口径：图片链路一直是 2048）
 *
 * 之所以要钉死这个默认值：档位机制是**新增**能力，
 * 未传档位的调用方必须逐字节保持旧行为——
 * 不能因为厂商声明了 max_resolution=4096 就把它顺手放大。
 */
export const DEFAULT_IMAGE_LONG_SIDE = 2048;

/**
 * 实际出图长边 = **请求档位 ∩ 厂商声明上限**
 *
 * @param resolution 请求档位（业务语义 1k/2k/4k；未传/非法 → 走默认档）
 * @param declaredMax 厂商声明的最大画布（supports.max_resolution）
 *
 * - 传 4k 且厂商声明 4K ⇒ 4096（出 4K）
 * - 传 4k 但厂商只声明 2K ⇒ 2048（降级，厂商层自己降）
 * - 未传档位 ⇒ min(声明, 2048) ⇒ 与历史行为逐字节一致
 */
export function resolveImageLongSide(
  resolution: unknown,
  declaredMax?: { width: number; height: number } | undefined,
): number {
  const declared = declaredMax
    ? Math.max(declaredMax.width, declaredMax.height)
    : DEFAULT_IMAGE_LONG_SIDE;
  const tierSide = imageResolutionLongSide(resolution);
  if (!tierSide) return Math.min(declared, DEFAULT_IMAGE_LONG_SIDE);
  return Math.min(declared, tierSide);
}
