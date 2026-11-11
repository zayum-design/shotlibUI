/**
 * H3C 尺寸映射:业务参数(ratio + resolution)→ h3.c 像素尺寸(--width/--height)
 *
 * ⚠️ 与 ComfyUI H3 链路(comfyui-shared.ts)口径**不同**,不能复用其阶梯:
 *   - ComfyUI 走 PyTorch flash attention,可出 1920×1088;
 *   - h3.c 走 Apple Metal MPSGraph SDPA,是 768p 模型,硬约束:
 *     ① 宽高必须 32 的倍数,乘积 ≤ 768×1344 = 1032192(1920×1088 会直接超限非法);
 *     ② MPS attention 中间矩阵有单内核尺寸上限,大分辨率只能出极短时长
 *        (864×480 仅 2~3 秒、4 秒即崩;长时长必须降分辨率 + --token-reduction)。
 *   依据:h3.c 上游 README_CN.md「分辨率、帧数与时长限制」章节实测结论。
 * 故此处只提供 h3.c 已验证的两档画布:短边 480(标准)与短边 768(原生上限)。
 */

/** 短边 480 标准档(与 h3.c 默认 864×480 同源,32 对齐,乘积 ≤ 1MP) */
const STANDARD_ASPECT: Record<string, { width: number; height: number }> = {
  '16:9': { width: 864, height: 480 },
  '9:16': { width: 480, height: 864 },
  '1:1': { width: 512, height: 512 },
  '4:3': { width: 640, height: 480 },
  '3:4': { width: 480, height: 640 },
  '21:9': { width: 1024, height: 448 },
};

/** 短边 768 原生档(H3 训练分辨率,长边钳 1344 为乘积上限) */
const HD_ASPECT: Record<string, { width: number; height: number }> = {
  '16:9': { width: 1344, height: 768 },
  '9:16': { width: 768, height: 1344 },
  '1:1': { width: 768, height: 768 },
  '4:3': { width: 1024, height: 768 },
  '3:4': { width: 768, height: 1024 },
  '21:9': { width: 1344, height: 576 },
};

/** 归一化画幅字符串,非法/缺省回退 16:9 */
function normalizeRatio(ratio: string | undefined): string {
  const r = (ratio || '').trim();
  return STANDARD_ASPECT[r] ? r : '16:9';
}

/**
 * 解析标清度档位(前端传 "480p"/"768p")。
 * 仅 768p 落到原生画布;其余(含 720p/1080p 等 h3.c 不支持的档位)一律回退短边 480,
 * 保证任何输入都不会超过 768×1344 乘积上限(超限 h3.c 会直接报错/崩溃)。
 */
function isHdResolution(resolution: string | undefined): boolean {
  const r = (resolution || '').trim().toLowerCase();
  return r === '768p' || r === '768';
}

/**
 * 画幅 + 标清度 → h3.c 像素尺寸。
 * @param resolution 前端档位字符串("480p"/"768p"),非 768p 一律按 480p 处理
 */
export function resolveH3CSize(
  ratio: string | undefined,
  resolution: string | undefined,
): { width: number; height: number } {
  const r = normalizeRatio(ratio);
  const table = isHdResolution(resolution) ? HD_ASPECT : STANDARD_ASPECT;
  return { ...table[r] };
}

/** h3.c 输出宽高都必须满足的 32 对齐下限(供上层校验/日志参考) */
export const H3C_MIN_SIDE = 32;
