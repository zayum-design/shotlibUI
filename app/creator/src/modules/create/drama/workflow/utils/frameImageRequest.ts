/**
 * 首帧/尾帧图片生成请求装配（提示词 + 参考图）
 *
 * 复用**全能参考视频路径**（`buildUniversalReferenceRequest`）的装配结果：
 *   - 参考图数组（角色头像 + 形象照/多视图 + 场景图 + 道具图 + 分镜附件图）——与视频路径逐张相同；
 *   - 前置提示词（主体锁定行：面部锁定/装束锁定/场景参考/道具参考 + [图N] 绑定）——与视频路径逐字相同；
 *   - 正文只留主体名（与视频正文同一条处理链）。
 *
 * ⇒ 首帧/尾帧与视频第 1 镜共用同一批参考图与同一套锁定语义，
 *   提示词里的 [图N] 与提交的参考图下标一一对应。
 *
 * 为什么不自己写一套（2026-11-20 修正）：
 *   首尾帧此前用 `parseFramePrompt` 单独收集参考图 —— 只挂形象照/多视图（没有头像）、
 *   提示词把 [图片N] 内联在正文里、没有任何锁定语义 ⇒ 首帧与视频天然对不上。
 */
import type { Character, Episode, ModelConfig, Scene } from '@/shared/types';
import { buildUniversalReferenceRequest } from '../stores/workflowStore.episode.utils';
import { getVideoPromptFormatter } from '../providers/video-prompt-factory';

/** 装配所需的上下文（由调用方从 store 取，函数本身不碰 store） */
export interface FrameImageRequestContext {
  /** 已按分集过滤的角色（形象照按分集隔离） */
  characters: Character[];
  /** 未过滤的原始角色（形象照覆盖解析兜底） */
  rawCharacters: Character[];
  scenes: Scene[];
  /** 道具清单（【道具:名】→ 参考图） */
  props?: { id: string; name: string; imageUrls?: string[]; resolvedImageUrls?: string[] }[];
  /** 视频模型清单（复用装配时要用于合规判定与 formatter，图片链路两者都关闭） */
  videoModels: ModelConfig[];
  currentEpisodeNumber?: number;
  episodeMaxDuration?: number;
}

/**
 * 装配首帧/尾帧的图片提示词与参考图。
 *
 * @param kind 'first' = 首帧，'last' = 尾帧
 */
export function buildFrameImageRequest(
  episode: Episode,
  kind: 'first' | 'last',
  ctx: FrameImageRequestContext,
): { prompt: string; referenceImageUrls: string[] } {
  const bodyText =
    kind === 'first' ? episode.firstFramePrompt : episode.lastFramePrompt;
  const refData = buildUniversalReferenceRequest(
    episode,
    ctx.characters,
    ctx.scenes,
    ctx.videoModels,
    getVideoPromptFormatter,
    undefined, // assetIdMap：图片链路不做合规 asset:// 替换
    ctx.rawCharacters,
    ctx.episodeMaxDuration || 15,
    ctx.props,
    '', // derivativePrevVideoUrl：图片链路无视频参考
    ctx.currentEpisodeNumber ?? 1,
    undefined, // styleHints：图片链路的风格走 globalPrompt（后端前置），不重复注入
    true, // silent：装配日志不刷屏
    {
      bodyText: bodyText || '',
      disableCompliance: true,
      disableVoiceRefs: true,
    },
  );
  return {
    prompt: [refData.subjectPrefix, refData.body].filter(Boolean).join('\n\n'),
    referenceImageUrls: refData.referenceImages,
  };
}
