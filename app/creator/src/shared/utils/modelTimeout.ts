/**
 * 模型级请求超时预算（通用机制，公共层不含任何厂商知识）
 *
 * 后端 `GET /api/creator/models` 按 model.json 变体级字段 `requestTimeoutMs` 下发
 * 「该模型单次请求的最小时长预算」。慢速模型（如本机 oMLX 推理，约 50 token/s，
 * 生成整集剧本需十分钟级）若沿用前端默认超时（10 分钟 / 45 分钟）会被提前掐断。
 *
 * 约定：
 * - 预算来自后端配置（model.json），前端只消费不推断；
 * - 请求层的实际超时 = max(调用方基础超时, 预算 + 余量)；
 *   余量保证浏览器比服务端晚放弃，能收到服务端的超时错误而不是网络中断。
 */

/** 模型 → 单次请求最小时长预算（毫秒） */
const modelTimeoutBudgets = new Map<string, number>();

/** 预算余量：前端比后端多等的时长，避免同一时刻双方同时放弃 */
const TIMEOUT_MARGIN_MS = 5 * 60 * 1000;

/**
 * 登记模型列表里的超时预算（模型列表加载后调用一次）
 */
export function registerModelTimeouts(
  models: Array<{ id: string; requestTimeoutMs?: number }>,
): void {
  modelTimeoutBudgets.clear();
  for (const m of models) {
    if (m?.id && typeof m.requestTimeoutMs === 'number' && m.requestTimeoutMs > 0) {
      modelTimeoutBudgets.set(m.id, m.requestTimeoutMs);
    }
  }
}

/** 取某模型声明的超时预算（未声明返回 undefined） */
export function getModelTimeoutBudget(modelId?: string): number | undefined {
  if (!modelId) return undefined;
  return modelTimeoutBudgets.get(modelId);
}

/**
 * 解析实际请求超时：模型声明的预算优先（+余量），否则用调用方的基础超时
 */
export function resolveRequestTimeout(
  modelId: string | undefined,
  baseTimeout: number,
): number {
  const budget = getModelTimeoutBudget(modelId);
  if (!budget) return baseTimeout;
  return Math.max(baseTimeout, budget + TIMEOUT_MARGIN_MS);
}
