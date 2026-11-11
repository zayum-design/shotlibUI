/**
 * pilot/video/derive.ts — 片段衍生（复刻 creator workflowStore.episode.derive.ts）
 *
 * 两个动作（与 PC 版逐行同口径，适配 pilot 的 zustand store / 落库通道）：
 *  1. pilotDeriveEpisodeFromVideo — 从已生成视频的片段一键衍生：截尾帧 → 建 isDerived 衍生场景
 *     → 在源片段后插入 5s 衍生片段（isDerivative + derivativeRefMode='first_frame' + firstFrame 三字段）。
 *  2. pilotPrepareDerivativeFirstFrame — 衍生片段生成前置：截上一片段视频尾帧注入当前片段
 *     firstFrame 三字段（幂等：assetId+URL 双齐全且截帧来源 URL 未变才跳过）。
 *
 * 关键陷阱（来源 PC 版踩坑记录，勿删）：
 *  - 衍生片段 index 必须取 episodes.length 唯一大值，防后端 syncScenesFromEpisodeData 按 index
 *    匹配 scene 时互相覆盖、衍生片段丢失；
 *  - 幂等检查必须 assetId+URL+来源视频 URL 三齐全——只凭 assetId 会死锁（URL 不落库靠 resolve 还原，
 *    资产行缺失时永远无法自愈）；上一视频重出后来源 URL 变化必须重截，否则旧尾帧锚定新画面（静默错位）；
 *  - 禁止在 prompt 里插「首帧使用片段N视频尾帧参照图片1」类文字（会作为无效图号提交给模型）；
 *  - 'video' 参考方式由装配侧提交上一视频（derivativePrevVideoUrl → referenceVideos[0]），此处不涉及。
 */

import { usePilotStore } from '../persistence/projectStore';
import { captureFrameApi } from '../api/videoApi';
import type { Episode, Scene } from '../contracts/types';
import { getEpisodeVideoUrl } from '../utils/episodeVideo';

/** 可见片段列表（与 PC getPrevVisibleEpisode/prepareDerivativeFirstFrame 同口径） */
function visibleEpisodes(): Episode[] {
  return usePilotStore.getState().episodes.filter((e) => !e.deleted);
}

/** 后端截帧 + 上传素材库；失败返回 null（错误信息走 console，由调用方提示） */
async function captureFrame(videoUrl: string, projectId: string, timestamp?: number) {
  try {
    const res = await captureFrameApi(videoUrl, projectId, timestamp);
    const data = res.data as { assetId?: string; url?: string } | undefined;
    if (!res.success || !data?.assetId || !data?.url) {
      console.error('[pilot-derive] 截帧失败:', res.error || res.message || '响应缺少 assetId/url');
      return null;
    }
    return { assetId: data.assetId, url: data.url };
  } catch (e) {
    console.error('[pilot-derive] 截帧异常:', e);
    return null;
  }
}

/** 创建衍生场景并入资产池 + 本集视图（pilot 场景为项目级资产，episode_number=0，saveAssets 统一落库） */
function addDerivedScene(name: string, assetId: string, url: string): Scene {
  const scene: Scene = {
    id: crypto.randomUUID(),
    name,
    description: '片段衍生自动创建',
    location: '',
    timeOfDay: '',
    season: '',
    weather: '',
    imagePrompt: '',
    model: '',
    imageUrls: [url],
    imageAssetIds: [assetId],
    isDerived: true,
    isNew: true,
  };
  const st = usePilotStore.getState();
  st.setOption('scenes', [...st.scenes, scene]);
  st.setOption('assetPool', { ...st.assetPool, scenes: [...st.assetPool.scenes, scene] });
  return scene;
}

/** 按 id 在 episodes 全量数组中打补丁（可见/衍生定位一律先算 visible 再回全量数组找 id） */
function patchEpisodeFields(episodeId: string, patch: Partial<Episode>) {
  const st = usePilotStore.getState();
  st.setOption('episodes', st.episodes.map((e) => (e.id === episodeId ? { ...e, ...patch } : e)));
}

/**
 * 衍生片段生成前置：截上一片段视频尾帧并记录到当前片段 firstFrame 三字段（幂等）。
 * 捕获成功即权威落库（衍生场景 assets/bulk 全池 + 片段字段分集数据）；落库失败不阻断
 * （生成前的幂等检查会自愈重截）。返回 false 时调用方必须中止该片段生成（衍生链断）。
 */
export async function pilotPrepareDerivativeFirstFrame(episodeId: string): Promise<boolean> {
  const s = usePilotStore.getState();
  const visible = visibleEpisodes();
  const idx = visible.findIndex((e) => e.id === episodeId);
  const ep = visible[idx];
  if (!ep || idx <= 0) {
    console.warn('[pilot-derive] 衍生前置拒绝：片段不存在或为第一个片段', episodeId);
    return false;
  }
  const prevEp = visible[idx - 1];
  const videoUrl = getEpisodeVideoUrl(prevEp);
  if (!videoUrl || !s.projectId) {
    console.warn('[pilot-derive] 衍生前置拒绝：上一片段无已生成视频或项目缺失', {
      episodeId, prevEpisodeId: prevEp.id, prevVideo: videoUrl, projectId: s.projectId,
    });
    return false;
  }
  // 幂等三条件：assetId + URL 双齐全且截帧来源仍是当前上一视频
  if (ep.firstFrameImageAssetId && ep.firstFrameImageUrl && ep.firstFrameSourceVideoUrl === videoUrl) {
    console.log('[pilot-derive] 衍生首帧已就绪且来源未变，跳过截帧:', ep.title);
    return true;
  }
  if (ep.firstFrameImageAssetId && ep.firstFrameImageUrl) {
    console.log('[pilot-derive] 上一视频已重出（源 URL 变化），重新截取尾帧:', {
      episodeId, old: ep.firstFrameSourceVideoUrl, now: videoUrl,
    });
  }
  // 占位错串排查：衍生片段必须截紧邻上一片段的视频，出现更靠前片段视频说明上一片段 videoUrl 被错写
  console.log('[pilot-derive] 截取上一片段尾帧:', {
    episode: ep.title, prevEpisode: prevEp.title, prevVideo: videoUrl,
  });
  const captured = await captureFrame(videoUrl, s.projectId);
  if (!captured) return false;
  // 衍生场景命名用上一片段编号（idx = 上一片段的 1 起序号）
  const scene = addDerivedScene(`片段${idx}视频尾帧 参考场景`, captured.assetId, captured.url);
  patchEpisodeFields(episodeId, {
    firstFrameImageUrl: captured.url,
    firstFrameImageAssetId: captured.assetId,
    firstFrameSourceVideoUrl: videoUrl,
  });
  try {
    await s.saveAssets();
    await s.saveEpisodeData();
  } catch (e) {
    console.warn('[pilot-derive] 衍生首帧落库失败（不阻断，生成前幂等检查会自愈）', e);
  }
  console.log('[pilot-derive] 衍生首帧已准备:', { episodeId, derivedSceneId: scene.id });
  return true;
}

/**
 * 从已生成视频的片段一键衍生：截尾帧 → 建衍生场景 → 在源片段后插入 5s 衍生片段。
 * 成功返回新片段 id（已权威落库：资产池 + 分集数据），失败返回 null。
 * 衍生片段默认 'first_frame'（尾帧作图1首帧参照，比「参考视频」延长接续更稳定）；
 * 用户可在卡片上切到「参考视频」方式。
 */
export async function pilotDeriveEpisodeFromVideo(episodeId: string): Promise<string | null> {
  const s = usePilotStore.getState();
  const srcEp = s.episodes.find((e) => e.id === episodeId);
  const videoUrl = srcEp ? getEpisodeVideoUrl(srcEp) : '';
  if (!srcEp || !videoUrl || !s.projectId) {
    console.warn('[pilot-derive] 一键衍生拒绝：源片段无已生成视频或项目缺失', { episodeId });
    return null;
  }
  const visible = visibleEpisodes();
  const x = visible.findIndex((e) => e.id === episodeId) + 1; // 源片段编号（1 起）
  console.log('[pilot-derive] 一键衍生:', { srcEpisodeId: episodeId, srcIndex: x });
  const captured = await captureFrame(videoUrl, s.projectId);
  if (!captured) return null;

  const derivedScene = addDerivedScene(`片段${x}视频尾帧 参考场景`, captured.assetId, captured.url);

  const newEpisode: Episode = {
    id: crypto.randomUUID(),
    title: `片段${x}衍生`,
    description: '',
    videoPrompt: '',
    model: srcEp.model,
    videoGenerationMode: 'reference_image',
    videoDuration: 5,
    videoResolution: srcEp.videoResolution ?? '480p',
    shots: [
      {
        id: crypto.randomUUID(),
        duration: 5,
        cameraMovements: [],
        shotType: 'medium',
        cameraAngle: 'eye_level',
        lighting: 'natural',
        mood: 'bright',
        prompt: '延续上一片段的剧情与画面风格。',
        rawPrompt: '延续上一片段的剧情与画面风格。',
      },
    ],
    isDerivative: true,
    firstFrameImageUrl: captured.url,
    firstFrameImageAssetId: captured.assetId,
    firstFrameSourceVideoUrl: videoUrl,
    derivativeRefMode: 'first_frame',
    // 唯一大 index：防后端 syncScenesFromEpisodeData 按 index 匹配 scene 互相覆盖
    index: s.episodes.length,
  };

  // 插入源片段之后（数组顺序 = 可见顺序）
  const st = usePilotStore.getState();
  const arr = st.episodes.slice();
  const pos = arr.findIndex((e) => e.id === episodeId);
  arr.splice(pos + 1, 0, newEpisode);
  st.setOption('episodes', arr);

  // 权威落库：资产池全量（含衍生场景，差量软删语义必须全池）+ 分集数据（新片段数组）
  await st.saveAssets();
  await st.saveEpisodeData();
  console.log('[pilot-derive] 衍生片段已插入:', { newEpisodeId: newEpisode.id, afterPos: pos, derivedSceneId: derivedScene.id });
  return newEpisode.id;
}
