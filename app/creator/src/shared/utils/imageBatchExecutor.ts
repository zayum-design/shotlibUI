/**
 * 基于 IPM 令牌桶的图片批量执行器
 * 自动排队等待，按速率控制提交节奏
 */

import { canSubmitImage, recordImageSubmit, getWaitTimeMs } from './imageRateLimiter';

/**
 * 图片批量执行器
 * 按 IPM 限流逐个提交，窗口满时自动排队等待
 * @param items 待处理的任务列表
 * @param getModelId 从 item 中提取模型 ID
 * @param executor 单个任务的执行函数
 * @param modelConfigs 模型配置列表，用于获取 ipm
 */
export async function imageBatchExecute<T>(
  items: T[],
  getModelId: (item: T) => string,
  executor: (item: T) => Promise<void>,
  modelConfigs: Array<{ id: string; ipm?: number }>,
): Promise<void> {
  for (const item of items) {
    const modelId = getModelId(item);
    const config = modelConfigs.find((m) => m.id === modelId);
    const ipm = config?.ipm || 100;

    // 等待直到有配额
    while (!canSubmitImage(modelId, ipm)) {
      const waitMs = getWaitTimeMs(modelId, ipm);
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(waitMs, 3000)),
      );
    }

    recordImageSubmit(modelId);
    await executor(item);
  }
}
