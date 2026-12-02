/**
 * assetUsageCount.ts —— 场景/道具「被引用情况」统计
 *
 * 用途：删除场景/道具前的确认弹窗提示影响范围
 * （「该场景被 N 个片段、M 个分镜引用」），避免用户误删导致画面元素凭空消失。
 *
 * 口径说明：
 * - 文本集与装配层 `subjectStillUsed` 的判定文本集对齐
 *   （分镜正文 + 分镜参考图提示词 + 首尾帧提示词 + 片段简介 + videoPrompt），
 *   少扫一处就会漏判 → 提示的引用数偏小。
 * - 场景按 **id** 判定（标记 `#<scene scene-id="xxx">` 精确带 id）。
 * - 道具按 **名字** 判定（`【道具:名字】` 转换前的标记 / `!<ref …>名字</ref>` 转换后的标签）——
 *   道具图的 URL 会变（重新生成），**名字才是稳定身份**（同 workflowStore.episode.utils.ts 的口径）。
 * - 另外统计主体清单（episode.subjects）里的命中：清单是「当主体用」的权威信号，
 *   即使提示词里的标记已被用户改掉，清单命中也算被引用。
 */
import type { Episode } from '@/shared/types/index';

export interface AssetUsage {
  /** 引用它的片段数 */
  episodeCount: number;
  /** 引用它的分镜数 */
  shotCount: number;
}

const EMPTY_USAGE: AssetUsage = { episodeCount: 0, shotCount: 0 };

/** 正则特殊字符转义（道具名可能含括号等） */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 片段级文本集（首尾帧/简介/videoPrompt） */
function collectEpisodeLevelTexts(episode: Episode): string[] {
  return [
    episode.videoPrompt || '',
    episode.firstFramePrompt || '',
    episode.lastFramePrompt || '',
    episode.description || '',
  ];
}

/** 分镜级文本集（正文 + 两套参考图提示词） */
function collectShotTexts(episode: Episode): string[][] {
  return (episode.shots || []).map((sh) => [
    sh.prompt || '',
    sh.referencePrompt || '',
    sh.rawReferencePrompt || '',
  ]);
}

/**
 * 统计场景被引用的情况
 *
 * @param sceneId 场景 id（判定用 scene-id="id" 精确匹配）
 */
export function countSceneUsage(
  sceneId: string,
  episodes: Episode[] | undefined,
): AssetUsage {
  if (!sceneId || !Array.isArray(episodes) || episodes.length === 0) {
    return { ...EMPTY_USAGE };
  }
  const marker = `scene-id="${sceneId}"`;
  let episodeCount = 0;
  let shotCount = 0;

  for (const episode of episodes) {
    if (!episode) continue;
    // 主体清单命中（当主体用过）
    const inSubjects = (episode.subjects || []).some(
      (s) => s?.kind === 'scene' && s?.id === sceneId,
    );
    let hit = inSubjects;
    for (const shotTexts of collectShotTexts(episode)) {
      if (shotTexts.some((t) => t.includes(marker))) {
        hit = true;
        shotCount += 1;
      }
    }
    // 片段级文本（首尾帧/简介/videoPrompt）里的命中：算片段引用，不重复计分镜
    if (collectEpisodeLevelTexts(episode).some((t) => t.includes(marker))) hit = true;
    if (hit) episodeCount += 1;
  }

  return { episodeCount, shotCount };
}

/**
 * 统计道具被引用的情况
 *
 * @param propId 道具 id（用于主体清单匹配）
 * @param propName 道具名（用于提示词标记匹配；名字是道具的稳定身份）
 */
export function countPropUsage(
  propId: string,
  propName: string,
  episodes: Episode[] | undefined,
): AssetUsage {
  if ((!propId && !propName) || !Array.isArray(episodes) || episodes.length === 0) {
    return { ...EMPTY_USAGE };
  }
  const nameRe = propName
    ? new RegExp(
        `(?:【道具[:：]\\s*${escapeRegExp(propName)}\\s*】|!<ref[^>]*>\\s*${escapeRegExp(propName)}\\s*</ref>)`,
      )
    : null;
  let episodeCount = 0;
  let shotCount = 0;

  for (const episode of episodes) {
    if (!episode) continue;
    const inSubjects = (episode.subjects || []).some(
      (s) =>
        s?.kind === 'prop' &&
        (s?.id === propId || (!!propName && s?.name === propName)),
    );
    let hit = inSubjects;
    if (nameRe) {
      for (const shotTexts of collectShotTexts(episode)) {
        if (shotTexts.some((t) => nameRe.test(t))) {
          hit = true;
          shotCount += 1;
        }
      }
      if (collectEpisodeLevelTexts(episode).some((t) => nameRe.test(t))) hit = true;
    }
    if (hit) episodeCount += 1;
  }

  return { episodeCount, shotCount };
}

/**
 * 统计角色被引用的情况
 *
 * @param characterId 角色 id（判定用 character-id="id" 精确匹配；
 *   与装配层 subjectStillUsed 的角色判据同口径——不按名字模糊匹配，
 *   分镜正文常写短名，按名匹配会误杀）
 */
export function countCharacterUsage(
  characterId: string,
  episodes: Episode[] | undefined,
): AssetUsage {
  if (!characterId || !Array.isArray(episodes) || episodes.length === 0) {
    return { ...EMPTY_USAGE };
  }
  const marker = `character-id="${characterId}"`;
  let episodeCount = 0;
  let shotCount = 0;

  for (const episode of episodes) {
    if (!episode) continue;
    // 主体清单命中（当主体用过）
    const inSubjects = (episode.subjects || []).some(
      (s) => s?.kind === 'char' && s?.id === characterId,
    );
    let hit = inSubjects;
    for (const shotTexts of collectShotTexts(episode)) {
      if (shotTexts.some((t) => t.includes(marker))) {
        hit = true;
        shotCount += 1;
      }
    }
    // 片段级文本（首尾帧/简介/videoPrompt）里的命中：算片段引用，不重复计分镜
    if (collectEpisodeLevelTexts(episode).some((t) => t.includes(marker))) hit = true;
    if (hit) episodeCount += 1;
  }

  return { episodeCount, shotCount };
}

/**
 * 生成一句人类可读的引用提示（无引用时返回空串）
 */
export function describeAssetUsage(label: string, usage: AssetUsage): string {
  if (!usage || usage.episodeCount === 0) return '';
  const parts = [`${usage.episodeCount} 个片段`];
  if (usage.shotCount > 0) parts.push(`${usage.shotCount} 个分镜`);
  return `${label}正被 ${parts.join('、')} 引用，删除后这些引用将失效（相关画面元素会缺失）。`;
}
