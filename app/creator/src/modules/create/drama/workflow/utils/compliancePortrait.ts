/**
 * compliancePortrait.ts — 合规送审「单张形象照」选图的**唯一口径**（纯函数层）
 *
 * 背景（2026-11-27 单张参考图升级）：
 * 参考图装配已改为设定图单张模式（每角色只提交 1 张，不再单独提交头像），
 * 合规送审（VideoComplianceDialog / videoComplianceCheck 门禁）的图片口径同步升级：
 * 每角色只送审 1 张形象照（审的图 = 装配侧提交的图），**取消原来的头像送审**。
 *
 * 三段选择优先级与装配侧（buildUniversalReferenceRequest 的 addCharImages /
 * defaultCostumeIsSheet）严格同源，保证「审的图 = 提交的图」：
 *   ① 用户手动指定的形象照覆盖（episode.portraitOverrides → resolvePortraitOverride）
 *   ② 本集过滤后的第一张形象照（fullBodyImages 中第一张有 URL 的）
 *   ③ 多视图托底（right/back 单视图优先，无 viewType 的复合三视图次之）
 * 全部落空（角色既无形象照也无多视图）→ 返回 undefined，调用方跳过不拦截。
 *
 * 本模块是纯函数、无副作用、无厂商标识。
 */
import type { Character, CharacterImage } from '@/shared/types/index';
import {
  resolvePortraitOverride,
  type PortraitOverrides,
} from './portraitOverride';

/** 选图上下文（解析 override 需要） */
export interface CompliancePortraitOptions {
  /** episode.portraitOverrides（角色 id → { name, episodeNumber }） */
  portraitOverrides?: PortraitOverrides;
  /** 未过滤的原始角色列表（override 解析走原始列表，与装配侧同语义） */
  unfilteredCharacters?: CompliancePortraitChar[];
  /** 当前分集号（override 剔除未来分集） */
  currentEpisodeNumber?: number;
}

/**
 * 选图输入的最小角色结构（兼容 workflow Character 与 dialog 的 ComplianceCharacter：
 * 只依赖 id / fullBodyImages / multiViewImages 三个字段）。
 */
export interface CompliancePortraitChar {
  id: string;
  fullBodyImages?: CharacterImage[];
  multiViewImages?: CharacterImage[];
}

/**
 * 取某角色合规送审的单张形象照。
 *
 * @param char 角色（EpisodeCard/批量 dialog 传入的是**分集过滤后**的角色：
 *   他集形象照 URL 已被清空，本集照与未标记分集的旧数据保留 URL）
 * @returns 命中的图片条目；无形象照/多视图时返回 undefined（调用方跳过）
 */
export function pickCharacterCompliancePortrait(
  char: CompliancePortraitChar,
  opts: CompliancePortraitOptions = {},
): CharacterImage | undefined {
  // ① 用户手动指定的形象照覆盖（与装配侧 findPortraitOverride 同源）
  //    resolvePortraitOverride 形参是 Character[]，但实现只读 id/fullBodyImages，
  //    与 CompliancePortraitChar 结构兼容
  const override = resolvePortraitOverride(
    char.id,
    opts.portraitOverrides,
    opts.unfilteredCharacters as Character[] | undefined,
    opts.currentEpisodeNumber,
  );
  if (override?.imageUrl) {
    // 命中槽位在原始数组的下标，取完整条目（含 assetId = image_asset 行 UUID）
    const rawChar = (opts.unfilteredCharacters || []).find((c) => c.id === char.id);
    const entry = (rawChar || char).fullBodyImages?.[override.index];
    if (entry?.imageUrl) return entry;
  }

  // ② 本集过滤后第一张有 URL 的形象照（与装配侧 portraits[0] 同口径）
  const portraits = (char.fullBodyImages || []).filter((img) => !!img.imageUrl);
  if (portraits[0]) return portraits[0];

  // ③ 多视图托底（与装配侧 costumeMv 同口径：right/back 优先，无 viewType 复合图次之）
  const mvImages = char.multiViewImages || [];
  const costumeMv =
    mvImages.find((i) => !!i?.imageUrl && (i.viewType === 'right' || i.viewType === 'back')) ||
    mvImages.find((i) => !!i?.imageUrl && !i?.viewType);
  if (costumeMv?.imageUrl) return costumeMv;

  return undefined;
}
