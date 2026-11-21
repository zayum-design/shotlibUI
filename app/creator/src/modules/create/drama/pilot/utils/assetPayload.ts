/**
 * pilot 片段分解的资产载荷口径（2026-11-15）
 *
 * ⚠️ 为什么需要这一层（真实故障，不是洁癖）：
 * 后端 `POST /api/creator/episode/generate` 的请求体是**强类型 DTO**
 * （`CharacterInfoDto` / `SceneInfoDto` / `PropInfoDto`），且全局 ValidationPipe 是
 * `whitelist: true + forbidNonWhitelisted: true`
 * ⇒ **多传任何一个未声明字段都会整请求 400**。
 *
 * pilot 此前直接把自己 store 里的**完整实体**（gender / imagePrompt / avatarImages /
 * imageAssetIds / model / isNew …）塞进 characters/scenes/props，
 * 实测被后端逐条拒绝（27 个 "property xxx should not exist"）
 * ⇒ **pilot 步骤 11 片段分解必然 400**。
 *
 * 即使绕过校验，形态也不对：DTO 只认 `avatarUrl` / `fullBodyUrl` / `imageUrl`，
 * 传 `avatarImages` / `imageUrls` ⇒ 主体清单里没有任何参考图
 * ⇒ 2026-11-13「主体清单道具丢失、分镜提示词只显示文字」的根因复发。
 *
 * ⇒ 这里**直接复用 creator 的唯一事实源** `buildEpisodeAssetPayloads`
 * （`workflow/utils/episodeAssets.ts`，纯模块无 store 依赖），
 *    不另写一份口径：口径分叉过一次（memory: 前后端信号词表漂移），必须单一来源。
 */
import { buildEpisodeAssetPayloads } from '@/modules/create/drama/workflow/utils/episodeAssets'
import type {
  EpisodeCharacterPayload,
  EpisodePropPayload,
  EpisodeScenePayload,
} from '@/modules/create/drama/workflow/utils/episodeAssets'
import type { Character, Prop, Scene } from '@/modules/create/drama/pilot/contracts/types'

export type { EpisodeCharacterPayload, EpisodeScenePayload, EpisodePropPayload }

/**
 * 构造片段分解请求里的角色/场景/道具清单。
 *
 * 与 creator 同口径：
 * - 角色：`avatarUrl`（选中头像）+ `fullBodyUrl`（多视图），并把形象照**名字**追加进
 *   description（`可用形象照: xxx`）——片段层按名字标注【形象照:xxx】，解析层按名字回绑；
 * - 场景/道具：`imageUrl` 取当前第一张图（道具重生成后按名字重新解析到新图）。
 */
export function buildPilotEpisodeAssetPayloads(
  characters: Character[],
  scenes: Scene[],
  props: Prop[] | undefined,
  episodeNumber?: number,
) {
  // creator 的实现按 creator 的 Character/Scene 类型声明，这里做一次结构对齐
  return buildEpisodeAssetPayloads(
    characters as any,
    scenes as any,
    props as any,
    episodeNumber,
  )
}
