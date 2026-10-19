/**
 * workflowStore.episode.derive.ts — 片段衍生子 Slice
 *
 * 核心能力：
 * 1. deriveEpisodeFromVideo — 从已生成视频的片段一键衍生：截取视频尾帧上传素材库，
 *    在该片段后插入一个"全能参考生成"片段（含 5s 分镜，以尾帧为首帧参照）。
 * 2. prepareDerivativeFirstFrame — 「衍生片段」开关的生成前置：截取上一片段视频尾帧，
 *    记录到当前片段的 firstFrameImageUrl/AssetId，供下游作为 reference_video 提交。
 */
import type { StoreApi } from 'zustand';
import type { Episode, Shot, Scene } from '@/shared/types/index';
import { apiRequest } from '@/shared/config/api';
import { message } from '../../../../../shared/utils/message';
import type { WorkflowState } from './workflowStore';

type SetFn = StoreApi<WorkflowState>['setState'];
type GetFn = StoreApi<WorkflowState>['getState'];

/** 衍生场景标签内文字/命名用的源片段序号（1 起，按未删除片段列表位置） */
function deriveLabelOf(index: number): string {
  return `片段${index + 1}`;
}

/** 后端截帧 + 上传素材库（后端直接下载视频，无浏览器 CORS 限制；前端跨域截帧不可行） */
async function captureLastFrameAsset(
  videoUrl: string,
  projectId: string,
): Promise<{ assetId: string; url: string } | null> {
  try {
    // 复用项目统一 apiRequest（自动注入 member_token 认证头 + 拼 URL + 解包响应），与其它 API 一致
    const result = await apiRequest<{
      success: boolean;
      data?: { assetId: string; url: string; filename: string };
      message?: string;
    }>('/api/creator/video/capture-last-frame', {
      method: 'POST',
      body: { videoUrl, projectId },
    });
    if (!result?.success || !result.data?.assetId || !result.data?.url) {
      message.error(result?.message || '截取视频尾帧失败');
      return null;
    }
    return { assetId: result.data.assetId, url: result.data.url };
  } catch (e: any) {
    message.error(e?.message || '截取视频尾帧失败，请重试');
    return null;
  }
}

export interface EpisodeDeriveSliceActions {
  /** 从已生成视频的片段衍生新片段（截尾帧→上传→建场景→插片段），成功返回新片段 id，失败返回 null */
  deriveEpisodeFromVideo: (episodeId: string) => Promise<{ newEpisodeId: string } | null>;
  /**
   * 衍生片段生成前置：截上一片段视频尾帧，记录到当前片段 firstFrameImageUrl/AssetId。
   * 幂等：firstFrameImageAssetId 已存在 → 直接返回 true；失败返回 false（调用方应中止生成）。
   */
  prepareDerivativeFirstFrame: (episodeId: string) => Promise<boolean>;
}

export function createEpisodeDeriveSlice(set: SetFn, get: GetFn): EpisodeDeriveSliceActions {
  void set; // 本 slice 只读取与调用其它 action，不直接 set
  return {
    deriveEpisodeFromVideo: async (episodeId: string) => {
      const { episodes, currentProjectId } = get();
      const srcEp = episodes.find((e) => e.id === episodeId);
      const videoUrl = srcEp?.generatedVideoUrl;
      if (!srcEp || !videoUrl) {
        message.warning('该片段还没有已生成的视频');
        return null;
      }

      // 源片段编号（1 起），用于场景/片段命名
      const visible = episodes.filter((e) => !e.deleted);
      const x = visible.findIndex((e) => e.id === episodeId) + 1;

      if (!currentProjectId || currentProjectId === 'default') {
        message.error('项目上下文无效，无法截取尾帧');
        return null;
      }
      const captured = await captureLastFrameAsset(videoUrl, currentProjectId);
      if (!captured) return null;
      const { assetId, url } = captured;

      // 3. 建衍生场景（入库持久化，但场景管理界面过滤 isDerived 不显示）
      const sceneName = `${deriveLabelOf(x - 1)}视频尾帧 参考场景`;
      const derivedScene: Scene = {
        id: crypto.randomUUID(),
        name: sceneName,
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
      get().addScene(derivedScene);

      // 4. 组装新片段（全能参考生成，含 1 个 5s 分镜，首帧=上一个视频尾帧）
      // 不在 prompt 中插入「首帧使用片段N视频尾帧参照图片1」标签/文字：
      // 该文字会作为无效图号被提交给模型，且尾帧图已不再作为参考图提交。
      // 衍生关系仅通过 isDerivative + firstFrameImageUrl/AssetId 标记，由下游识别并提交 reference_video。
      const derivedShot: Shot = {
        id: crypto.randomUUID(),
        duration: 5,
        cameraMovements: [],
        shotType: 'medium',
        cameraAngle: 'eye_level',
        lighting: 'natural',
        mood: 'bright',
        prompt: '延续上一片段的剧情与画面风格。',
        rawPrompt: '延续上一片段的剧情与画面风格。',
      };
      const newEpisode: Episode = {
        id: crypto.randomUUID(),
        title: `${deriveLabelOf(x - 1)}衍生`,
        description: '',
        videoPrompt: '',
        model: srcEp.model,
        videoGenerationMode: 'reference_image',
        videoDuration: 5,
        videoResolution: srcEp.videoResolution ?? '480p',
        shots: [derivedShot],
        // 标记衍生片段：生成时提交上一片段视频作 reference_video（视频延长接续），
        // 并触发 prepareDerivativeFirstFrame 守卫/补入库与合规对话框的入库状态展示。
        isDerivative: true,
        firstFrameImageUrl: url, // 首尾帧模式：首帧直接用上一个视频尾帧
        firstFrameImageAssetId: assetId,
        // 关键：唯一的大 index（= 当前片段数），避免中间插入时与现有片段的 index 冲突
        // 导致后端 syncScenesFromEpisodeData 按 episode_number 匹配 scene 时互相覆盖、衍生片段丢失
        index: get().episodes.length,
      };
      console.log('[deriveEpisodeFromVideo] 创建衍生片段:', {
        srcEpisodeId: episodeId, srcIndex: x, newEpisodeId: newEpisode.id,
        derivedSceneId: derivedScene.id,
        firstFrameImageAssetId: newEpisode.firstFrameImageAssetId,
        firstFrameImageUrl: newEpisode.firstFrameImageUrl,
      });
      get().insertEpisodeAfter(episodeId, newEpisode);

      return { newEpisodeId: newEpisode.id };
    },

    prepareDerivativeFirstFrame: async (episodeId: string) => {
      const { episodes, currentProjectId } = get();
      const visible = episodes.filter((e) => !e.deleted);
      const idx = visible.findIndex((e) => e.id === episodeId);
      const ep = visible[idx];
      if (!ep) return false;
      if (idx <= 0) {
        message.warning('第一个片段没有上一片段可承接，无法使用衍生模式');
        return false;
      }
      const prevEp = visible[idx - 1];
      const videoUrl = prevEp.generatedVideoUrl;
      if (!videoUrl) {
        message.warning('该片段开启了衍生模式，请先生成上一个视频');
        return false;
      }

      // 幂等检查：已截取过尾帧并写入 firstFrameImageAssetId → 直接使用
      if (ep.firstFrameImageAssetId) {
        console.log('[prepareDerivativeFirstFrame] 已存在衍生首帧资产，跳过重复截取:', episodeId);
        return true;
      }
      const shot0 = ep.shots?.[0];
      if (!shot0) {
        message.warning('当前片段没有分镜，无法注入首帧参照');
        return false;
      }
      if (!currentProjectId || currentProjectId === 'default') {
        message.error('项目上下文无效，无法截取尾帧');
        return false;
      }

      // 截上一片段视频尾帧（后端下载视频截尾帧并上传素材库）
      // 占位错串排查:打印截帧源视频——衍生片段必须是紧邻上一片段的视频,此处若出现
      // 更靠前片段的视频,说明上一片段的 generatedVideoUrl 已被错写(根因在前置环节)
      console.log(
        `[prepareDerivativeFirstFrame] 截帧源 episode=${episodeId} title=${ep.title} prevEpisode=${prevEp.id} prevTitle=${prevEp.title} prevVideo=${videoUrl}`,
      );
      const captured = await captureLastFrameAsset(videoUrl, currentProjectId);
      if (!captured) return false;
      const { assetId, url } = captured;

      // 建衍生场景（入库持久化，场景管理界面过滤 isDerived 不显示）
      const label = deriveLabelOf(idx - 1); // 上一片段的编号
      const derivedScene: Scene = {
        id: crypto.randomUUID(),
        name: `${label}视频尾帧 参考场景`,
        description: '衍生片段自动创建',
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
      get().addScene(derivedScene);

      // 不再在 prompt 中插入「首帧使用片段N视频尾帧参照图片1」标签/文字：
      // 该文字会作为无效图号被提交给模型。仅记录 firstFrameImageUrl/AssetId 供下游识别衍生关系。
      get().updateEpisode(episodeId, {
        firstFrameImageUrl: url,
        firstFrameImageAssetId: assetId,
      });
      console.log('[prepareDerivativeFirstFrame] 已准备衍生首帧:', {
        episodeId, prevEpisodeId: prevEp.id, derivedSceneId: derivedScene.id,
      });
      return true;
    },
  };
}
