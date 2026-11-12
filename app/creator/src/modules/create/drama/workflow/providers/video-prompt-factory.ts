import { formatVolcengineVideoPrompt } from './volcengine/video-prompt-formatter';
import type { Character, Scene, Shot } from '@/shared/types/index';

/**
 * 厂商视频提示词格式化器的输入上下文。
 *
 * ⚠️ 公共层只负责「把上下文喂给厂商层」，不硬编码任何厂商行为。
 * 前置提示词（主体锁定行/场景行/道具行）由公共层统一渲染后拼在正文之前，
 * formatter 只负责厂商特有的**正文时间线**形态（如 seedance 的「【分镜时间线】镜头N:」）。
 */
export interface VideoPromptFormatterContext {
  shots: Shot[];
  characters: Character[];
  scenes: Scene[];
  /** 角色 → 面部参考图号 */
  charIdToFaceImageNum: Map<string, number>;
  /** 角色 → 装束参考图号(多视图兜底时用) */
  charIdToCostumeImageNum: Map<string, number>;
  /** 角色 → 音色音频号 */
  charIdToAudioNum: Map<string, number>;
  /** 场景 → 场景参考图号 */
  sceneIdToImageNum: Map<string, number>;
  /** 分镜下标 → 首帧参考图号(用于插「文字首帧为图片N」) */
  shotFirstFrameMap?: Map<number, number>;
  /** 角色 → 形象照图号 */
  charIdToPortraitImageNum?: Map<string, number>;
}

/** 厂商视频提示词格式化器:只产出正文时间线(不含前置提示词) */
export type VideoPromptFormatter = (ctx: VideoPromptFormatterContext) => string;

/**
 * 供应商标识 → 视频提示词格式化器
 * 新增供应商时在此注册即可，无需修改调用方
 */
const FORMATTERS: Record<string, VideoPromptFormatter> = {
  volcengine: formatVolcengineVideoPrompt,
};

/**
 * 根据供应商标识获取对应的视频提示词格式化器
 * @param provider 供应商标识（如 volcengine、aliyun）
 * @returns 格式化器函数，若未注册则返回 undefined
 */
export function getVideoPromptFormatter(
  provider: string,
): VideoPromptFormatter | undefined {
  return FORMATTERS[provider];
}
