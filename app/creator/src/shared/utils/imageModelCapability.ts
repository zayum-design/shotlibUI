/**
 * 图片模型能力判定（通用机制，公共层不含任何厂商知识）
 *
 * 后端 `GET /api/creator/models` 按 model.json 变体级字段 `supports` 下发能力位：
 *   - `text_to_image`: 能否纯文生图（无参考图）
 *   - `image_to_image`: 能否消费参考图（图生图编辑）
 *   - `reference_image_max_count`: 可消费参考图数量上限
 *
 * 业务按「生成类型」挑选模型：
 *   - 头像 / 场景 / 道具 = 纯文生图（不消费参考图）
 *   - 形象照 / 多视图     = 图生图编辑（必须消费头像参考图，否则人物一致性丢失）
 *
 * 与后端 characters.service.ts 的 canConsumeReferenceImage 同口径：
 *   能消费参考图 = image_to_image === true || reference_image_max_count >= 1
 */

/** 图片模型能力位（只声明本文件用到的字段，其余 supports 字段透传） */
export interface ImageModelSupports {
  text_to_image?: boolean;
  image_to_image?: boolean;
  reference_image_max_count?: number;
  [key: string]: unknown;
}

/** 下拉框里使用的图片模型最小结构 */
export interface ImageModelLike {
  id: string;
  name?: string;
  supports?: ImageModelSupports;
  disabled?: boolean;
}

/**
 * 该模型能否消费参考图（图生图编辑）。
 *
 * 与后端 canConsumeReferenceImage 完全同口径：
 *   image_to_image === true || Number(reference_image_max_count) >= 1
 *
 * 注意：supports 缺失时返回 false（未知能力不当作可消费），
 * 与后端「读不到 supports 时保守返回 true」不同——前端是筛选展示，
 * 宁可少列也不能让用户选到一个实际会丢参考图的模型。
 */
export function canConsumeReferenceImage(model: ImageModelLike | undefined | null): boolean {
  const supports = model?.supports;
  if (!supports) return false;
  return (
    supports.image_to_image === true ||
    Number(supports.reference_image_max_count) >= 1
  );
}

/**
 * 该模型能否纯文生图（不消费参考图）。
 *
 * 判定口径：supports 存在时取 text_to_image；缺失时回退为 true
 * （能力位未声明的模型按可文生图处理，避免过滤后下拉框空掉）。
 */
export function canTextToImage(model: ImageModelLike | undefined | null): boolean {
  const supports = model?.supports;
  if (!supports) return true;
  return supports.text_to_image !== false;
}

/**
 * 按生成类型过滤图片模型列表。
 *
 * - 'text2image': 文生图（头像 / 场景 / 道具）
 * - 'image2image': 图生图编辑（形象照 / 多视图）
 *
 * 过滤后为空时回退到全部模型（避免极端配置下下拉框无选项可选）。
 */
export function filterImageModelsByMode<
  T extends ImageModelLike,
  M extends 'text2image' | 'image2image',
>(models: T[] | undefined | null, mode: M): T[] {
  const list = models || [];
  const filtered = list.filter((m) =>
    mode === 'image2image' ? canConsumeReferenceImage(m) : canTextToImage(m),
  );
  return filtered.length > 0 ? filtered : list;
}

/**
 * 按生成类型挑选「实际生效」的模型 id。
 *
 * 优先用当前选中值（若它满足该生成类型的能力要求），
 * 否则回退到该类型下的首个可用模型——保证提交给后端的模型
 * 与用户在界面上看到的语义一致（形象照/多视图绝不会被换成丢参考图的模型）。
 */
export function resolveImageModelForMode<
  T extends ImageModelLike,
  M extends 'text2image' | 'image2image',
>(
  models: T[] | undefined | null,
  mode: M,
  currentId?: string,
): string {
  const list = models || [];
  if (list.length === 0) return currentId || '';
  const allowed = filterImageModelsByMode(list, mode);
  const current = allowed.find((m) => m.id === currentId);
  if (current) return current.id;
  const firstUsable = allowed.find((m) => !m.disabled) || allowed[0];
  return firstUsable?.id || currentId || '';
}
