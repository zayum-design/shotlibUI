/**
 * 图片生成数量的公共常量（2026-11-22）
 *
 * 单独成文件的原因：`numImages` 的**上限**同时约束两件事，必须同源，
 * 否则会出现账单与产出漂移：
 *   1. 控制器：积分预检 + 扣费（按张计费）
 *   2. 服务层：实际产出（补齐循环最多补到上限）
 * 放 service 里再让 controller 反向 import 会形成 controller→service 的
 * 额外耦合，故抽到同目录的常量文件由两者共同引用。
 */
export const MAX_GENERATE_IMAGES = 8;

/**
 * 目标产出张数（扣费与产出的**唯一口径**，2026-11-23 复审修复）
 *
 * 为什么必须是同一个函数：
 *   - 服务层按它决定「产出多少张」（补齐循环的上限、覆盖语义的特例）
 *   - 控制器按它决定「扣多少钱」（积分预检 + 扣费）
 *   两处各写一份 ⇒ 覆盖语义（overwriteAssetId = 一图替一图）时，
 *   服务层只出 1 张、控制器却按请求的 4 张扣费 ⇒ 4 倍超扣。
 *
 * 口径：
 *   - overwriteAssetId 存在 ⇒ 1 张（重新生成是「一图替一图」）
 *   - 否则 = min(max(1, numImages), MAX_GENERATE_IMAGES)
 */
export function resolveTargetCount(request: {
  data?: { numImages?: number } | null;
  overwriteAssetId?: string;
}): number {
  const requested = Number((request?.data as any)?.numImages) || 1;
  const clamped = Math.min(
    Math.max(1, Math.trunc(requested)),
    MAX_GENERATE_IMAGES,
  );
  // 覆盖语义 = 一图替一图 ⇒ 只产 1 张
  return request?.overwriteAssetId ? 1 : clamped;
}

/**
 * **同步路径**的补齐时间预算（毫秒）
 *
 * 补齐是**串行**的厂商调用（ComfyUI 单张 1~2 分钟），补满 8 张可能十几分钟。
 *
 * ⚠️ 预算必须**低于前端同步请求超时**（2026-11-23 复审修复）：
 *   前端图片请求走 API_TIMEOUT = 180000（3 分钟，app/creator/src/shared/config/api.ts），
 *   且没有任何图片变体声明 requestTimeoutMs ⇒ 前端就是 3 分钟。
 *   预算高于前端超时 ⇒ 用户侧「前端报超时、后端已扣费建资产行」，
 *   正是本预算要避免的现象（旧注释写「4 分钟低于前端 5 分钟超时」——前提不成立）。
 *
 * 取 150s（2.5 分钟）：留 30s 余量给最后一次生成 + 资产落库。
 */
export const FILL_DEADLINE_MS_SYNC = 150 * 1000;

/**
 * **队列路径**（request.async）的补齐时间预算（毫秒）
 *
 * 队列路径立即返回 jobId、前端轮询 ⇒ 没有前端同步等待，
 * 预算不受 3 分钟同步超时约束，可以放宽到 4 分钟。
 */
export const FILL_DEADLINE_MS_ASYNC = 4 * 60 * 1000;

/**
 * 4K 档的补齐时间预算（毫秒，队列路径）
 *
 * 4K 交付比 2K 慢一个量级（厂商侧出图本身更慢，ComfyUI 还要多跑一遍超分），
 * 4 分钟的默认预算会让「多张候选」只出第 1 张就被截止。
 * 放宽到 12 分钟：4K 档走队列（轮询 jobId），不受前端同步超时约束。
 *
 * ⚠️ 若 4K 档走**同步**路径，用的是 FILL_DEADLINE_MS_SYNC（150s）：
 *   同步路径下前端 3 分钟就会放弃，后端再跑也是白跑（还会扣费建行）。
 */
export const FILL_DEADLINE_MS_4K = 12 * 60 * 1000;
