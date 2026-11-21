/**
 * portraitOverride.ts — 角色形象照覆盖的**唯一解析口径**（纯函数层）
 *
 * 背景（2026-11-13）：
 * 「全能参考生成 → 主体清单 → 角色 → 形象照」原本不可改 —— 片段用哪张形象照
 * 由系统自动挑（IR 清单 portraitName / 提示词 @<portrait portrait-index> / 本集第一张）。
 * 现在用户可以在片段层面手动指定，指定结果落在 `episode.portraitOverrides`
 * （角色 id → { name, episodeNumber }）。
 *
 * 本模块被**两条通道**共用：
 *   ① 视频提交：`buildUniversalReferenceRequest()`（workflowStore.episode.utils.ts）
 *   ② 首尾帧/分镜参考图：`parseFramePrompt()`（utils/workflowUtils.ts）
 * 两条通道必须解析出**同一张图**，否则会出现「视频用新装束、首帧还是旧装束」。
 *
 * 为什么要带分集号（同名多槽）：
 *   「剧本分解 → 角色 → 复用历史形象照」会把历史照**复制一份同名条目**到本集，
 *   于是同一角色里「正装照」可能有两个槽（第 1 集那张 + 本集重新生成那张）。
 *   只按名字取第一个匹配会提交用户**没点**的那张 ⇒ 名字 + 分集才是完整身份。
 *
 * 本模块是纯函数、无副作用、无厂商标识。
 */
import type { Character, PortraitOverrideSpec } from '@/shared/types/index';

/** 角色 id → 形象照覆盖项 */
export type PortraitOverrides = Record<string, PortraitOverrideSpec>;

/** 命中的形象照槽位 */
export interface PortraitOverrideHit {
  /** 形象照名 */
  name: string;
  /** 在 `fullBodyImages` 里的下标（原始数组下标，与 @<portrait portrait-index> 同口径） */
  index: number;
  /** 真实图片 URL（提交用） */
  imageUrl: string;
  /** 所属分集；undefined = 未标记分集的旧数据 */
  episodeNumber?: number;
}

/**
 * 解析某角色在本片段的形象照覆盖。
 *
 * @param charId 角色 id
 * @param overrides `episode.portraitOverrides`
 * @param characters **未过滤的原始角色列表**（含全部形象照与真实 URL）。
 *   分集过滤会把「其它分集的形象照」URL 清空（防跨集串装束），但用户是 deliberate 选的，
 *   所以覆盖解析走原始列表，与「显式 @<portrait> 引用可跨集」同款语义。
 * @param currentEpisodeNumber 当前分集号；用于剔除**未来分集**的形象照（本集提交端用不了）
 * @returns 命中的槽位；**没有可用覆盖**时返回 null（调用方回退系统自动选择）
 */
export function resolvePortraitOverride(
  charId: string,
  overrides: PortraitOverrides | undefined,
  characters: Character[] | undefined,
  currentEpisodeNumber?: number,
): PortraitOverrideHit | null {
  const spec = overrides?.[charId];
  if (!spec?.name) return null;
  const char = (characters || []).find((c) => c.id === charId);
  if (!char) return null;

  const list = char.fullBodyImages || [];
  // 全部同名槽位（同名多槽时要靠分集号区分）
  const nameMatches = list
    .map((p, index) => ({ p, index }))
    .filter(({ p }) => p?.name === spec.name);
  if (nameMatches.length === 0) return null;

  // ① 先按「名字 + 所属分集」精确匹配（用户在弹窗里看到的就是这一格）
  //    精确匹配不到（形象照被挪了分集/分集标记被改）→ 退回「只按名字」
  const exact = nameMatches.filter(({ p }) => p?.episodeNumber === spec.episodeNumber);
  let candidates = exact.length > 0 ? exact : nameMatches;

  // ② 剔除未来分集的形象照（本集提交端的分集过滤会清空其 URL，选了也提交不了）
  //    剔完为空 ⇒ 覆盖指向的是本集用不了的东西 ⇒ 视为没有覆盖（回退系统自动选择），
  //    **不能**因为"剔空"就把未来分集那张放回来。
  if (currentEpisodeNumber !== undefined) {
    candidates = candidates.filter(
      ({ p }) =>
        p?.episodeNumber === undefined || p.episodeNumber === undefined || p.episodeNumber <= currentEpisodeNumber,
    );
  }

  // ③ 只认有可用图的槽位（还在生成中 / 已被清空 → 提交不了，等价于没有覆盖）
  const withUrl = candidates.filter(({ p }) => !!p.imageUrl);
  if (withUrl.length === 0) return null;

  // ④ 同名同分集仍有多格时，取下标最小的那格（与 @<portrait portrait-index> 解析一致）
  const picked = withUrl[0];
  return {
    name: spec.name,
    index: picked.index,
    imageUrl: picked.p.imageUrl!,
    episodeNumber: picked.p.episodeNumber,
  };
}

/**
 * 某角色可被用户选中的形象照（弹窗候选项）。
 *
 * - 剔除非形象照条目（多视图 sheet 混在 fullBodyImages 里，`isPortrait === false`）；
 * - 剔除**未来分集**的形象照（本集提交端用不了，选了也白选）；
 * - 剔除**没有可用图**的槽位（还在生成中 / 图片被清空 —— 提交端会直接跳过它，
 *   让用户选它等于「选了个不生效的」，属于静默失效，必须提前挡住）。
 */
export function listSelectablePortraits(
  char: Character | undefined,
  currentEpisodeNumber?: number,
): Array<{ name: string; episodeNumber?: number; imageUrl: string; assetId?: string; index: number }> {
  if (!char) return [];
  return (char.fullBodyImages || [])
    .map((p, index) => ({ p, index }))
    .filter(({ p }) => p?.isPortrait !== false && !!p?.name && !!p?.imageUrl)
    .filter(
      ({ p }) =>
        currentEpisodeNumber === undefined ||
        p?.episodeNumber === undefined ||
        p.episodeNumber <= currentEpisodeNumber,
    )
    .map(({ p, index }) => ({
      name: p.name!,
      episodeNumber: p.episodeNumber,
      imageUrl: p.imageUrl || '',
      assetId: p.assetId,
      index,
    }));
}
