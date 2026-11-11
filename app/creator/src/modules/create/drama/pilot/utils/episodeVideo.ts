/**
 * pilot 片段视频地址读取（与 PC `workflowUtils.getEpisodeVideoUrl` 同口径）
 *
 * 为什么要回退历史列表：
 * - 片段**重新生成**时，PC 会把旧地址归档进 `generatedVideos` 并在生成期间把
 *   `generatedVideoUrl` 清空（`workflowStore.episode.video.ts` 归档逻辑）；
 * - 只读 `generatedVideoUrl` 会漏掉「当前地址为空但历史里有成片」的片段 →
 *   合并预览/合成整集判定为「没有片段视频」，按钮被禁用；
 * - PC 的取址口径是「当前地址优先，回退历史最后一条」，pilot 必须同口径，
 *   否则同一集在 PC 能预览、在 pilot 却显示为空。
 */
export function getEpisodeVideoUrl(ep: {
  generatedVideoUrl?: string
  generatedVideos?: { url: string }[]
}): string {
  if (ep.generatedVideoUrl) return ep.generatedVideoUrl
  const history = ep.generatedVideos
  return history && history.length > 0 ? history[history.length - 1].url : ''
}
