/**
 * 片段分解的资产载荷口径（2026-11-15 抽成共享模块）
 *
 * ⚠️ 为什么必须过滤字段（真实故障，不是洁癖）：
 * 后端 `POST /api/creator/episode/generate` 的请求体是**强类型 DTO**
 * （`CharacterInfoDto` / `SceneInfoDto` / `PropInfoDto`），且全局 ValidationPipe 是
 * `whitelist: true + forbidNonWhitelisted: true`
 * ⇒ **多传任何一个未声明字段都会整请求 400**（实测报 27 个
 * "characters.0.property xxx should not exist"）。
 *
 * 即使绕过校验，形态也不对：DTO 只认 `avatarUrl` / `fullBodyUrl` / `imageUrl`，
 * 传 `avatarImages` / `imageUrls` ⇒ 主体清单里没有任何参考图
 * ⇒ 2026-11-13「主体清单道具丢失、分镜提示词只显示文字」的根因复发。
 *
 * ⇒ 抽成**纯模块**（不依赖任何 store）：creator（workflow）与 pilot 两端共用同一份口径，
 *    避免像「前后端信号词表漂移」那样的双份实现漂移。
 */
import type { Character, Prop, Scene } from '@/shared/types/index';
import { filterCharacterPortraitsByEpisode } from './workflowUtils';

/** 后端 DTO 认的角色字段 */
export interface EpisodeCharacterPayload {
  id: string;
  name: string;
  description: string;
  age?: string;
  avatarUrl?: string;
  fullBodyUrl?: string;
}

/** 后端 DTO 认的场景字段 */
export interface EpisodeScenePayload {
  id: string;
  name: string;
  description: string;
  imageUrl?: string;
}

/** 后端 DTO 认的道具字段（道具身份是**名字**，URL 只决定「是哪张图」） */
export interface EpisodePropPayload {
  id: string;
  name: string;
  description?: string;
  imageUrl?: string;
}

/**
 * 构建 LLM 资产清单（整集生成与单片段按简介重新生成共用）：
 * 1. 可选 activeIds 过滤（单片段重生成按当前分集 activeCharacterIds/activeSceneIds/activePropIds
 *    收窄清单，避免 LLM 引用其它分集资产；active 为空时回退全量）
 * 2. 按分集过滤形象照，避免引用其他分集的形象照
 * 3. 字段过滤（对齐后端 DTO）+形象照名附加进 description 供 AI 标注
 */
export function buildEpisodeAssetPayloads(
  characters: Character[],
  scenes: Scene[],
  props: Prop[] | undefined,
  episodeNumber: number | undefined,
  activeIds?: { characterIds?: string[]; sceneIds?: string[]; propIds?: string[] },
) {
  const characterSource =
    activeIds?.characterIds?.length
      ? characters.filter((c) => activeIds.characterIds!.includes(c.id))
      : characters;
  const sceneSource =
    activeIds?.sceneIds?.length
      ? scenes.filter((s) => activeIds.sceneIds!.includes(s.id))
      : scenes;
  const propSource =
    activeIds?.propIds?.length
      ? (props || []).filter((p) => activeIds.propIds!.includes(p.id))
      : (props || []);

  // 按分集过滤形象照，避免片段生成时引用其他分集的形象照
  const episodeCharacters = episodeNumber !== undefined
    ? filterCharacterPortraitsByEpisode(characterSource, episodeNumber)
    : characterSource;

  // 过滤字段，只保留后端 DTO 中定义的属性，避免 400 Bad Request
  const filteredCharacters: EpisodeCharacterPayload[] = episodeCharacters.map((c) => {
    // 收集角色的形象照名称，附加到 description 中供 AI 参考；
    // 无形象照的角色回退「多视图」托底照——凡出镜角色必须有照可标，
    // LLM 按清单名标注【形象照:多视图】，解析层按名字回退 multiViewImages
    //
    // ⚠️ 形象照**只认 isPortrait !== false 的条目**（口径与 shared/components/ui/
    // visualPromptEditorUtils.ts 一致）：isPortrait=false 表示「人物多视图」。
    // 多视图一旦落错数组（写进 fullBodyImages），旧口径会把它的名字「人物多视图」
    // 当成可用形象照列进清单 ⇒ 片段层标注【形象照:人物多视图】
    // ⇒ 视频参考图用的是多视图而不是形象照（2026-11-17 实测：穆生/丑狐/刘爷三个角色）。
    // 解析层不动：存量片段提示词里的【形象照:人物多视图】仍能绑到那张图（不丢参考图）。
    const portraitNames = (c.fullBodyImages || [])
      .filter((img: any) => img?.isPortrait !== false && img?.name && img?.imageUrl)
      .map((img: any) => img.name);
    const hasPortrait = portraitNames.length > 0;
    // 多视图托底：正常多视图在 multiViewImages；容错「多视图只落在 fullBodyImages」的存量数据
    const hasMultiView =
      (c.multiViewImages || []).some((img: any) => img?.imageUrl) ||
      (c.fullBodyImages || []).some((img: any) => img?.isPortrait === false && img?.imageUrl);
    if (!hasPortrait && hasMultiView) {
      portraitNames.push('多视图');
    }
    const portraitInfo = portraitNames.length > 0
      ? `\n可用形象照: ${portraitNames.join('、')}${hasPortrait ? '' : '(多视图托底)'}`
      : '';
    return {
      id: c.id,
      name: c.name,
      description: (c.description || '') + portraitInfo,
      // 年龄信息：帮助片段生成区分年龄阶段拆分角色
      age: c.age != null ? String(c.age) : undefined,
      avatarUrl: c.avatarImages?.[c.currentAvatarIndex || 0]?.imageUrl,
      fullBodyUrl: c.multiViewImages?.[0]?.imageUrl,
    };
  });

  const filteredScenes: EpisodeScenePayload[] = sceneSource.map((s) => ({
    id: s.id,
    name: s.name,
    description: s.description,
    imageUrl: s.imageUrls?.[0],
  }));

  // 道具清单：分镜提示词通过【道具:名】标记引用，图片 URL 供参考图关联
  const filteredProps: EpisodePropPayload[] = propSource.map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    imageUrl: p.resolvedImageUrls?.[0] || p.imageUrls?.[0],
  }));

  return { filteredCharacters, filteredScenes, filteredProps };
}
