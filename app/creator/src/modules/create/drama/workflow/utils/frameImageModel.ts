/**
 * 首尾帧图片模型解析（单一事实源）
 *
 * 背景（2026-11-20 修复）：
 *   首帧/尾帧的「图片模型」此前**写字段**与**读字段**不是同一个
 *   —— 尾帧下拉框写 `episode.lastFrameModel`，生成时却读 `episode.frameModel`
 *      ⇒ 用户在尾帧下拉框里选的模型**从未生效**；
 *   且下拉框显示值（`imageModels[0].id`）与实际提交值（全局 `imageModel`）是两套口径
 *      ⇒ 「下拉显示 A、实际发 B」。
 *   两者叠加的后果：用户选了**图生图**模型，实际提交的却是纯文生图模型
 *      ⇒ 厂商侧按纯文生图处理，**参考图被静默丢弃**（用户侧表现为
 *        「选了图生图，提交给模型时却没有参考图」）。
 *
 * 本模块把「显示值」与「提交值」收敛到同一个函数，UI 与 store 共用，
 * 结构上杜绝「下拉显示 A、实际发 B」。
 *
 * 公共层不含任何厂商知识：只读后端 model.json 下发的 `supports` 能力位。
 */
import {
  canConsumeReferenceImage,
  filterImageModelsByMode,
  type ImageModelLike,
} from '@/shared/utils/imageModelCapability';

/** 首帧 / 尾帧 */
export type FrameImageKind = 'first' | 'last';

/**
 * 片段上与首尾帧图片模型相关的字段
 * （只声明用得到的两个，避免本模块依赖完整 Episode 类型）
 */
export interface FrameImageModelFields {
  /** 首帧图片模型 */
  frameModel?: string;
  /** 尾帧图片模型 */
  lastFrameModel?: string;
}

/**
 * 解析首帧/尾帧「实际生效」的图片模型 id。
 *
 * 候选顺序：
 *   首帧 = `episode.frameModel` → 全局 `imageModel` → 模型列表首个
 *   尾帧 = `episode.lastFrameModel` → `episode.frameModel`（尾帧未单独设置时跟随首帧）
 *          → 全局 `imageModel` → 模型列表首个
 *
 * **能力口径：图生图（能消费参考图）**（2026-11-20 修正）
 *   首尾帧的画面必须与视频一致（参考角色形象照/场景图），纯文生图模型做不到 ——
 *   实测：首帧用图生图模型（5 张参考图全进工作流），尾帧用纯文生图模型
 *   （工作流里连参考图槽位都没有，图根本没传），两帧画面对不上。
 *   ⇒ 候选值必须是**能消费参考图**的模型；存量/失效的纯文生图值自动回退到图生图分组
 *   （与形象照/多视图下拉框同款能力分流，见 updates/2026-11-17-图片生成下拉框按能力位分流）。
 *   无任何图生图模型时退回全量列表（宁可显示全量也不让下拉框空掉）。
 *
 * 另：候选值必须**在模型列表内**才生效（列表为空 = 未就绪，按已知值走），
 * 保证「下拉框里显示的」与「发给后端的」永远是同一个模型 id。
 */
export function resolveFrameImageModel(
  models: ImageModelLike[] | undefined | null,
  kind: FrameImageKind,
  episode: FrameImageModelFields | undefined | null,
  globalImageModel?: string,
): string {
  const list = models || [];
  const allowed = filterImageModelsByMode(list, 'image2image');
  const candidates: (string | undefined)[] =
    kind === 'last'
      ? [episode?.lastFrameModel, episode?.frameModel, globalImageModel]
      : [episode?.frameModel, globalImageModel];

  for (const candidate of candidates) {
    if (!candidate) continue;
    // 模型列表未就绪（加载中/为空）→ 先按已知值走，列表就绪后再校正
    if (list.length === 0) return candidate;
    if (allowed.some((m) => m.id === candidate)) return candidate;
  }
  // 候选都不是图生图模型（多半是存量数据选了纯文生图）→ 回退到图生图分组首个
  return (
    allowed.find((m) => !m.disabled)?.id ||
    allowed[0]?.id ||
    list[0]?.id ||
    ''
  );
}

/**
 * 首尾帧可用的图片模型列表（**图生图口径**）。
 *
 * 下拉框候选项与 store 提交值必须同口径：只列能消费参考图的模型，
 * 避免「下拉框里选了纯文生图 → 参考图根本没传」的静默降级。
 * 无任何图生图模型时回退全量列表（与 filterImageModelsByMode 一致）。
 */
export function filterFrameImageModels<T extends ImageModelLike>(
  models: T[] | undefined | null,
): T[] {
  return filterImageModelsByMode(models, 'image2image');
}

/**
 * 该模型是否**只能**以图生图（不支持纯文生图）。
 *
 * 这类模型没有参考图就无法工作（工作流强制要求参考图，
 * 如 Qwen-Image-Edit / MiniMax-H3-Image 以图编辑）——
 * 参考图为空时必须明确拦下，否则要么后端 400，要么出一张与参考无关的图。
 */
export function isImageToImageOnly(
  model: ImageModelLike | undefined | null,
): boolean {
  if (!model) return false;
  if (model.supports?.text_to_image !== false) return false;
  return canConsumeReferenceImage(model);
}
