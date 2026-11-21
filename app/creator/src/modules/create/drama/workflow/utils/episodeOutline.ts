/**
 * 事件分桶文本构造（事件密度防火墙）
 *
 * 口径来自「剧本分解」产出的分集纲要（eventBuckets）：
 *   - thisEpisode      本集可演事件
 *   - reservedForLater 留待后续集（只可埋伏笔不得揭晓）
 *   - doNotShowYet     连暗示都不允许
 *
 * 这三块进片段分解提示词，作用是**防提前表演未来情节**（第 1 集就把后 3 集的反转演掉）。
 *
 * ⚠️ 抽成共享纯函数的原因：creator（workflow）与 pilot 两端都要注入同一段文本，
 *    各自写一份必然漂移（memory: 前后端信号词表漂移的教训）。
 *    纯函数不依赖任何 store ⇒ 两端共用一份口径。
 */

export interface EpisodeOutline {
  episodeNumber?: number
  dramaticFunction?: string
  emotionalArc?: string[]
  eventBuckets?: {
    thisEpisode?: string[]
    reservedForLater?: string[]
    doNotShowYet?: string[]
  }
  cliffhanger?: string
  endingState?: string
}

/**
 * 按分集号取事件分桶文本；无纲要数据时返回 undefined（后端模板条件块自动移除）。
 *
 * 找不到该分集的纲要时回退到第一条（与 creator 既有行为一致：解析链可能只给一集纲要）。
 */
export function buildEpisodeOutlineText(
  outlines: EpisodeOutline[] | null | undefined,
  episodeNumber?: number,
): string | undefined {
  if (!Array.isArray(outlines) || outlines.length === 0) return undefined
  const outline =
    outlines.find((o) => o.episodeNumber === episodeNumber) ?? outlines[0]
  const buckets = outline?.eventBuckets
  if (!buckets) return undefined

  const lines: string[] = []
  const push = (label: string, items?: string[]) => {
    if (Array.isArray(items) && items.length > 0) {
      lines.push(`${label}:`)
      items.forEach((e) => lines.push(`- ${e}`))
    }
  }
  push('thisEpisode（本集可演事件）', buckets.thisEpisode)
  push('reservedForLater（留待后续集，只可埋伏笔不得揭晓）', buckets.reservedForLater)
  push('doNotShowYet（连暗示都不允许）', buckets.doNotShowYet)
  return lines.length > 0 ? lines.join('\n') : undefined
}
