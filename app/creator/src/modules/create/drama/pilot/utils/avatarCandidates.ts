/**
 * 头像候选的下标映射（2026-11-16）
 *
 * 背景：pilot 步骤 6 的头像投票是「渲染下标」与「存储下标」两套：
 * - 渲染只显示**有 imageUrl 的**候选（`avatarImages.filter(i => i.imageUrl)`）
 * - 而 `currentAvatarIndex` 的语义是**原数组 `avatarImages` 的下标**
 *   （多视图/形象照取 `avatarImages[currentAvatarIndex].imageUrl`；
 *    页面外 agent 读回时也是按原数组下标取）
 *
 * `avatarImages` 里可能混有**解析不出 URL 的条目**（assetId 缺失 / image_asset 行被回收 /
 * 生成中占位）⇒ 两套下标**错位** ⇒ 直接把渲染下标写进 `currentAvatarIndex` 会**选错图**。
 *
 * 抽成纯函数是为了能单测（组件里的内联逻辑测不到）。
 */

/** 头像候选条目（只关心 URL 是否可用） */
export interface AvatarCandidateLike {
  imageUrl?: string
}

/**
 * 计算「渲染下标 → 原数组下标」的映射。
 *
 * @param avatarImages 原数组（可能含无 URL 的条目）
 * @returns 映射表：maps[渲染下标] = 原数组下标；渲染下标越界时为 undefined
 */
export function buildAvatarIndexMap(
  avatarImages: AvatarCandidateLike[] | null | undefined,
): number[] {
  const map: number[] = []
  ;(avatarImages ?? []).forEach((img, idx) => {
    if (img?.imageUrl) map.push(idx)
  })
  return map
}

/**
 * 把渲染下标换算成原数组下标。
 *
 * @returns 原数组下标；映射失败（越界/无对应项）时返回 undefined（调用方应放弃本次投票，
 *          **不要**兜底成 0 —— 兜底成 0 会静默选中另一张图）
 */
export function resolveAvatarRealIndex(
  map: number[],
  renderIndex: number,
): number | undefined {
  if (!Array.isArray(map)) return undefined
  const idx = map[renderIndex]
  return typeof idx === 'number' && idx >= 0 ? idx : undefined
}

/**
 * 取当前选中的头像 URL（按原数组下标语义）。
 *
 * @returns URL 字符串；没有候选 / 下标越界 / 该条目无 URL 时返回空串
 */
export function getSelectedAvatarUrl(
  avatarImages: AvatarCandidateLike[] | null | undefined,
  currentAvatarIndex?: number,
): string {
  const list = avatarImages ?? []
  if (list.length === 0) return ''
  const idx = typeof currentAvatarIndex === 'number' && currentAvatarIndex >= 0
    ? currentAvatarIndex
    : 0
  if (idx >= list.length) return ''
  return list[idx]?.imageUrl ?? ''
}
