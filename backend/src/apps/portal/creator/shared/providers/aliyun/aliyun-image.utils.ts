/**
 * 阿里云图片适配器相关纯工具函数：尺寸解析、URL 抽取、变体回退
 */
import {
  DEFAULT_IMAGE_LONG_SIDE,
  deriveImageDimensions,
  imageResolutionLongSide,
  normalizeImageResolutionTier,
  parseMaxResolution,
  resolveImageLongSide,
} from '@/shared/processing/image/image-resolution';

export const QWEN_FIXED_SIZES: Array<{ size: string; ratio: number }> = [
  { size: '1664*928', ratio: 1664 / 928 },
  { size: '1472*1140', ratio: 1472 / 1140 },
  { size: '1328*1328', ratio: 1 },
  { size: '1140*1472', ratio: 1140 / 1472 },
  { size: '928*1664', ratio: 928 / 1664 },
];

/**
 * 从阿里云图片接口返回的 output 结构中抽取图片 URL 列表，兼容多种历史/新格式
 */
export function extractImageUrls(output: any): string[] {
  if (!output || typeof output !== 'object') return [];
  const urls: string[] = [];

  // 标准结构：output.choices[].message.content[].image
  if (Array.isArray(output.choices)) {
    for (const choice of output.choices) {
      const contents = choice?.message?.content || [];
      if (Array.isArray(contents)) {
        for (const item of contents) {
          if (item?.image && typeof item.image === 'string')
            urls.push(item.image);
          else if (item?.url && typeof item.url === 'string')
            urls.push(item.url);
        }
      }
    }
  }

  // 兼容老接口：output.results[].url
  if (Array.isArray(output.results)) {
    for (const r of output.results) {
      if (typeof r?.url === 'string') urls.push(r.url);
    }
  }

  // 兼容 output.image_url / output.url
  if (typeof output.image_url === 'string') urls.push(output.image_url);
  if (typeof output.url === 'string') urls.push(output.url);

  return [...new Set(urls)].filter((u) => u && u.length > 0);
}

/**
 * 解析尺寸：根据模型类型选择固定预设、缩写、或自定义 WxH
 *
 * 分辨率封顶口径（2026-11-23）：长边上限一律取厂商能力声明
 * supports.max_resolution（未声明时兜底 2048）。业务层即使下发 4K 档的像素，
 * 声明只支持 2K 的模型也只出 2K（降级在厂商层完成，公共层不感知厂商差异）。
 *
 * 4K 档（声明到 4K 的 size_preset 变体）走**比例派生的 WxH**（长边 4096 + 短边上限保护），
 * 不用厂商缩写（缩写丢比例 ⇒ 3:4 可能出成 1:1，见下方分支注释）。
 */
export function resolveSize(
  params: Record<string, any>,
  supports: Record<string, any>,
): string | undefined {
  // 优先使用显式 size 字符串
  if (typeof params.size === 'string' && params.size.length > 0) {
    return normalizeSize(params.size);
  }

  // 两个长边上限，语义不同，不能混用（2026-11-23 复审修复）：
  //   ① 派生上限 deriveLongSide：**没给 width/height 时**用 aspectRatio 推尺寸用的天花板
  //      = 请求档位 ∩ 厂商声明；未传档位时取 min(声明, 2048) ⇒ 与历史逐字节一致
  //   ② 显式封顶 explicitLongSide：**调用方直接给了像素**时封顶用的天花板
  //      = 请求档位 ∩ 厂商声明；**未传档位时取厂商声明的长边**（= declaredLongSide）
  //      —— 即「未传档位 + 显式像素」仍会按厂商声明封顶（声明 2K 的变体显式 4096×2304
  //      会被降到 2048×1152）；早前误用 ①（min(声明, 2048)）当封顶，会把声明 4K 的变体
  //      的显式 4096×2304 降到 2048×1152，那才是真回归。
  const maxDims = parseMaxResolution(supports.max_resolution);
  const deriveLongSide = resolveImageLongSide(params.resolution, maxDims);
  const declaredLongSide = maxDims
    ? Math.max(maxDims.width, maxDims.height)
    : DEFAULT_IMAGE_LONG_SIDE;
  const tierLongSide = imageResolutionLongSide(params.resolution);
  const explicitLongSide = tierLongSide
    ? Math.min(declaredLongSide, tierLongSide)
    : declaredLongSide;

  let width = Number(params.width);
  let height = Number(params.height);

  // 4K 档 + 支持 size_preset 的模型（如 wan2.7-image 系列）→ 按比例派生 WxH
  //
  // ⚠️ 不能用厂商缩写 "4K"（2026-11-23 复审修复）：
  //   缩写里既没有比例也没有像素 ⇒ 3:4 的形象照可能被厂商出成 1:1，
  //   且与其余档位（WxH 精确比例）口径不一致；
  //   仓内《万相-图像生成与编辑 2.7 API 参考》对 size 只记载「格式为宽*高」，
  //   没有任何 1K/2K/4K 缩写的记载 ⇒ 缩写在仓内无依据。
  //   （声明的上限不到 4K 时不走这里，落到下面的封顶分支降级）
  if (
    normalizeImageResolutionTier(params.resolution) === '4k' &&
    supports.size_preset &&
    declaredLongSide >= 4096
  ) {
    const fourKLongSide = imageResolutionLongSide('4k') ?? 4096;
    let dims: { width: number; height: number };
    if (width && height) {
      // 调用方直接给了像素 → 先按档位长边封顶
      dims = clampToMaxSide(width, height, fourKLongSide);
    } else if (typeof params.aspectRatio === 'string') {
      dims = deriveImageDimensions(params.aspectRatio, fourKLongSide);
    } else {
      // 比例与像素都没有 → 按图片链路默认画幅 16:9 派生
      dims = deriveImageDimensions('16:9', fourKLongSide);
    }
    const capped = capShortSide(dims, fourKLongSide);
    return `${capped.width}*${capped.height}`;
  }

  // aspectRatio 模式：按比例 + 派生上限算 width/height（像素是厂商知识）
  if ((!width || !height) && typeof params.aspectRatio === 'string') {
    const dims = aspectRatioToDimensions(params.aspectRatio, deriveLongSide);
    width = dims.width;
    height = dims.height;
  }

  // 千问 Max/Plus 固定预设
  if (supports.size_fixed_only) {
    return snapToQwenFixedSize(width || 1664, height || 928);
  }

  // 支持 size_preset 的模型（如 wan2.7-image 系列）推荐 2K 缩写
  if (supports.size_preset && !width && !height) {
    return '2K';
  }

  // 默认 WxH（显式像素按显式封顶天花板收口：档位 ∩ 厂商声明）
  if (width && height) {
    const clamped = clampToMaxSide(width, height, explicitLongSide);
    return `${clamped.width}*${clamped.height}`;
  }

  // 兜底默认值：优先使用 variant supports 中配置的 defaultSize
  if (supports.defaultSize) return supports.defaultSize;
  return '2048*2048';
}

/**
 * 按长边上限封顶（等比缩放，短边同步缩放并至少 1px）
 */
function clampToMaxSide(
  width: number,
  height: number,
  maxLongSide: number,
): { width: number; height: number } {
  const long = Math.max(width, height);
  if (!Number.isFinite(long) || long <= 0) {
    return { width, height };
  }
  if (long <= maxLongSide) return { width, height };
  const scale = maxLongSide / long;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * 4K 档的**像素量上限保护**（短边封顶）
 *
 * 4K 档长边 4096 时，1:1 方图 = 4096×4096 = 16.8MP，远超厂商 4K 档的常规画布
 * （16:9 = 4096×2304 = 9.4MP）⇒ 显存/耗时暴涨且无收益。
 * 保护口径：**短边 ≤ 长边×3/4**（= 4:3 画幅的短边）
 *   - 1:1 → 3072×3072（9.4MP，与 16:9 档同像素量）
 *   - 3:4 → 3072×4096（短边 3072，不触发保护）
 *   - 16:9 → 4096×2304（不触发保护）
 *
 * 只作用于 4K 档：2K 档的 1:1 = 2048×2048 正是厂商声明的上限（2048x2048），
 * 不能被这个保护砍到 1536×1536（那是真降级，不是保护）。
 */
function capShortSide(
  dims: { width: number; height: number },
  longSide: number,
): { width: number; height: number } {
  const maxShortSide = Math.floor((longSide * 3) / 4);
  const short = Math.min(dims.width, dims.height);
  if (!Number.isFinite(short) || short <= maxShortSide || short <= 0) {
    return dims;
  }
  const scale = maxShortSide / short;
  return {
    width: Math.max(1, Math.round(dims.width * scale)),
    height: Math.max(1, Math.round(dims.height * scale)),
  };
}

/**
 * 比例 → 像素（长边 = 厂商声明的长边上限）。像素是厂商知识，前端只传 aspectRatio。
 */
function aspectRatioToDimensions(
  aspectRatio: string,
  longSide: number,
): {
  width: number;
  height: number;
} {
  const parts = aspectRatio.split(':').map(Number);
  const aw = parts[0] > 0 ? parts[0] : 16;
  const ah = parts[1] > 0 ? parts[1] : 9;
  if (aw >= ah) {
    return { width: longSide, height: Math.round((longSide * ah) / aw) };
  }
  return { width: Math.round((longSide * aw) / ah), height: longSide };
}

/**
 * 千问 Max/Plus 固定尺寸适配：根据宽高比挑选最接近的预设
 */
export function snapToQwenFixedSize(width: number, height: number): string {
  if (!width || !height) return QWEN_FIXED_SIZES[0].size;
  const target = width / height;
  let best = QWEN_FIXED_SIZES[0];
  let minDiff = Math.abs(target - best.ratio);
  for (const s of QWEN_FIXED_SIZES.slice(1)) {
    const diff = Math.abs(target - s.ratio);
    if (diff < minDiff) {
      minDiff = diff;
      best = s;
    }
  }
  return best.size;
}

/**
 * 规范化用户传入的 size 字符串
 * 允许 "1024x1024" / "1024*1024" / "1K" / "2K" / "4K"
 */
export function normalizeSize(size: string): string {
  const upper = size.trim().toUpperCase();
  if (['1K', '2K', '4K'].includes(upper)) return upper;
  return size.replace(/x/i, '*');
}

/**
 * 兼容前端传入聚合 modelId（aliyun-image），自动取首个 image 变体
 */
export function resolveActualModelId(
  modelId: string,
  variants: Array<{ id: string }> | undefined,
): string {
  if (!modelId || modelId === 'aliyun-image') {
    return variants?.[0]?.id || 'wan2.7-image-pro';
  }
  return modelId;
}
