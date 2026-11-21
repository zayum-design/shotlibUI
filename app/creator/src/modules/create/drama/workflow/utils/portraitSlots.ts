/**
 * portraitSlots.ts — 角色形象照槽位的**跨集共享数组**语义（唯一口径，纯函数层）
 *
 * ── 数据模型 ────────────────────────────────────────────────────────────────
 * `character.fullBodyImages` 是**一个跨分集共用的扁平数组**：同一角色在所有分集
 * 的形象照都放在这一个数组里，每条槽位用 `episodeNumber` 标记所属分集
 * （undefined = 未标记分集的旧数据 ⇒ 对所有分集可见）。
 *
 * 槽位身份 = **名字 + 所属分集**（同名可跨集共存，见 utils/portraitOverride.ts）。
 *
 * ── 为什么必须有本模块（2026-11-19 形象照丢失事故）────────────────────────────
 * 上限 `MAX_PORTRAITS_PER_CHARACTER = 9` 是**每分集**的口径：
 *   - 角色卡网格 `(N/9)` 计数只算当前分集（CharacterPortraitGrid.tsx）
 *   - 上传剩余名额 = 9 − 当前分集槽位数（useCharacterPortrait.ts）
 *   - 手动添加配额 = 9 − 当前分集槽位数（workflowStore.character.ts）
 *   - 提交端按分集过滤（filterCharacterPortraitsByEpisode）
 * 而剧本分解的跨集合并（workflowStore.script.ts）曾把 9 当成**整条数组**的长度上限，
 * 用 `mergedImages.slice(-9)` 整体截断 —— 于是每解析一集就把**前面几集的形象照整体挤掉**：
 * 分集越多丢得越多（实测第 1~9 集的形象照被逐集挤空，只剩最后 9 集）。
 *
 * 本模块把「跨集共享数组」的分集口径收敛到一处，供合并/批量生成/上传/改名/提示词解析共用。
 */
import { MAX_PORTRAITS_PER_CHARACTER } from '@/shared/types/index';

/** 形象照槽位的最小结构（避免与 Character 类型循环依赖） */
export interface PortraitSlotLike {
  name?: string;
  episodeNumber?: number;
  imageUrl?: string;
  assetId?: string;
  isPortrait?: boolean;
  [key: string]: any;
}

/**
 * 槽位是否属于指定分集。
 * 未标记分集的旧数据（episodeNumber === undefined）对所有分集可见 —— 与
 * filterCharacterPortraitsByEpisode / CharacterPortraitGrid 的过滤口径一致。
 */
export function isPortraitOfEpisode(
  slot: PortraitSlotLike | undefined | null,
  episodeNumber: number,
): boolean {
  if (!slot) return false;
  if (slot.isPortrait === false) return false;
  return slot.episodeNumber === undefined || slot.episodeNumber === episodeNumber;
}

/**
 * 指定分集的槽位数量（**含未标记分集的旧数据** —— 旧数据对每集都占名额，
 * 与 addPortraitImages 的配额口径一致）。
 */
/**
 * 按【分集】封顶：每集最多 max 个槽位。
 *
 * 关键语义：
 *   - **只裁剪本集自己的槽位**（episodeNumber === episodeNumber），其它分集一律不动 ——
 *     这正是旧实现 `slice(-9)` 误伤前几集形象照的原因；
 *   - 未标记分集的旧数据是「所有分集共有」的，不计入本集预算、也不在这里裁剪
 *     （裁掉会影响每一集；旧实现 slice(-9) 会把它们裁掉，反而把本集新解析出的形象照挤掉）；
 *   - 裁剪顺序：先裁**没有成图**的（刚解析出来的待生成提案，代价最低），
 *     再裁已成图的（从最老开始）—— 与旧 slice(-9)「保留最新」的取向一致。
 *
 * @returns 裁剪后的新数组（不修改入参）
 */
export function trimPortraitsToEpisodeQuota(
  images: PortraitSlotLike[] | undefined,
  episodeNumber: number,
  max: number = MAX_PORTRAITS_PER_CHARACTER,
): PortraitSlotLike[] {
  if (!Array.isArray(images) || images.length === 0) return images ?? [];

  // 本集自己的槽位（不含旧数据），按数组下标升序 = 插入先后
  const ownIndexes = images
    .map((img, index) => ({ img, index }))
    .filter(({ img }) => img?.isPortrait !== false && img?.episodeNumber === episodeNumber)
    .map(({ index }) => index);
  if (ownIndexes.length === 0) return images;

  // 未标记分集的旧数据对每集都可见，**不计入本集裁剪预算**：
  //   它们不属于任何一集，裁掉会影响所有分集；旧实现 slice(-9) 会把它们裁掉，
  //   导致「本集新解析出的形象照反被删光」（本集自己占满 9 格 + 旧数据占格 → 新增被裁）。
  //   本集只裁**本集自己**的槽位。
  const overflow = ownIndexes.length - max;
  if (overflow <= 0) return images;

  const hasImage = (index: number) => !!images[index]?.imageUrl || !!images[index]?.assetId;
  // 裁剪顺序：① 没有成图的（新解析出来的待生成提案，裁掉无损失）
  //           ② 已成图的（从最老开始）
  // 与旧 slice(-9)「保留最新」的取向一致：已成图的老槽位最后才动。
  const candidates = [
    ...ownIndexes.filter((i) => !hasImage(i)),
    ...ownIndexes.filter((i) => hasImage(i)),
  ];

  const dropped = new Set<number>(candidates.slice(0, overflow));
  if (dropped.size === 0) return images;

  console.warn(
    `[portraitSlots] 分集形象照超限，按集裁剪: episode=${episodeNumber} ` +
      `本集=${ownIndexes.length} 上限=${max} 裁掉=${dropped.size}`,
  );
  return images.filter((_, index) => !dropped.has(index));
}

/**
 * 按**名字**在跨集共享数组里定位槽位下标（分集感知）。
 *
 * 为什么不能简单 findIndex：同一个角色在不同分集可以有同名槽位
 * （「苏杰-晚间男装照」在第 10~18 集各一条，见 utils/portraitOverride.ts 的说明），
 * 按数组下标先后命中会解析到**别的分集**的槽位 ⇒ 提交时装束参考图串集。
 *
 * 选取优先级（currentEpisode 为当前分集）：
 *   ① 本集自己的同名槽位
 *   ② 未标记分集的旧数据（对所有分集可见）
 *   ③ 分集号 ≤ currentEpisode 的最近一条（历史集兜底）
 *   ④ 未来分集的同名槽位 —— 一律不选（防串未来分集装束，与分集过滤口径一致）
 *
 * @returns 命中下标；未命中返回 -1
 */
export function resolvePortraitIndexByName(
  images: PortraitSlotLike[] | undefined,
  name: string | undefined,
  currentEpisode?: number,
): number {
  if (!Array.isArray(images) || !name) return -1;

  let exact = -1;
  let legacy = -1;
  let past = -1;
  let pastEpisode = -Infinity;

  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    if (!img || img.isPortrait === false) continue;
    if (img.name !== name) continue;

    if (currentEpisode === undefined) {
      // 无分集上下文：取第一个命中（与旧的全局 portraitMap 口径一致）
      if (exact === -1) exact = i;
      continue;
    }
    if (img.episodeNumber === currentEpisode) {
      if (exact === -1) exact = i;
    } else if (img.episodeNumber === undefined) {
      if (legacy === -1) legacy = i;
    } else if (img.episodeNumber < currentEpisode) {
      if (img.episodeNumber > pastEpisode) {
        pastEpisode = img.episodeNumber;
        past = i;
      }
    }
    // 未来分集（episodeNumber > currentEpisode）不参与解析
  }

  if (exact !== -1) return exact;
  if (legacy !== -1) return legacy;
  return past;
}

/**
 * 为一组角色建立「名字 → 下标」映射（分集感知），供提示词标记转换使用。
 *
 * - `portraitByChar`：角色 id → (形象照名 → 下标)，用于「【角色:X】（…【形象照:名】）」
 *   语境下的精确归属（不同角色的形象照名可能重名，如自动命名的"形象照 1"）；
 * - `portraitMap`：形象照名 → { 角色 id, 下标 }，全局兜底（同名取第一个角色）。
 *
 * 下标均为**原始数组下标**（与 @<portrait portrait-index> 同口径），分集过滤只清空
 * 他集槽位的 URL、不改变下标 ⇒ 下标在过滤前后一致。
 */
export function buildPortraitIndexMaps(
  characters: Array<{ id: string; fullBodyImages?: PortraitSlotLike[] }>,
  currentEpisodeNumber?: number,
): {
  portraitByChar: Map<string, Map<string, number>>;
  portraitMap: Map<string, { charId: string; portraitIndex: number }>;
} {
  const portraitByChar = new Map<string, Map<string, number>>();
  const portraitMap = new Map<string, { charId: string; portraitIndex: number }>();

  for (const char of characters || []) {
    const images = char.fullBodyImages || [];
    if (images.length === 0) continue;

    const names = new Set<string>();
    for (const img of images) {
      if (img?.name && img.isPortrait !== false) names.add(img.name);
    }

    const byName = new Map<string, number>();
    for (const name of names) {
      const index = resolvePortraitIndexByName(images, name, currentEpisodeNumber);
      if (index === -1) continue; // 只有未来分集才有同名 ⇒ 不解析（防串未来分集装束）
      byName.set(name, index);
      if (!portraitMap.has(name)) {
        portraitMap.set(name, { charId: char.id, portraitIndex: index });
      }
    }
    if (byName.size > 0) portraitByChar.set(char.id, byName);
  }

  return { portraitByChar, portraitMap };
}
