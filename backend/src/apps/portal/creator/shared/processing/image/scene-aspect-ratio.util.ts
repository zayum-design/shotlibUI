/**
 * 场景图片画面比例配置
 *
 * 由后端环境变量 CREATOR_SCENE_IMAGE_ASPECT_RATIO 统一控制场景图（promptType==='scene'）
 * 的生成尺寸与前端显示比例：
 * - 未设置 / 为空 / 'default'：返回 null，保持调用方原有比例（原行为）
 * - 设为受支持的比例：场景图按该比例生成与显示
 *
 * 显示侧由 /api/creator/models 接口下发该比例，前端据此渲染容器，
 * 保证「生成」与「显示」比例一致。
 *
 * 注：本文件只做 env 字符串解析；aspectRatio→像素/size 的解析在厂商 adapter
 * （transformRequest 的 aspectRatio 模式），不在后端业务层硬编码像素表。
 */

export const SUPPORTED_SCENE_ASPECT_RATIOS = [
  '16:9',
  '9:16',
  '1:1',
  '21:9',
] as const;

export type SceneAspectRatio = (typeof SUPPORTED_SCENE_ASPECT_RATIOS)[number];

/**
 * 解析配置值，返回受支持的比例或 null（保持原行为）
 */
export function resolveSceneAspectRatio(
  raw?: string | null,
): SceneAspectRatio | null {
  const value = raw?.trim();
  if (!value || value.toLowerCase() === 'default') return null;
  return (SUPPORTED_SCENE_ASPECT_RATIOS as readonly string[]).includes(value)
    ? (value as SceneAspectRatio)
    : null;
}
