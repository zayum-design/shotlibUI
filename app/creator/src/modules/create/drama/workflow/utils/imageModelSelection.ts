/**
 * 图片生成用途 → 模型能力口径（业务规则，公共层不含任何厂商知识）
 *
 * 后端 model.json 变体级 supports 能力位：
 *   - text_to_image: 模型能纯提示词出图（文生图工作流，无参考图输入节点）
 *   - image_to_image / reference_image_max_count: 模型能消费参考图（图生图编辑工作流）
 *
 * 用途与能力的对应关系（依据各生成链路是否消费参考图）：
 *   - 头像 / 场景 / 道具 = 文生图
 *       纯出图，不带参考图。选到「图生图编辑」专用模型会因工作流强制要求
 *       参考图而直接 400（NO_REFERENCE_IMAGE）。
 *   - 形象照 / 全身照(多视图) = 图生图编辑
 *       必须消费「头像」作为参考图保证人物一致性。选到纯文生图模型，
 *       后端会静默裁掉参考图 → 人物与头像对不上。
 *
 * 双能力模型（text_to_image 与 image_to_image 都为 true，如 Nano Banana /
 * Seedream / 千问图 2.0+）两个分组都进，符合「既能文生图也能图生图编辑」的语义。
 */
import {
  resolveImageModelForMode,
  type ImageModelLike,
} from '@/shared/utils/imageModelCapability';

/** 图片生成用途 */
export type ImageGenPurpose = 'avatar' | 'portrait' | 'views' | 'scene' | 'prop';

/** 用途 → 所需模型能力口径 */
export const PURPOSE_CAPABILITY: Record<ImageGenPurpose, 'text2image' | 'image2image'> = {
  avatar: 'text2image',
  portrait: 'image2image',
  views: 'image2image',
  scene: 'text2image',
  prop: 'text2image',
};

/**
 * 解析某生成用途「实际生效」的图片模型 id。
 *
 * 依次尝试候选值（显式传入 → 该用途专属持久化字段 → 通用 model 字段），
 * 候选值若不满足该用途的能力要求则跳过，最终回退到该能力分组下的首个可用模型。
 *
 * 保证「下拉框里选了什么」与「实际提交给后端的是什么」始终是同一口径的模型。
 */
export function resolvePurposeImageModel<T extends ImageModelLike>(
  models: T[] | undefined | null,
  purpose: ImageGenPurpose,
  ...preferredIds: (string | undefined | null)[]
): string {
  const preferred = preferredIds.find((id) => !!id) || undefined;
  return resolveImageModelForMode(models, PURPOSE_CAPABILITY[purpose], preferred);
}
