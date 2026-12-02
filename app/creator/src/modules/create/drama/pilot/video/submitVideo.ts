/**
 * submitVideo.ts — pilot 版视频提交决策(只做 body 构造,不真正发请求)
 *
 * 复刻自 app/creator workflowStore.episode.video.ts:
 *   - buildEpisodeVideoSubmitRequest reference 分支 (L443-522)
 *   - episodeApi.ts generateEpisodeVideoApi / generateEpisodeVideoWithReferencesApi body 字段
 *     (L466-485 / L532-559)
 *   - api.ts 端点常量 EPISODE_VIDEO / EPISODE_VIDEO_WITH_REFERENCES (L43-46)
 *
 * 裁剪:
 *   - first_last_frame 首尾帧模式不在 pilot M1/M5 复刻范围,只复刻 reference 装配路径。
 *   - replaceUrlWithAssetId 恒等(asset:// 替换在提交层 pilot/video/compliance.ts
 *     自动送审后完成,本模块仍构造公网 URL 提交体)。
 *   - 衍生「视频延长」引导语判定(isDerivativeVideoRefMode)依赖 episode 字段,
 *     由调用方以布尔参数显式传入(对应 creator 的 episode.isDerivative + derivativeRefMode='video')。
 */
import type { UniversalReferenceResult } from '@/modules/create/drama/pilot/contracts/videoAssembly';
import { isDerivativeVideoRefMode } from '@/modules/create/drama/pilot/contracts/videoAssembly';

/** 视频提交计划:mode 决定端点;body 与 creator 实际请求体逐字段对齐 */
export interface VideoSubmitPlan {
  mode: 'video-with-references' | 'video';
  /** /api/creator/episode/:id/video-with-references 或 /video */
  endpoint: string;
  body: Record<string, any>;
}

export interface VideoSubmitOptions {
  /** 视频模型列表(判定 H3 context_ir 衍生尾帧后置拼接等能力用) */
  models: { id: string; supports?: Record<string, boolean> }[];
  episodeNumber: number;
  episodeIndex: number;
  projectId: string;
  /** episode.model */
  episodeModel: string;
  /** episode.videoResolution,默认 '480p' */
  resolution?: string;
  /** episode.videoDuration(creator 首尾帧模式用;reference 模式 duration 取装配结果的 totalDuration) */
  duration?: number;
  /** 项目画幅(creator 的 getCurrentProjectAspectRatio) */
  ratio?: string;
  /** 衍生片段判定字段(creator 直接读 episode):isDerivative + derivativeRefMode */
  isDerivative?: boolean;
  derivativeRefMode?: string;
}

/**
 * 基于装配结果实现提交决策。
 *
 * hasReferences=true → video-with-references,body 含 videoPrompt(=asm.processedPrompt
 * 再注入衍生视频延长引导语)/referenceImageUrls/model(=asm.referenceModel)/ratio/duration/
 * resolution/async/projectId/episodeNumber/episodeIndex/referenceVideos?/referenceAudios?/
 * referenceAudioMap?/derivativeFirstFrames?(仅 H3 context_ir 装配结果非空)。
 * hasReferences=false → 回退纯文生 video,body 含 videoPrompt/model(=episodeModel)/
 * duration/ratio/resolution/async/projectId/episodeNumber/episodeIndex。
 *
 * 来源:workflowStore.episode.video.ts:473-520 + episodeApi.ts:466-559
 */
export function planVideoSubmit(
  episodeId: string,
  asm: UniversalReferenceResult,
  opts: VideoSubmitOptions,
): VideoSubmitPlan {
  const {
    episodeNumber,
    episodeIndex,
    projectId,
    episodeModel,
    models,
  } = opts;
  const resolution = opts.resolution ?? '480p';
  const ratio = opts.ratio ?? '9:16';
  const namingContext = { episodeNumber, episodeIndex };

  if (!asm.hasReferences) {
    // 零参考回退纯文生(creator L473-481):
    // generateEpisodeVideoApi(episodeId, processedPrompt, episode.model, totalDuration,
    //   undefined, true, TIMEOUT, ratio, resolution, namingContext)
    // body 逐字段:episodeApi.ts:482
    const body: Record<string, any> = {
      videoPrompt: asm.processedPrompt,
      model: episodeModel,
      duration: asm.totalDuration,
      ratio,
      resolution,
      ...namingContext,
      async: true,
      projectId,
    };
    console.log('[pilot-video] 提交决策 mode=video(零参考回退纯文生) ' +
      `episode=${episodeId} duration=${body.duration} model=${body.model} refs=0`);
    return {
      mode: 'video',
      endpoint: `/api/creator/episode/${episodeId}/video`,
      body,
    };
  }

  // 参考装配出口(creator L483-520):
  // referenceImageUrls 已是公网 URL(pilot 的 replaceUrlWithAssetId 恒等,原样提交)
  const referenceImageUrls = asm.referenceImageUrls;
  // 衍生片段(参考视频=视频延长方式):首帧引导语插入【分镜时间线】之前,紧贴镜头内容。
  // 「向后延续」为官方文档要求的时间延长任务关键词。
  // 首帧参考方式无视频1,不注入该引导语(首帧引导由装配侧图1机制承担)
  const derivativeGuidance = isDerivativeVideoRefMode({
    isDerivative: opts.isDerivative,
    derivativeRefMode: opts.derivativeRefMode,
  }) ? '向后延续<Video 1>，画面无缝延续，' : '';
  const finalPrompt = derivativeGuidance
    ? asm.processedPrompt.includes('【分镜时间线】')
      ? asm.processedPrompt.replace('【分镜时间线】', `${derivativeGuidance}\n【分镜时间线】`)
      : `${derivativeGuidance}${asm.processedPrompt}`
    : asm.processedPrompt;

  // 参考媒体扩展字段(与 creator L497-506 同门控):
  // 有参考视频/音频/audioMap/derivativeFirstFrames 才展开 extraParams
  const hasExtraMedia =
    (asm.referenceAudios?.length ?? 0) > 0 ||
    Object.keys(asm.referenceAudioMap ?? {}).length > 0 ||
    (asm.referenceVideos?.length ?? 0) > 0 ||
    (asm.derivativeFirstFrames?.length ?? 0) > 0;
  const extraParams: Record<string, any> = hasExtraMedia
    ? {
        referenceVideos: (asm.referenceVideos?.length ?? 0) > 0 ? asm.referenceVideos : undefined,
        referenceAudios: (asm.referenceAudios?.length ?? 0) > 0 ? asm.referenceAudios : undefined,
        referenceAudioMap: Object.keys(asm.referenceAudioMap ?? {}).length > 0 ? asm.referenceAudioMap : undefined,
        // 衍生尾帧后置拼接(H3 Context-IR 新契约):仅基础态进 IR,尾帧由后端适配器拼接
        derivativeFirstFrames: (asm.derivativeFirstFrames?.length ?? 0) > 0 ? asm.derivativeFirstFrames : undefined,
      }
    : {};

  // body 逐字段对照 generateEpisodeVideoWithReferencesApi(episodeApi.ts:547-557):
  // { videoPrompt, referenceImageUrls, model, ratio, duration, ...extraParams(resolution
  //   + namingContext + referenceVideos?/referenceAudios?/referenceAudioMap?
  //   + derivativeFirstFrames?), async, projectId }
  const body: Record<string, any> = {
    videoPrompt: finalPrompt,
    referenceImageUrls,
    model: asm.referenceModel,
    ratio,
    duration: asm.totalDuration,
    resolution,
    ...namingContext,
    ...extraParams,
    async: true,
    projectId,
  };
  // 清理 undefined 字段,避免 JSON 序列化携带 null 污染后端 DTO 校验
  for (const key of Object.keys(body)) {
    if (body[key] === undefined) delete body[key];
  }

  // 防御:NaN/Infinity 时长不提交(后端按默认处理)
  const rawDur = Number(body.duration);
  if (!Number.isFinite(rawDur) || rawDur <= 0) {
    delete body.duration;
  }

  const targetModelConfig = models.find((m) => m.id === asm.referenceModel);
  console.log('[pilot-video] 提交决策 mode=video-with-references ' +
    `episode=${episodeId} refImages=${referenceImageUrls.length} ` +
    `refAudios=${asm.referenceAudios?.length ?? 0} refVideos=${asm.referenceVideos?.length ?? 0} ` +
    `duration=${body.duration ?? '(default)'} model=${asm.referenceModel} ` +
    `context_ir=${!!targetModelConfig?.supports?.context_ir} derivativeGuidance=${derivativeGuidance || '(none)'}`);

  return {
    mode: 'video-with-references',
    endpoint: `/api/creator/episode/${episodeId}/video-with-references`,
    body,
  };
}
