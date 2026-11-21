// VisualPromptEditor 工具函数：统一处理 Character / Scene / Portrait 数据兼容性
import type { ShotReferenceAsset } from '../../types';

/** 参考附件显示名：按类型在附件列表中的编号（图片1 / 视频1 / 音频1） */
export const refAssetDisplayName = (assets: ShotReferenceAsset[], asset: ShotReferenceAsset): string => {
  const label = asset.type === 'image' ? '图片' : asset.type === 'video' ? '视频' : '音频';
  const sameType = assets.filter((a) => a.type === asset.type);
  const idx = sameType.indexOf(asset);
  return `${label}${idx >= 0 ? idx + 1 : 1}`;
};

// 统一获取角色头像（兼容 Character 和 InstantCharacter）
export const getCharImage = (char: any): string => {
  return char?.avatarImages?.[char?.currentAvatarIndex || 0]?.imageUrl
    || char?.multiViewImages?.[0]?.imageUrl
    || char?.fullBodyImages?.[0]?.imageUrl
    || char?.avatar
    || '';
};

// 统一获取场景图片（兼容 Scene 和 InstantScene）
export const getSceneImage = (scene: any): string => {
  return scene?.imageUrls?.[0] || scene?.imageUrl || '';
};

// 统一获取角色形象照图片
export const getPortraitImage = (portrait: any): string => {
  return portrait?.imageUrl || '';
};

// 统一获取角色所有形象照
// 注意两种数据模型：
// - workflow Character：形象照存 fullBodyImages（isPortrait=true），多视图存 multiViewImages
// - instant InstantCharacter：形象照存 portraitImages，fullBodyImages 存全身照/多视图（isPortrait=false）
// 之前优先读 fullBodyImages，导致 instant 角色一旦有多视图，形象照列表就全部错显示为多视图
//
// ⚠️ 本函数返回的是**过滤后**的列表，下标与「原始数组」下标不是同一套口径
//   （过滤会跳过无图槽位与多视图槽位）。落库提示词里的 `portrait-index` 用的是
//   **原始数组下标**（creator 侧按 fullBodyImages 下标解析），所以编辑器里凡是
//   「按下标取图 / 由名字反推下标」的地方都必须走 `getPortraitEntries`（带原始下标）。
export const getPortraits = (char: any): Array<{ imageUrl: string; name: string }> => {
  if (Array.isArray(char?.portraitImages) && char.portraitImages.length > 0) {
    return char.portraitImages.filter((img: any) => img?.imageUrl);
  }
  if (Array.isArray(char?.fullBodyImages) && char.fullBodyImages.length > 0) {
    // 排除多视图/全身照（isPortrait === false），只保留形象照
    return char.fullBodyImages.filter((img: any) => img?.name && img?.imageUrl && img?.isPortrait !== false);
  }
  return [];
};

/** 形象照条目（含**原始数组下标**与所属分集） */
export interface PortraitEntry {
  imageUrl: string;
  name: string;
  /** 在原始数组（fullBodyImages / portraitImages）里的下标 */
  index: number;
  /** 所属分集（仅 workflow 有；instant 无分集概念） */
  episodeNumber?: number;
}

/**
 * 取角色的形象照条目列表（带原始下标 + 所属分集）。
 *
 * 为什么需要它：`portrait-index` 在落库提示词里指的是**原始数组下标**
 *   （creator：fullBodyImages；instant：portraitImages），而 `getPortraits()`
 *   返回过滤后的列表 —— 两个下标空间不一致，直接拿过滤后下标去查原始数组
 *   会取到**别的槽位**（跨集串图）。
 */
export const getPortraitEntries = (char: any): PortraitEntry[] => {
  if (Array.isArray(char?.portraitImages) && char.portraitImages.length > 0) {
    return char.portraitImages
      .map((img: any, index: number) => ({
        imageUrl: img?.imageUrl || '',
        name: img?.name || '',
        index,
        episodeNumber: img?.episodeNumber,
      }))
      .filter((e: PortraitEntry) => !!e.imageUrl);
  }
  if (Array.isArray(char?.fullBodyImages) && char.fullBodyImages.length > 0) {
    return char.fullBodyImages
      .map((img: any, index: number) => ({
        imageUrl: img?.imageUrl || '',
        name: img?.name || '',
        index,
        episodeNumber: img?.episodeNumber,
      }))
      // 排除多视图/全身照（isPortrait === false）与无图槽位
      .filter((e: PortraitEntry) => !!e.name && !!e.imageUrl);
  }
  return [];
};

/**
 * 将 VisualPromptEditor 生成的提示词中的角色/场景/形象照/产品标签解析为纯文本。
 * 支持：
 * - XML 标签：<role>、<scene>、<portrait>、<product>（含嵌套/损坏数据时递归取最内层）
 * - 中文方括号标记：【角色:姓名】、【场景:名称】、【形象照:名称】
 */
export const parseVisualPromptToText = (prompt: string): string => {
  if (!prompt) return '';

  let result = prompt;

  // 0. 参考附件标签（! 前缀）：!<ref url="..." type="...">名称</ref> → 名称
  result = result.replace(/!<ref(?:\s+[^>]*)?>([^<]*?)<\/ref>/g, '$1');

  // 1. 循环替换最内层 XML 标签为标签内文本，从而兼容异常嵌套/损坏数据
  const innerTagRegex = /<(role|scene|portrait|product)(?:\s+[^>]*)?>([^<]*?)<\/\1>/g;
  let prev = '';
  while (prev !== result) {
    prev = result;
    result = result.replace(innerTagRegex, '$2');
  }

  // 2. 处理后端模板使用的中文方括号标记
  result = result.replace(/【(?:角色|场景|形象照):([^】]+)】/g, '$1');

  return result.trim();
};
