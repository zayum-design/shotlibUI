/**
 * characterSheet.ts — 角色设定图版式（avatar_expressions）的开关与判定（2026-11-27）
 *
 * 版式：左栏＝参考头像（占左栏高度二分之一）+ 2×2 四格表情（微笑/愤怒/悲伤/惊讶，
 * 各带中文表情名）；右栏＝正面/侧面/背面三个全身视图（脸部透明挖空透出背景）。
 * 由后端 characters.service 在 `sheetLayout=avatar_expressions` 请求下产出。
 *
 * 参考方式（与后端版式同开关）：全能参考/首尾帧对设定图角色只提交 1 张——
 *   面部＝左侧大头像、表情＝左侧四宫格对应情绪、穿着＝右侧三视图，不再单独提交头像
 *   （每角色参考图 2→1，为参考图超过 9 张槽位做准备）。
 *
 * ⚠️ 按图判定，不能只按开关：旧图/上传图/素材库与真人形象照没有左侧头像，
 * 若只看开关就免交头像会丢面部参考。判定绑定资产 ID（`sheetAssetId === assetId`）：
 * 上传/拖拽替换后 assetId 变化 ⇒ 标记自动失效，自动回退「头像+形象照」旧方式。
 *
 * 开关来源（唯一）：**后端 env `CHARACTER_SHEET_REF`**（默认关闭），经
 * `GET /api/creator/character/sheet-ref-enabled` 下发，本模块进程内缓存。
 * 改后端 .env 重启即生效，无需重新构建前端。未拉取到（缓存为空）按关闭处理（旧方式，安全侧）。
 */
import { apiRequest } from '@/shared/config/api';

/** 新版式标识（与后端 dto 的 CHARACTER_SHEET_LAYOUT_AVATAR_EXPRESSIONS 同值） */
export const CHARACTER_SHEET_LAYOUT = 'avatar_expressions' as const;

export type CharacterSheetLayout = typeof CHARACTER_SHEET_LAYOUT;

/** 进程内缓存：null = 尚未拉取过（按关闭处理）；拉取失败落 false（旧方式） */
let cachedSheetRefEnabled: boolean | null = null;
let inflightRefresh: Promise<void> | null = null;

/** 拉取后端开关（GET /api/creator/character/sheet-ref-enabled），失败按关闭处理 */
export async function refreshCharacterSheetFlag(): Promise<void> {
  try {
    const res = await apiRequest<{ success: boolean; data?: { enabled?: boolean } }>(
      '/api/creator/character/sheet-ref-enabled',
      { method: 'GET', timeout: 10000 },
    );
    cachedSheetRefEnabled = !!res?.data?.enabled;
  } catch (e) {
    console.warn('[characterSheet] 拉取设定图开关失败，按关闭处理（旧方式）:', e);
    cachedSheetRefEnabled = false;
  }
}

/**
 * 确保开关已拉取过（未拉取时后台补拉一次，本调用仍按关闭返回）。
 * 装配/生成路径的兜底：正常情况下 WorkflowPage 挂载时已刷新 ⇒ 命中缓存。
 */
function ensureFlagFetched(): void {
  if (cachedSheetRefEnabled === null && !inflightRefresh) {
    inflightRefresh = refreshCharacterSheetFlag().finally(() => {
      inflightRefresh = null;
    });
  }
}

/** 读开关（同步；未拉取到按关闭处理 = 旧方式） */
export function isCharacterSheetRefEnabled(): boolean {
  ensureFlagFetched();
  return cachedSheetRefEnabled === true;
}

/** 生成请求应携带的 sheetLayout（开关关闭 ⇒ undefined ⇒ 后端走经典版式） */
export function characterSheetLayoutRequest(): CharacterSheetLayout | undefined {
  ensureFlagFetched();
  return cachedSheetRefEnabled === true ? CHARACTER_SHEET_LAYOUT : undefined;
}

/**
 * 某张图是否为「可独立作为面部/表情/装束参考」的设定图。
 * 条件：开关开启 && 图有 assetId && 生成时记录的 sheetAssetId 与当前 assetId 一致。
 */
export function isCharacterSheet(
  img?: { assetId?: string; sheetAssetId?: string } | null,
): boolean {
  if (!isCharacterSheetRefEnabled()) return false;
  return !!img?.assetId && !!img.sheetAssetId && img.sheetAssetId === img.assetId;
}

/**
 * 由生成结果打标记：仅当后端回传的实际版式为新版式且有资产 ID 时记录。
 * 以**响应**为准（后端在无参考头像时会回退经典版式，此时请求带了 sheetLayout 也不能标）。
 */
export function sheetAssetIdFromResponse(
  producedSheetLayout: string | undefined | null,
  assetId: string | undefined | null,
): string | undefined {
  if (producedSheetLayout !== CHARACTER_SHEET_LAYOUT) return undefined;
  return assetId ? assetId : undefined;
}

/** 测试注入（临时验证脚本/单测用）：直接写进程内缓存 */
export function setCharacterSheetFlagForTest(enabled: boolean): void {
  cachedSheetRefEnabled = enabled;
}
