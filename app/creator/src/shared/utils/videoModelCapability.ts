/**
 * 视频模型能力判定（通用机制，公共层不含任何厂商知识）
 *
 * 后端 `model.json` 变体级 `supports` 里「支持首尾帧生成视频(fl2v)」有两种声明口径：
 *
 *   ① `first_last_frame: true`（单标志）
 *      ComfyUI 系：[ShotLib]H3 首尾帧视频 / [ShotLib]Pika H3 Flex 首尾帧视频
 *   ② `first_frame: true` + `last_frame: true`（双标志）
 *      云厂商系：豆包 Seedance 等
 *
 * 两种口径都表示「该模型支持首尾帧生成视频」，
 * 判定时必须**同时认这两种** —— 只认双标志时，ComfyUI 的两个首尾帧模型会被
 * 首尾帧模式下拉框过滤掉（用户看不到 H3/Pika 的首尾帧模型）。
 */

/** 首尾帧能力位（只声明本文件用到的字段，其余 supports 字段透传） */
export interface VideoModelSupportsLike {
  /** 单标志口径：支持首尾帧生成视频 */
  first_last_frame?: boolean;
  /** 双标志口径：支持首帧输入 */
  first_frame?: boolean;
  /** 双标志口径：支持尾帧输入 */
  last_frame?: boolean;
  [key: string]: unknown;
}

/**
 * 该模型是否支持首帧输入（首帧图 / 首尾帧模式）。
 *
 * 两种能力位口径都认（见文件头注释）：
 *   - `first_last_frame: true`（ComfyUI 系：单标志，覆盖首帧与尾帧）
 *   - `first_frame: true`（云厂商系：双标志之一）
 */
export function supportsFirstFrameVideo(
  supports: VideoModelSupportsLike | undefined | null,
): boolean {
  if (!supports) return false;
  return (
    supports.first_frame === true || supports.first_last_frame === true
  );
}

/**
 * 该模型是否支持尾帧输入（首尾帧模式）。
 *
 * 两种能力位口径都认（见文件头注释）：
 *   - `first_last_frame: true`（ComfyUI 系：单标志，覆盖首帧与尾帧）
 *   - `last_frame: true`（云厂商系：双标志之一）
 */
export function supportsLastFrameVideo(
  supports: VideoModelSupportsLike | undefined | null,
): boolean {
  if (!supports) return false;
  return (
    supports.last_frame === true || supports.first_last_frame === true
  );
}

/**
 * 该模型是否支持首尾帧生成视频（fl2v）。
 *
 * 两种能力位口径都认（见文件头注释）：
 *   - `first_last_frame: true`（单标志，ComfyUI 系）
 *   - `first_frame: true` + `last_frame: true`（双标志，云厂商系）
 */
export function supportsFirstLastFrameVideo(
  supports: VideoModelSupportsLike | undefined | null,
): boolean {
  if (!supports) return false;
  return supportsFirstFrameVideo(supports) && supportsLastFrameVideo(supports);
}
