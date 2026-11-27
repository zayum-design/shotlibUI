/**
 * 提示词构建纯函数（契约层）
 *
 * - buildSceneFullPrompt / SCENE_VIEWS：逐行复制自
 *   app/creator/src/modules/create/drama/workflow/api/sceneApi.ts
 * - buildPropFullPrompt / PROP_NUM_IMAGES：逐行复制自
 *   app/creator/src/modules/create/drama/workflow/api/propApi.ts
 * - buildGlobalPrompt：语义复制自
 *   app/creator/src/modules/create/drama/workflow/utils/workflowUtils.ts
 *   的 withStyleGlobalPrompt（调用点见 workflowStore.character.ts:55 附近）
 *
 * pilot 不依赖 creator 的 store，风格 hint 由调用方显式传入。
 */

import type { Era } from './types';

// 场景视角配置（来源：sceneApi.ts 的 SCENE_VIEWS 常量）
export const SCENE_VIEWS = [
  { name: '正面', angle: 'front', description: '正前方视角，展示场景的正面全貌' },
  { name: '左侧', angle: 'left', description: '正左方视角，从场景左侧90度角展示' },
  { name: '右侧', angle: 'right', description: '正右方视角，从场景右侧90度角展示' },
  { name: '背面', angle: 'back', description: '正后方视角，从场景背面180度展示' },
];

/** 道具单次生成的候选图数量（单卡生成与批量生成共用）（来源：propApi.ts 的 PROP_NUM_IMAGES） */
export const PROP_NUM_IMAGES = 1;

/**
 * 构建场景完整提示词：imagePrompt + 画风子分类系统提示词 + 纯场景后缀 + 画风提示词。
 * （来源：sceneApi.ts 的 buildSceneFullPrompt，逐行复制）
 *
 * @param styleSystemPrompt 画风素材子分类系统提示词（场景段：符合年代的建筑/室内装饰/家具），
 *   插在纯场景约束句之前（约束句的"画风仅作参考"是否定画风表现手法，不是否定年代事实）。
 */
export function buildSceneFullPrompt(
  scene: { imagePrompt?: string },
  artStylePromptHint?: string,
  styleSystemPrompt?: string,
): string {
  // 画风置尾（2026-11-14）：画风片段若夹在"画风仅作为整体色调/光影/质感参考"这句
  // 降级说明之前，模型会把画风当"参考"而非渲染方式（3D/2D 不生效）。
  // 置尾后当前画风成为末位权威信号，结构约束句仍在前（不改结构/物体形态）。
  const constraint = `纯场景画面,无人物,无角色,空镜头,环境特写。画风仅作为整体色调/光影/质感参考，不改变场景本身的结构、空间关系与物体形态，严禁出现融化的时钟、漂浮的物体、不可能几何等艺术家标志性符号。高细节密度，材质与光影细节清晰锐利，纹理精细自然`;
  const base = scene.imagePrompt || '';
  const sys = (styleSystemPrompt || '').trim();
  const withSys = sys ? `${base ? `${base},` : ''}${sys},${constraint}` : `${base ? `${base},` : ''}${constraint}`;
  return artStylePromptHint
    ? `${withSys},${artStylePromptHint}`
    : withSys;
}

/**
 * 构建道具完整提示词：imagePrompt + 画风子分类系统提示词 + 纯道具后缀 + 画风提示词。
 * （来源：propApi.ts 的 buildPropFullPrompt，逐行复制）
 *
 * @param styleSystemPrompt 画风素材子分类系统提示词（道具段：符合年代的产物）。
 */
export function buildPropFullPrompt(
  prop: { imagePrompt?: string },
  artStylePromptHint?: string,
  styleSystemPrompt?: string,
): string {
  // 画风置尾（2026-11-14）：同 buildSceneFullPrompt——避免画风被"仅供参考"降级
  const constraint = `纯道具特写,无人物,无人手,简洁纯色背景,产品级打光。画风仅作为整体色调/光影/质感参考，不改变道具本身的结构、功能形态与材质本质，严禁出现融化的时钟、漂浮的物体、不可能几何等艺术家标志性符号`;
  const base = prop.imagePrompt || '';
  const sys = (styleSystemPrompt || '').trim();
  const withSys = sys ? `${base ? `${base},` : ''}${sys},${constraint}` : `${base ? `${base},` : ''}${constraint}`;
  return artStylePromptHint
    ? `${withSys},${artStylePromptHint}`
    : withSys;
}

/**
 * 合成含风格 hint 的全局提示词：era.globalPrompt + subStyleHint + artStylePromptHint。
 * （语义来源：workflowUtils.ts 的 withStyleGlobalPrompt——
 *   base 过滤 'undefined' 开头脏值；hint 逐项 trim 去空；以中文逗号 '，' 连接；
 *   全空时返回 undefined）
 * @param era 故事背景（null 时 base 为空串）
 * @param subStyleHint 子风格 hint（step1 选择）
 * @param artStylePromptHint 画风 hint（step1 选择）
 */
export function buildGlobalPrompt(
  era: Era | null,
  subStyleHint: string,
  artStylePromptHint: string,
): string {
  const globalPrompt = era?.globalPrompt;
  const base = globalPrompt && !String(globalPrompt).startsWith('undefined') ? globalPrompt : '';
  const parts = [subStyleHint, artStylePromptHint]
    .map((h) => (h || '').trim())
    .filter(Boolean);
  const merged = [base, ...parts].filter(Boolean).join('，');
  return merged || '';
}
