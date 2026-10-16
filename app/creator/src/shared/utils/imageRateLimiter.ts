/**
 * 图片 IPM 令牌桶工具模块
 * 基于 sliding window 实现每分钟图片数限流
 * 独立于 Zustand store，纯计算逻辑
 */

/** variantId -> 最近60秒的提交时间戳列表 */
const windows = new Map<string, number[]>();

const WINDOW_MS = 60000; // 1 分钟窗口

/**
 * 检查是否还能提交图片生成请求
 * @param variantId 模型变体 ID
 * @param ipm 每分钟允许的最大图片数
 * @returns true = 可以提交，false = 已达上限
 */
export function canSubmitImage(variantId: string, ipm: number): boolean {
  const now = Date.now();
  const timestamps = (windows.get(variantId) ?? []).filter(
    (t) => now - t < WINDOW_MS,
  );
  return timestamps.length < ipm;
}

/**
 * 记录一次图片生成提交
 * 在实际发起 API 请求前调用
 */
export function recordImageSubmit(variantId: string): void {
  const now = Date.now();
  const timestamps = (windows.get(variantId) ?? []).filter(
    (t) => now - t < WINDOW_MS,
  );
  timestamps.push(now);
  windows.set(variantId, timestamps);
}

/**
 * 获取需要等待的毫秒数
 * 当 canSubmitImage 返回 false 时，用此函数计算等待时间
 * @returns 0 = 无需等待，> 0 = 建议等待的毫秒数
 */
export function getWaitTimeMs(variantId: string, ipm: number): number {
  const now = Date.now();
  const timestamps = (windows.get(variantId) ?? []).filter(
    (t) => now - t < WINDOW_MS,
  );
  if (timestamps.length < ipm) return 0;
  // 最早的时间戳何时过期
  const oldest = timestamps[0];
  return WINDOW_MS - (now - oldest) + 1;
}

/**
 * 获取当前窗口内已使用的配额数
 */
export function getCurrentImageCount(variantId: string): number {
  const now = Date.now();
  const timestamps = (windows.get(variantId) ?? []).filter(
    (t) => now - t < WINDOW_MS,
  );
  return timestamps.length;
}

/**
 * 清除指定 variant 的时间戳记录（用于测试或重置）
 */
export function resetImageWindow(variantId: string): void {
  windows.delete(variantId);
}
