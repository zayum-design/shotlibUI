import { createElement, useCallback, useRef, useState } from 'react';
import { Modal } from 'antd';
import {
  useWorkflowStore,
  saveToServer,
  saveEpisodeDataToServer,
  saveScriptToStorage,
  saveProjectAssetsToStorage,
  saveEpisodeDataToStorage,
  cancelDebouncedSave,
} from '@/modules/create/drama/workflow/stores/workflowStore';
import { clearEpisodeDataVersion } from '@/modules/create/drama/workflow/stores/workflowStore.sync.save';
import { purgeVideoTaskEntriesForImport } from '@/modules/create/drama/workflow/stores/workflowStore.episode.video';
import { getEpisodeDataKey, getProjectAssetsKey } from '@/modules/create/drama/workflow/utils/workflowUtils';
import { saveGuard } from '@/modules/create/drama/workflow/utils/workflowSaveGuard';
import { userStorage } from '@/shared/utils/userScopedStorage';
import { remapImportedIds } from '@/modules/create/drama/workflow/utils/importIdRemapUtils';
import { unmarkEpisodeDeleted } from '@/modules/create/drama/workflow/stores/workflowStore.storage';
import {
  importMinimaxH3IrApi,
  type IrExportRow,
  type IrImportRow,
} from '@/modules/create/drama/workflow/api/episodeApi';
import { buildUniversalReferenceRequest } from '@/modules/create/drama/workflow/stores/workflowStore.episode.utils';
import {
  buildActingPrefix,
  withDerivativeGuidance,
  withVideoPromptSuffix,
  withVisualStyleSuffix,
} from '@/modules/create/drama/workflow/stores/workflowStore.episode.utils';
import { isDerivativeVideoRefMode } from '@/modules/create/drama/workflow/stores/workflowStore.episode.video';
import { getVideoPromptFormatter } from '@/modules/create/drama/workflow/providers/video-prompt-factory';
import {
  filterCharacterPortraitsByEpisode,
  getCurrentProjectAspectRatio,
} from '@/modules/create/drama/workflow/utils/workflowUtils';
import { projectSyncApi } from '@/shared/services/projectSync.service';
import {
  extractScriptText,
  detectEpisodeStepOptions,
  filterImportDataBySelection,
  type EpisodeStepOption,
} from '@/modules/create/drama/workflow/utils/importStepUtils';
import { ImportStepSelectModal, type ImportSelection } from '@/modules/create/drama/workflow/components/ImportStepSelectModal';
import {
  ImportProgressModal,
  type ImportProgressState,
  type ImportEpisodeProgress,
} from '@/modules/create/drama/workflow/components/ImportProgressModal';
import { useSearchParams } from 'react-router-dom';
import { message } from '../../../../../shared/utils/message';

/**
 * 清除项目图片资产的 assetId / imageAssetIds
 *
 * 导入通常是跨项目操作，旧的 assetId 指向原项目的 creator_drama_project_assets，
 * 保留会导致新项目中解析到不存在的图片资产。清除后前端会回退到 imageUrl。
 *
 * 例外：**分镜参考附件**（ShotReferenceAsset）的 `assetId` 存的是附件 URL
 * （不是资产行 UUID），剥掉会让附件彻底丢失 —— 只剥它的 `assetKey`（行 UUID）。
 */
function stripProjectImageAssetIds(obj: any): any {
  if (Array.isArray(obj)) {
    return obj.map(stripProjectImageAssetIds);
  }
  if (obj && typeof obj === 'object') {
    const result: any = {};
    for (const [key, value] of Object.entries(obj)) {
      // 剥离图片对象顶层的 assetId（image_asset UUID，指向原项目，需在新项目重建）
      // 但保留 seedance 内部的 assetId（火山合规 assetId，跨项目通用，导入时写入 image_asset.data）
      if (key === 'assetId' || key === 'imageAssetIds') {
        continue;
      }
      // 其余「指向原项目资产行」的字段同样要剥：
      // - firstFrameImageAssetId / lastFrameImageAssetId：片段首尾帧的资产行
      // - referenceImageAssetId：分镜参考图的资产行
      // - generatedVideoAssetId：片段视频的资产行
      // 不剥的话，导入后这些行在旧项目里 → hydrate/合规检查会解析到别的项目的资产。
      if (
        key === 'firstFrameImageAssetId' ||
        key === 'lastFrameImageAssetId' ||
        key === 'referenceImageAssetId' ||
        key === 'generatedVideoAssetId'
      ) {
        continue;
      }
      // 分镜参考附件：assetId 是附件 URL（保留），assetKey 是资产行 UUID（剥离）
      if (key === 'referenceAssets') {
        result[key] = Array.isArray(value)
          ? value.map((a: any) => {
              if (!a || typeof a !== 'object') return a;
              const { assetKey: _dropped, ...rest } = a;
              void _dropped;
              return rest;
            })
          : value;
        continue;
      }
      // seedance 是合规数据对象，内部 assetId 是火山合规 ID，不递归剥离
      if (key === 'seedance') {
        result[key] = value;
      } else {
        result[key] = stripProjectImageAssetIds(value);
      }
    }
    return result;
  }
  return obj;
}

/**
 * 把 projectAssets.scenes / projectAssets.characters 的图片字段（imageUrls、imageUrl、
 * imageAssetIds、avatarImages、multiViewImages、fullBodyImages）按 id 合并到各分集
 * 的 scenes / characters 副本中。
 *
 * 背景：分集 scenes/characters 来自 localStorage 的 getEpisodeAssetsKey 缓存，
 * 场景图生成后只更新了 state.scenes，缓存副本的 imageUrls 可能仍是空数组，
 * 导致导出后 episodesData 中的 scenes 没有图片。projectAssets 取自 state.scenes/
 * state.characters，是最新数据，因此作为合并来源。
 */
function syncEpisodeAssetsFromProject(
  episodesData: Record<number, any>,
  currentEpisodeData: any,
  projectAssets: any,
): void {
  const projectScenes = Array.isArray(projectAssets?.scenes) ? projectAssets.scenes : [];
  const projectCharacters = Array.isArray(projectAssets?.characters) ? projectAssets.characters : [];
  if (projectScenes.length === 0 && projectCharacters.length === 0) return;

  const sceneMap = new Map<string, any>();
  for (const s of projectScenes) {
    if (s && s.id) sceneMap.set(s.id, s);
  }
  const charMap = new Map<string, any>();
  for (const c of projectCharacters) {
    if (c && c.id) charMap.set(c.id, c);
  }

  // 合并单条 scene 的图片字段
  const mergeScene = (scene: any): any => {
    if (!scene || typeof scene !== 'object' || !scene.id) return scene;
    const src = sceneMap.get(scene.id);
    if (!src) return scene;
    const merged = { ...scene };
    // 图片字段以 projectAssets 为准（最新），分集副本只在为空时回填，避免覆盖已有
    if ((!merged.imageUrls || merged.imageUrls.length === 0) && Array.isArray(src.imageUrls)) {
      merged.imageUrls = [...src.imageUrls];
    }
    if ((!merged.imageUrl || merged.imageUrl === '') && src.imageUrl) {
      merged.imageUrl = src.imageUrl;
    }
    if ((!merged.imageAssetIds || merged.imageAssetIds.length === 0) && Array.isArray(src.imageAssetIds)) {
      merged.imageAssetIds = [...src.imageAssetIds];
    }
    return merged;
  };

  // 合并单条 character 的图片字段
  const mergeCharacter = (char: any): any => {
    if (!char || typeof char !== 'object' || !char.id) return char;
    const src = charMap.get(char.id);
    if (!src) return char;
    const merged = { ...char };
    const pickImages = (field: string) => {
      const cur = merged[field];
      if ((!Array.isArray(cur) || cur.length === 0) && Array.isArray(src[field]) && src[field].length > 0) {
        merged[field] = src[field];
      }
    };
    pickImages('avatarImages');
    pickImages('multiViewImages');
    pickImages('fullBodyImages');
    return merged;
  };

  const mergeEpisode = (epData: any) => {
    if (!epData || typeof epData !== 'object') return;
    if (Array.isArray(epData.scenes)) {
      epData.scenes = epData.scenes.map(mergeScene);
    }
    if (Array.isArray(epData.characters)) {
      epData.characters = epData.characters.map(mergeCharacter);
    }
  };

  for (const epData of Object.values(episodesData || {})) {
    mergeEpisode(epData);
  }
  if (currentEpisodeData) {
    mergeEpisode(currentEpisodeData);
  }
}

/**
 * 根据实际数据校准 currentStep，避免有片段但 step 不可点击
 *
 * 导出数据中 currentStep 可能滞后于实际数据（如用户回到 step1 修改后导出），
 * 导入后需根据片段/角色场景数据将 currentStep 推进到合理位置。
 */
function calibrateCurrentStep(
  currentStep: number,
  episodes: any[],
  activeCharacterIds: string[],
  activeSceneIds: string[],
  isSimplifiedMode: boolean,
): number {
  const hasEpisodes = Array.isArray(episodes) && episodes.length > 0;
  const hasActiveCharScene = (activeCharacterIds?.length ?? 0) > 0 || (activeSceneIds?.length ?? 0) > 0;
  const targetForEpisodes = isSimplifiedMode ? 2 : 3;
  const targetForSplit = isSimplifiedMode ? 1 : 2;

  let step = currentStep;
  if (hasEpisodes && step < targetForEpisodes) step = targetForEpisodes;
  else if (hasActiveCharScene && step < targetForSplit) step = targetForSplit;
  return step;
}

interface UseWorkflowImportOptions {
  projectId: string | undefined;
  currentEpisode: number;
  setEpisodeList: (list: number[]) => void;
  setEpisodeIdMap: (map: Record<number, string>) => void;
  setCurrentEpisode: (ep: number) => void;
  saveEpisodeData: (projectId: string, episode: number) => Promise<boolean> | boolean;
  saveProjectEpisodeInfo: (
    projectId: string,
    episodes: number[],
    currentEpisode: number,
    episodeIdMap: Record<number, string>,
  ) => void;
  resetLoadingStates: () => void;
}

/**
 * 导入时为附件执行跨用户转存并补建 image_asset 行。
 *
 * 1. 转存：导入/分享数据中的附件 URL 可能指向原用户/原项目路径
 *    （如 uploads/ai-assets/2/drama/{原项目}/...），先经后端 transfer-assets
 *    复制到当前用户的新项目路径（失败条目保留原 URL，走原建行逻辑兜底）
 * 2. 建行：按（新）imageUrl 在当前项目批量新建 image_asset 行，回填 assetId
 *    到所有引用（master + 各分集副本）；合规数据写入新项目的 image_asset.data.seedance
 *
 * @returns 转存统计（成功数/失败数），供导入完成后向用户提示
 */
async function ensureCharacterImageAssets(
  projectId: string,
  cleanedAssets: any,
  cleanedEpisodesData: Record<number, any>,
  onProgress?: (done: number, total: number) => void,
  extraEpisodeData?: any,
): Promise<{ transferred: number; failed: number }> {
  const summary = { transferred: 0, failed: 0 };
  type Pending = {
    url: string;
    episode_number: number;
    metadata: Record<string, any>;
    complianceData?: Record<string, any>; // 合规数据（seedance 格式）
  };
  const pending: Pending[] = [];
  const urlToRefs = new Map<string, any[]>(); // url -> 引用该 url 的所有 image 对象
  const allSceneHolders: any[] = []; // 所有含 imageUrls 的场景对象（转存后统一替换 URL）

  const visitImage = (img: any, character: any, kind: string, episodeNumber: number) => {
    if (!img || typeof img !== 'object') return;
    const url = img.imageUrl;
    if (!url) return;
    if (!urlToRefs.has(url)) {
      urlToRefs.set(url, []);
      // 收集合规数据：支持新格式（seedance 对象）和旧格式（complianceAssetId/isCompliant）兼容
      let complianceData: Record<string, any> | undefined;
      if (img.seedance) {
        // 新格式：直接使用 seedance 对象
        complianceData = { seedance: img.seedance };
      } else if (img.complianceAssetId || img.isCompliant) {
        // 旧格式兼容：complianceAssetId/isCompliant → seedance 格式
        const seedance: Record<string, any> = {};
        if (img.complianceAssetId) seedance.assetId = img.complianceAssetId;
        if (img.isCompliant !== undefined) seedance.isCompliant = img.isCompliant;
        if (Object.keys(seedance).length > 0) {
          complianceData = { seedance };
        }
      }
      pending.push({
        url,
        episode_number: episodeNumber || 1,
        metadata: {
          characterId: character?.id,
          characterName: character?.name,
          name: img.name ?? '',
          prompt: img.prompt ?? '',
          kind,
        },
        complianceData,
      });
    }
    urlToRefs.get(url)!.push(img);
  };

  const visitCharacter = (character: any, episodeNumber?: number) => {
    if (!character) return;
    const fallbackEp = episodeNumber ?? 1;
    (character.avatarImages || []).forEach((i: any) => visitImage(i, character, 'avatar', fallbackEp));
    (character.multiViewImages || []).forEach((i: any) => visitImage(i, character, 'multiview', fallbackEp));
    (character.fullBodyImages || []).forEach((i: any) =>
      visitImage(i, character, 'fullbody', i?.episodeNumber ?? fallbackEp),
    );
  };

  const visitScenes = (scenes: any) => {
    if (!Array.isArray(scenes)) return;
    for (const scene of scenes) {
      if (scene && typeof scene === 'object' && Array.isArray(scene.imageUrls) && scene.imageUrls.some(Boolean)) {
        allSceneHolders.push(scene);
      }
    }
  };

  if (Array.isArray(cleanedAssets?.characters)) {
    cleanedAssets.characters.forEach((c: any) => visitCharacter(c, 1));
  }
  visitScenes(cleanedAssets?.scenes);

  // 道具图片：imageUrls/imageAssetIds 平行数组（assetId 已剥离）
  const propsWithImages = Array.isArray(cleanedAssets?.props)
    ? cleanedAssets.props.filter(
        (p: any) => p && typeof p === 'object' && Array.isArray(p.imageUrls) && p.imageUrls.filter(Boolean).length > 0,
      )
    : [];

  // 分集数据来源：各分集缓存 + 目标分集的 currentEpisodeData
  // （后者是 episodesData 缺失该集时的回退数据，其角色/场景/片段附件同样要转存）
  const episodeDataList: any[] = [
    ...Object.values(cleanedEpisodesData || {}),
    ...(extraEpisodeData ? [extraEpisodeData] : []),
  ];

  for (const epData of episodeDataList) {
    const ep = epData as any;
    if (Array.isArray(ep?.characters)) {
      ep.characters.forEach((c: any) => visitCharacter(c, ep?.currentEpisode));
    }
    visitScenes(ep?.scenes);
  }

  // 片段首/尾帧图(fl2v 首尾帧视频的参考媒体):此前**不参与转存**,
  // 导入后仍指向旧项目 URL → ①fl2v 片段生成时取到旧项目首尾帧(既有缺陷);
  // ②IR 行签名按旧 URL 算,与生成时的新 URL 不一致 → 行永不命中(审阅发现)。
  // 这里一并纳入转存,并在转存后回写片段的 firstFrameImageUrl/lastFrameImageUrl。
  const frameHolders: Array<{ holder: any; key: string; assetIdKey: string }> = [];
  // 分镜参考图 / 分镜参考附件图:此前**不参与转存** → 导入后仍指向旧项目路径(串图),
  // 且 referenceImageAssetId / referenceAssets[].assetKey 仍指向**旧项目**的
  // image_asset 行(合规检查按该行取状态 → 取到别的项目的资产行)。
  const shotImageHolders: Array<{ holder: any; key: string }> = [];
  const shotRefAssetHolders: Array<{ asset: any }> = [];
  // 分集数据来源：各分集缓存 + 目标分集的 currentEpisodeData
  // （后者是 episodesData 缺失时的回退数据，其片段的附件同样要转存）
  for (const epData of episodeDataList) {
    const ep = epData as any;
    for (const episode of ep?.episodes || []) {
      if (episode?.firstFrameImageUrl) {
        frameHolders.push({ holder: episode, key: 'firstFrameImageUrl', assetIdKey: 'firstFrameImageAssetId' });
      }
      if (episode?.lastFrameImageUrl) {
        frameHolders.push({ holder: episode, key: 'lastFrameImageUrl', assetIdKey: 'lastFrameImageAssetId' });
      }
      for (const shot of episode?.shots || []) {
        if (shot?.referenceImageUrl) shotImageHolders.push({ holder: shot, key: 'referenceImageUrl' });
        for (const a of shot?.referenceAssets || []) {
          // referenceAssets[].assetId 实为附件 URL；assetKey 是 image_asset 行 UUID
          if (a?.type === 'image' && a?.assetId) shotRefAssetHolders.push({ asset: a });
        }
      }
    }
  }

  // 进度统计：转存批次 + 道具图片批次 + 角色图片批次 + 合规数据写入
  let progressDone = 0;
  let progressTotal = 1 + propsWithImages.length + pending.filter((p) => p.complianceData).length;
  const reportProgress = () => {
    if (onProgress && progressTotal > 0) onProgress(progressDone, progressTotal);
  };

  // ===== 跨用户转存：汇总全部附件 URL（角色/道具/场景/首尾帧/分镜参考图），复制到当前用户项目路径 =====
  // sourceUrl -> { url: 新地址, assetId: 新资产ID }
  const transferred = new Map<string, { url: string; assetId: string }>();

  type TransferItem = {
    url: string;
    assetType: string;
    episodeNumber?: number;
    metadata?: Record<string, any>;
  };
  /**
   * 待转存清单：**按 URL 去重**（一个 URL 只转存一次）。
   *
   * 同一个 URL 会被多个持有者引用（项目级角色/场景表 + 各分集副本 + 片段首尾帧 +
   * 分镜参考图），实测一次导入 82 个唯一 URL 展开成 **250 条** → 超过后端 DTO
   * 上限(原 200) → ValidationPipe 直接 400 → **整批附件一条都转存不了**
   * （stable 2026-11-07 07:58 实测：250 条 → 400 → 图片资产零转存）。
   * 去重后：同一张图只下载/上传一次、只在目标项目建一条 image_asset 行，
   * 回写时按 URL 映射应用到所有持有者。
   */
  const transferItems = new Map<string, TransferItem>();
  const addTransferItem = (url: any, item: Omit<TransferItem, 'url'>) => {
    if (typeof url !== 'string' || !url) return;
    // 只提交可下载地址（http(s) 或本站相对路径 /uploads/...）
    if (!/^https?:\/\//i.test(url) && !url.startsWith('/uploads/')) return;
    if (!transferItems.has(url)) transferItems.set(url, { url, ...item });
  };
  for (const p of pending) {
    addTransferItem(p.url, {
      assetType: 'character_image',
      episodeNumber: p.episode_number,
      metadata: p.metadata,
    });
  }
  for (const prop of propsWithImages) {
    ((prop.imageUrls || []) as string[]).filter(Boolean).forEach((u: string) =>
      addTransferItem(u, {
        assetType: 'prop_image',
        episodeNumber: 0,
        metadata: { propId: prop.id, propName: prop.name, kind: 'prop' },
      }),
    );
  }
  for (const scene of allSceneHolders) {
    ((scene.imageUrls || []) as string[]).filter(Boolean).forEach((u: string) =>
      addTransferItem(u, {
        assetType: 'scene_image',
        episodeNumber: 1,
        metadata: { sceneId: scene.id, sceneName: scene.name, kind: 'scene' },
      }),
    );
  }
  // 片段首/尾帧图(fl2v 参考媒体):转存后回写片段字段,
  // 否则导入后仍指向旧项目 URL(既有缺陷 + IR 签名不匹配)
  for (const f of frameHolders) {
    addTransferItem(f.holder?.[f.key], {
      assetType:
        f.key === 'firstFrameImageUrl' ? 'episode_first_frame' : 'episode_last_frame',
      episodeNumber: 0,
      metadata: { episodeTitle: f.holder?.title, kind: 'frame' },
    });
  }
  for (const s of shotImageHolders) {
    addTransferItem(s.holder?.[s.key], {
      assetType: 'shot_reference_image',
      episodeNumber: 0,
      metadata: { kind: 'shot_reference_image' },
    });
  }
  for (const s of shotRefAssetHolders) {
    addTransferItem(s.asset?.assetId, {
      assetType: 'shot_reference_asset',
      episodeNumber: 0,
      metadata: { kind: 'shot_reference_asset', name: s.asset?.name },
    });
  }

  const transferList = Array.from(transferItems.values());
  // 转存失败清单（用于导入完成后的用户提示，避免"静默不转存"）
  const transferFailures: Array<{ url: string; error: string }> = [];
  if (transferList.length > 0) {
    // 分批转存：**按条目数**切批（后端单次上限 500，留足余量）
    const BATCH = 150;
    const transferTotal = Math.ceil(transferList.length / BATCH);
    progressTotal += transferTotal;
    for (let i = 0; i < transferList.length; i += BATCH) {
      const batch = transferList.slice(i, i + BATCH);
      try {
        const res = await projectSyncApi.transferAssets(projectId, {
          projectType: 'drama',
          assets: batch,
        });
        if (res.success && Array.isArray(res.data)) {
          for (const item of res.data) {
            if (item?.url && item?.assetId) {
              transferred.set(item.sourceUrl, { url: item.url, assetId: item.assetId });
            } else if (item?.error) {
              transferFailures.push({ url: item.sourceUrl, error: item.error });
            }
          }
        } else {
          console.warn('[ensureCharacterImageAssets] 转存批次返回异常:', res?.message);
        }
      } catch (e) {
        console.warn('[ensureCharacterImageAssets] 附件转存批次失败，保留原地址兜底:', e);
        for (const item of batch) {
          transferFailures.push({ url: item.url, error: String(e) });
        }
      }
      progressDone += 1;
      reportProgress();
    }
    if (transferred.size > 0) {
      console.log(`[ensureCharacterImageAssets] 已转存 ${transferred.size}/${transferList.length} 个附件到当前用户项目路径`);
    }
    if (transferFailures.length > 0) {
      console.warn(
        `[ensureCharacterImageAssets] ${transferFailures.length} 个附件未能转存(仍指向原项目):`,
        transferFailures.slice(0, 10),
      );
    }
    summary.transferred = transferred.size;
    summary.failed = transferFailures.length;

    // 应用 URL 重写：角色图片（imageUrl + assetId 一并写入）
    for (const [oldUrl, t] of transferred) {
      const imgs = urlToRefs.get(oldUrl);
      if (imgs) {
        imgs.forEach((img) => {
          img.imageUrl = t.url;
          img.assetId = t.assetId;
        });
      }
      // 片段首/尾帧：回写新 URL + 新资产行 ID（fl2v 参考媒体 + IR 签名口径）
      // 资产行 ID 必须一起换新：导入前已剥离旧项目的 assetId，
      // 留着空值会让 hydrate/合规检查拿不到新项目的资产行。
      for (const f of frameHolders) {
        if (f.holder?.[f.key] === oldUrl) {
          f.holder[f.key] = t.url;
          f.holder[f.assetIdKey] = t.assetId;
        }
      }
      // 分镜参考图：回写新 URL + 新 assetId（合规检查按 assetId 取行）
      for (const s of shotImageHolders) {
        if (s.holder?.[s.key] === oldUrl) {
          s.holder[s.key] = t.url;
          s.holder.referenceImageAssetId = t.assetId;
        }
      }
      // 分镜参考附件图：assetId 实为 URL → 换新 URL；assetKey 是资产行 UUID → 换新行
      for (const s of shotRefAssetHolders) {
        if (s.asset?.assetId === oldUrl) {
          s.asset.assetId = t.url;
          s.asset.assetKey = t.assetId;
        }
      }
    }

    // 道具 / 场景：URL 替换 + imageAssetIds **按下标**回填
    // （必须逐下标对齐：同一张图可能被多个道具/场景引用，用 indexOf(新URL) 会错位/漏填）
    // 场景此前只换 URL 不回填 → 转存新建的 image_asset 行成孤儿行，
    // 运行时按 assetId 取火山合规态取不到 → **场景图合规态丢失**。
    const rewriteUrlArrayWithAssetIds = (holder: any) => {
      if (!holder || !Array.isArray(holder.imageUrls)) return;
      const ids: (string | undefined)[] = Array.isArray(holder.imageAssetIds)
        ? [...holder.imageAssetIds]
        : [];
      holder.imageUrls = holder.imageUrls.map((u: string, idx: number) => {
        const t = transferred.get(u);
        if (!t) return u;
        ids[idx] = t.assetId;
        return t.url;
      });
      if (ids.some(Boolean)) holder.imageAssetIds = ids;
    };
    for (const prop of propsWithImages) rewriteUrlArrayWithAssetIds(prop);
    for (const scene of allSceneHolders) rewriteUrlArrayWithAssetIds(scene);

    // 已转存的角色图片不再走 createImageAssets（assetId 已回填）；合规数据写入新 assetId
    const compliancePendingTransferred = pending.filter(
      (p) => transferred.has(p.url) && p.complianceData,
    );
    for (const p of compliancePendingTransferred) {
      const t = transferred.get(p.url)!;
      try {
        await projectSyncApi.patchImageAssetData(projectId, t.assetId, p.complianceData!);
      } catch (e) {
        console.warn(`[ensureCharacterImageAssets] 写入合规数据失败: assetKey=${t.assetId}`, e);
      }
      progressDone += 1;
      reportProgress();
    }

    // 移除已转存条目，剩余（转存失败）走原有建行逻辑兜底
    for (let i = pending.length - 1; i >= 0; i--) {
      if (transferred.has(pending[i].url)) pending.splice(i, 1);
    }
  }

  // ===== 转存失败兜底：按（原/新）URL 重建 image_asset 行 =====
  // 道具：转存成功位的 assetId 已按 imageUrls 下标回填，仅补建 assetId 缺失位的 URL
  for (const prop of propsWithImages) {
    if (!prop || typeof prop !== 'object') continue;
    const allUrls: string[] = (prop.imageUrls || []) as string[];
    const ids: (string | undefined)[] = (prop.imageAssetIds || []) as any[];
    // ⚠ 下标必须与 imageUrls 的**原始下标**对齐：imageUrls 里可能有空位，
    // 过滤掉空位后再用过滤后的下标查/写 imageAssetIds 会整体错位
    // → assetId 挂到别的图上（运行时解析到错误的资产行）。
    const missed = allUrls
      .map((u, idx) => ({ url: u, idx }))
      .filter(({ url, idx }) => !!url && !ids[idx]);
    if (missed.length === 0) continue;
    try {
      const res = await projectSyncApi.createImageAssets(projectId, {
        assets: missed.map(({ url }) => ({
          episode_number: 0,
          asset_type: 'prop_image',
          original_url: url,
          source: 'ai',
          metadata: { propId: prop.id, propName: prop.name, kind: 'prop' },
        })),
      });
      if (res.success && Array.isArray(res.data)) {
        const newIds = res.data.map((created: any) => created?.id).filter(Boolean);
        if (newIds.length === missed.length) {
          // 按缺失位**原始下标**回填
          if (!Array.isArray(prop.imageAssetIds)) prop.imageAssetIds = [];
          missed.forEach(({ idx }, i) => {
            if (newIds[i]) prop.imageAssetIds[idx] = newIds[i];
          });
        }
      }
    } catch (e) {
      console.warn('[ensureCharacterImageAssets] 重建道具图片资产失败:', prop?.name, e);
    }
    progressDone += 1;
    reportProgress();
  }

  if (pending.length === 0) return summary;

  // 角色图片为一次批量创建 + 每条合规数据一次写入，计入进度总数
  try {
    const res = await projectSyncApi.createImageAssets(projectId, {
      assets: pending.map((p) => ({
        episode_number: p.episode_number,
        asset_type: 'character_image',
        original_url: p.url,
        source: 'ai',
        metadata: p.metadata,
      })),
    });
    progressDone += 1;
    reportProgress();
    if (!res.success || !Array.isArray(res.data) || res.data.length === 0) {
      console.warn('[ensureCharacterImageAssets] 创建 image_asset 失败:', res.message);
      return summary;
    }
    // createImageAssets 返回顺序与入参一致；按 original_url 建立映射
    const urlToAssetId = new Map<string, string>();
    res.data.forEach((created: any, idx: number) => {
      const id = created?.id;
      const url = created?.data?.original_url || pending[idx]?.url;
      if (id && url) urlToAssetId.set(url, id);
    });
    for (const [url, imgs] of urlToRefs) {
      const assetId = urlToAssetId.get(url);
      if (!assetId) continue;
      imgs.forEach((img) => {
        img.assetId = assetId;
      });
    }
    console.log(`[ensureCharacterImageAssets] 已创建 ${urlToAssetId.size} 条 image_asset 行`);

    // 写入合规数据到新项目的 image_asset.data.seedance
    // 避免导入后需要重新进行合规检查
    const compliancePending = pending.filter((p) => p.complianceData);
    if (compliancePending.length > 0) {
      let complianceCount = 0;
      for (const p of compliancePending) {
        const assetKey = urlToAssetId.get(p.url);
        if (!assetKey || !p.complianceData) continue;
        try {
          await projectSyncApi.patchImageAssetData(projectId, assetKey, p.complianceData);
          complianceCount++;
        } catch (e) {
          console.warn(`[ensureCharacterImageAssets] 写入合规数据失败: assetKey=${assetKey}`, e);
        }
        progressDone += 1;
        reportProgress();
      }
      if (complianceCount > 0) {
        console.log(`[ensureCharacterImageAssets] 已写入 ${complianceCount} 条合规数据`);
      }
    }
  } catch (e) {
    console.error('[ensureCharacterImageAssets] 异常:', e);
  }
  return summary;
}

/**
 * 导入片段 IR 优化内容（2026-11-06）
 *
 * IR 优化结果存在后端专用表（按**前端片段 id** 索引），导出 JSON 原本不含 IR，
 * 导入后每次生成都要重跑 IR（一次 ¥5-7/片段）。本函数把导出的 IR 行迁到
 * 导入后的新片段 id，并按**导入后的新状态**重算行可用性所需的两项快照：
 * - 参考图 URL 序列（图片已转存 → URL 变 → 签名必变）
 * - 片段提示词（角色/场景 id 已重映射 → prompt 变；反AI后缀由后端权威模板补）
 *
 * 降级：数据不全时以失效态落库并保留产物供查看，不抛错、不阻断导入，
 * 下次生成自动重跑 IR（与原行为一致，只是产物不丢）。
 */
async function importIrRows(
  rawIrData: Record<string, IrExportRow> | undefined,
  shotIdMap: Map<string, string>,
  cleanedEpisodesData: Record<number, any>,
  characters: any[],
  scenes: any[],
  props: any[],
  videoModels: any[],
  currentEpisodeNumber: number | undefined,
  episodeMaxDuration: number,
  styleHints: Array<string | undefined>,
): Promise<void> {
  const entries = Object.entries(rawIrData || {});
  if (entries.length === 0) return;
  try {
    const rows: IrImportRow[] = [];
    for (const [oldShotId, irRow] of entries) {
      const newShotId = shotIdMap.get(oldShotId);
      if (!newShotId || !irRow?.processedPrompt) continue;
      // 按新片段 id 找到该片段（IR 索引的是片段 id，不是分集号）
      // ⚠️ 必须同时记住**该片段所属的分集号**：生成路径的参考装配用
      // 「片段所属分集号」过滤形象照（filterCharacterPortraitsByEpisode 会清空
      // 非本集形象照 URL）→ 用错分集号会算出不同的参考图序列 → 签名必不匹配。
      let shot: any = null;
      let shotEpisodeNumber = 1;
      for (const [epNumStr, epData] of Object.entries(cleanedEpisodesData)) {
        const found = (epData as any)?.episodes?.find((e: any) => e?.id === newShotId);
        if (found) {
          shot = found;
          shotEpisodeNumber = Number(epNumStr) || 1;
          break;
        }
      }
      if (!shot) continue;
      // 片段级参考装配（与视频提交路径同口径）：拿到导入后的新参考图 URL 序列。
      // 装配函数的入参是「片段(episode)」结构：含 shots[]/videoPrompt/model ——
      // 单个片段对象本身即该结构（分集数据里的 episodes[] 元素就是片段）。
      let referenceImageUrls: string[] = [];
      let videoPrompt = '';
      let firstFrameUrl = '';
      let lastFrameUrl = '';
      try {
        // 形象照按**该片段所属分集**过滤（与生成路径同口径）
        const episodeCharacters = filterCharacterPortraitsByEpisode(
          characters,
          shotEpisodeNumber,
        );
        // 场景/道具一律用**项目级**（生成路径字面用的就是项目级 store：
        // episode.video.ts:195 `const { episodes, characters, scenes } = get()` + `get().props`）。
        // 此前用分集级副本，在旧格式导出文件（episodesData[n].scenes 非空且是子集）下
        // 会与生成侧分叉 → 参考图集合不同 → 签名不匹配。
        const epScenes = scenes;
        const epProps = props;
        // ⚠️ 首尾帧(fl2v)片段走**完全独立**的提交分支(生成路径
        // workflowStore.episode.video.ts:435 first_last_frame 分支):
        // 提示词取 firstLastFrameVideoPrompt 并剥离标签,参考媒体只有首/尾帧,
        // **不调** buildUniversalReferenceRequest。统一走通用装配会算出
        // 完全不同的参考图集合与提示词 → 签名/快照必不匹配 → 行永不命中。
        const isFirstLastFrame = shot.videoGenerationMode === 'first_last_frame';
        if (isFirstLastFrame) {
          const rawPrompt = (shot.firstLastFrameVideoPrompt || shot.videoPrompt || '')
            .replace(/@<role\s+character-id="[^"]+">([^<]*)<img[^>]*><\/role>/g, '$1')
            .replace(/@<role\s+character-id="[^"]+">([^<]*)<\/role>/g, '$1')
            .replace(/#<scene\s+scene-id="[^"]+">([^<]*)<img[^>]*><\/scene>/g, '$1')
            .replace(/#<scene\s+scene-id="[^"]+">([^<]*)<\/scene>/g, '$1')
            .replace(/<img[^>]*>/g, '')
            .replace(/\[图\d+\]/g, '')
            .replace(/\s+/g, ' ')
            .trim();
          const actingPrefix = buildActingPrefix(characters, shot);
          videoPrompt = withVisualStyleSuffix(
            withVideoPromptSuffix(`${actingPrefix}\n\n${rawPrompt}`),
            styleHints,
          );
          firstFrameUrl = shot.firstFrameImageUrl || '';
          lastFrameUrl = shot.lastFrameImageUrl || '';
        } else {
          // 衍生片段「参考视频=视频延长」方式：上一片段视频作视频1 参考
          // （生成路径 episode.video.ts:279-280 同口径）——漏传会让
          // 带 !<ref type="video"> 附件的分镜视频编号差 1（生成侧 [视频2] vs 导入侧 [视频1]）
          // → 快照不匹配 → 行不命中。
          // first_frame 方式不提交上一视频（尾帧由请求构建侧作图1收集）。
          const isVideoRefMode =
            !!shot.isDerivative && (shot.derivativeRefMode ?? 'first_frame') === 'video';
          let derivativePrevVideoUrl = '';
          if (isVideoRefMode) {
            // 上一片段定位口径与生成路径一致(getPrevVisibleEpisode):
            // **同一分集内**未删除列表序的前一个 —— 生成侧用的是 get().episodes(当前分集),
            // 故这里必须用该片段所属分集的列表,不能用全项目拼接。
            const epEpisodes = (cleanedEpisodesData[shotEpisodeNumber] as any)?.episodes || [];
            const visible = epEpisodes.filter((e: any) => !e?.deleted);
            const idx = visible.findIndex((e: any) => e?.id === shot.id);
            const prev = idx > 0 ? visible[idx - 1] : undefined;
            derivativePrevVideoUrl = prev?.generatedVideoUrl || '';
          }
          const refData = buildUniversalReferenceRequest(
            shot,
            episodeCharacters,
            epScenes,
            videoModels,
            getVideoPromptFormatter,
            undefined,
            characters,
            episodeMaxDuration,
            epProps,
            derivativePrevVideoUrl,
            shotEpisodeNumber,
            styleHints,
            true,
          );
          referenceImageUrls = refData.referenceImages || [];
          // 衍生片段（参考视频=视频延长方式）注入与生成路径**同款**引导语
          // （生成路径 workflowStore.episode.video.ts:540 用 withDerivativeGuidance）——
          // 漏掉会导致提示词快照与生成时不一致 → 行永不命中缓存。
          const derivativeGuidance = isDerivativeVideoRefMode(shot)
            ? '向后延续<Video 1>，画面无缝延续，'
            : '';
          videoPrompt = withDerivativeGuidance(
            refData.processedPrompt || '',
            derivativeGuidance,
          );
        }
      } catch (e) {
        console.warn('[导入] IR 参考图现算失败(该行将降级):', e);
      }
      rows.push({
        episodeId: newShotId,
        modelVariant: irRow.modelVariant,
        promptSnapshot: irRow.promptSnapshot || '',
        processedPrompt: irRow.processedPrompt,
        // duration 必须与生成时一致(行可用性校验项之一):生成时取
        // refData.totalDuration = min(本片段 shot 时长和, episodeMaxDuration);
        // 导出/导入都不带 episodeMaxDuration → 导入后恒为当前项目默认 15,
        // 故此处按**导入后状态**现算(分集内该片段的 shot 时长和,受 episodeMaxDuration 夹取),
        // 而不是直接搬导出的原值(episodeMaxDuration 不同则必不匹配)。
        duration: (() => {
          const shotSum = Math.round(
            (shot.shots || []).reduce(
              (sum: number, s: any) => sum + (Number(s?.duration) || 0),
              0,
            ),
          );
          if (shotSum > 0) {
            return Math.min(episodeMaxDuration || 15, Math.max(4, shotSum));
          }
          return Number(irRow.duration) || 5;
        })(),
        // 画幅必须按**导入后状态**现算(与生成路径同源),不能搬导出值:
        // 生成侧用的是 getCurrentProjectAspectRatio()(**目标项目**当前画幅),
        // 而导出 JSON 不带 aspectRatio、导入也不设置 → 目标项目沿用自身画幅。
        // 源项目画幅 ≠ 目标项目画幅时(最常见:9:16 项目导入到默认 16:9 项目),
        // 搬导出值 → 画幅不同 → 全部 IR 行判失效 → 每次生成重跑 IR(¥5-7/片段),
        // 整个「导入携带 IR」功能等于没做。
        ratio: getCurrentProjectAspectRatio(),
        imagesSig: irRow.imagesSig,
        irBackend: irRow.irBackend || 'official',
        referenceImageUrls,
        videoPrompt,
        // fl2v(首尾帧)片段：参考媒体是首/尾帧,不是角色/场景参考图
        firstFrameUrl,
        lastFrameUrl,
      });
    }
    if (rows.length === 0) {
      console.log('[导入] 无可迁移的 IR 行');
      return;
    }
    const res = await importMinimaxH3IrApi(rows);
    console.log(
      `[导入] IR 内容导入完成:提交 ${rows.length} 行,后端回报可用 ${res?.data?.imported ?? 0} / 降级 ${res?.data?.degraded ?? 0}`,
    );
  } catch (e) {
    console.warn('[导入] IR 内容导入失败(不影响其余导入):', e);
  }
}

/**
 * 导入数据视频/音频资产转存（修复跨项目导入视频错串的根因）：
 * 此前只转存了角色/道具/场景图片，片段的 generatedVideoUrl / generatedVideos[].url
 * / 分镜参考音频 / 项目级 audioAssets 全部原样保留——仍指向项目A的 OSS 地址与资产行，
 * 项目B保存/流转时同一 URL 被多片段引用即错串。
 *
 * 行为：
 * 1. 收集全部视频/音频 URL，经后端 transfer-assets 转存到当前项目 OSS 路径（新建资产行）
 * 2. 回写：generatedVideoUrl/generatedVideoAssetId、generatedVideos[].url/.assetId、
 *    分镜 referenceAudios/referenceAudioMap、项目级 audioAssets 全部替换为新地址/新 assetId
 * 3. 转存失败的视频字段清空（视频错串危害大，宁可让用户重新生成也不残留旧项目 URL）；
 *    音频失败降级保留原 URL（参考素材，危害低）
 *
 * @returns 转存统计（成功数/失败数），供导入完成后向用户提示
 */
async function ensureEpisodeVideoAudioAssets(
  projectId: string,
  cleanedAssets: any,
  cleanedEpisodesData: Record<number, any>,
  onProgress?: (done: number, total: number) => void,
  extraEpisodeData?: any,
): Promise<{ transferred: number; failed: number; clearedVideos: number }> {
  const summary = { transferred: 0, failed: 0, clearedVideos: 0 };
  // 因转存失败而被清空视频的**片段数**（按片段 id 去重）：
  // 同一批片段可能被访问两次（episodesData[当前集] 与 currentEpisodeData 是同一份），
  // 直接累加会把提示数字翻倍（实测 92 = 80 + 12）。
  const clearedVideoIds = new Set<string>();
  // 收集所有视频/音频 URL（sourceUrl -> 转存请求元数据）
  type VideoAudioItem = { url: string; assetType: string; episodeNumber?: number; metadata?: Record<string, any> };
  const toTransfer = new Map<string, VideoAudioItem>();
  const add = (url: any, assetType: string, episodeNumber?: number, metadata?: Record<string, any>) => {
    if (typeof url !== 'string' || !url || !/^https?:\/\//.test(url)) return;
    if (!toTransfer.has(url)) toTransfer.set(url, { url, assetType, episodeNumber, metadata });
  };

  const visitEpisodeVideos = (ep: any, episodeNumber?: number) => {
    if (!ep || typeof ep !== 'object') return;
    add(ep.generatedVideoUrl, 'episode_video', episodeNumber, { episodeId: ep.id, title: ep.title, kind: 'current' });
    if (Array.isArray(ep.generatedVideos)) {
      ep.generatedVideos.forEach((v: any) => add(v?.url, 'episode_video', episodeNumber, { episodeId: ep.id, title: ep.title, kind: 'history' }));
    }
    // 衍生片段首帧的来源视频（上一片段视频）：不转存则仍指向旧项目视频
    add(ep.firstFrameSourceVideoUrl, 'derivative_source_video', episodeNumber, { episodeId: ep.id, kind: 'derivative_source' });
    // 分镜参考音频 + 参考附件（视频/音频）
    if (Array.isArray(ep.shots)) {
      for (const shot of ep.shots) {
        (shot?.referenceAudios || []).forEach((u: string) => add(u, 'reference_audio', episodeNumber, { kind: 'reference_audio' }));
        if (shot?.referenceAudioMap && typeof shot.referenceAudioMap === 'object') {
          Object.values(shot.referenceAudioMap).forEach((u) => add(u, 'reference_audio', episodeNumber, { kind: 'reference_audio' }));
        }
        for (const a of shot?.referenceAssets || []) {
          if (a?.type === 'video' || a?.type === 'audio') {
            add(a?.assetId, a.type === 'video' ? 'shot_reference_video' : 'shot_reference_audio', episodeNumber, { kind: 'shot_reference_asset' });
          }
        }
      }
    }
  };

  // 遍历所有分集的片段
  for (const [epNum, epData] of Object.entries(cleanedEpisodesData || {})) {
    const ep = epData as any;
    const n = Number(epNum) || undefined;
    if (Array.isArray(ep?.episodes)) ep.episodes.forEach((e: any) => visitEpisodeVideos(e, n));
    // 分集级参考音频（部分版本存在）
    (ep?.referenceAudios || []).forEach((u: string) => add(u, 'reference_audio', n, { kind: 'reference_audio' }));
  }
  // 目标分集的 currentEpisodeData（episodesData 缺该集时的回退数据）
  if (Array.isArray(extraEpisodeData?.episodes)) {
    extraEpisodeData.episodes.forEach((e: any) => visitEpisodeVideos(e, cleanedAssets?.currentEpisode));
  }
  // currentEpisodeData（部分数据结构单独存在）
  if (Array.isArray(cleanedAssets?.currentEpisodeData?.episodes)) {
    cleanedAssets.currentEpisodeData.episodes.forEach((e: any) => visitEpisodeVideos(e, cleanedAssets.currentEpisode));
  }
  // 项目级音频资产
  if (Array.isArray(cleanedAssets?.audioAssets)) {
    cleanedAssets.audioAssets.forEach((a: any) => add(a?.url, 'audio_asset', 0, { audioId: a?.id, name: a?.name, kind: 'audio' }));
  }

  const urls = Array.from(toTransfer.keys());
  if (urls.length === 0) return summary;

  console.log(`[ensureEpisodeVideoAudioAssets] 待转存视频/音频: ${urls.length} 个`);

  // 分批转存（沿用图片转存的批次与超时配置）
  const transferred = new Map<string, { url: string; assetId: string }>();
  const transferFailures: Array<{ url: string; error: string }> = [];
  const BATCH = 50; // 视频文件大，批次比图片小
  const batches = Math.ceil(urls.length / BATCH);
  let done = 0;
  for (let i = 0; i < urls.length; i += BATCH) {
    const batch = urls.slice(i, i + BATCH).map((u) => toTransfer.get(u)!);
    try {
      const res = await projectSyncApi.transferAssets(projectId, { projectType: 'drama', assets: batch });
      if (res.success && Array.isArray(res.data)) {
        for (const item of res.data) {
          if (item?.url && item?.assetId) transferred.set(item.sourceUrl, { url: item.url, assetId: item.assetId });
          else if (item?.error) transferFailures.push({ url: item.sourceUrl, error: item.error });
        }
      } else {
        console.warn('[ensureEpisodeVideoAudioAssets] 转存批次返回异常:', res?.message);
        for (const item of batch) transferFailures.push({ url: item.url, error: res?.message || '批量转存失败' });
      }
    } catch (e) {
      console.warn('[ensureEpisodeVideoAudioAssets] 转存批次失败，保留原地址兜底:', e);
      for (const item of batch) transferFailures.push({ url: item.url, error: String(e) });
    }
    done += 1;
    onProgress?.(done, batches);
  }

  if (transferred.size > 0) {
    console.log(`[ensureEpisodeVideoAudioAssets] 已转存 ${transferred.size}/${urls.length} 个视频/音频到新项目`);
  }
  summary.transferred = transferred.size;
  summary.failed = transferFailures.length;

  // 回写：片段视频（命中换新 URL+assetId，未命中清空避免残留旧项目 URL）
  // clearedVideoCount：因转存失败而被清空视频的片段数（导入后需提示用户重新生成）
  const rewriteEpisode = (ep: any) => {
    if (!ep || typeof ep !== 'object') return;
    const cur = ep.generatedVideoUrl;
    if (cur) {
      const t = transferred.get(cur);
      if (t) {
        ep.generatedVideoUrl = t.url;
        ep.generatedVideoAssetId = t.assetId;
      } else {
        // 转存失败/非本平台 URL：清空当前视频（用户重新生成），否则残留旧项目地址错串
        ep.generatedVideoUrl = undefined;
        ep.generatedVideoAssetId = undefined;
        // ★ 必须连带清掉 videoTaskId / videoTaskStatus / videoTaskError（2026-11-15）：
        //   只清视频地址会留下「有任务号、无视频」的片段 —— 加载时会被判定为
        //   「待恢复的生成任务」→ 恢复机制在本机找不到该任务 → 把片段标记为失败
        //   并弹「部分片段的视频任务无法在本机恢复」（用户看到的报错）。
        //   该任务号属于旧项目/旧机器，本就永远恢复不了，正确口径是「视频没带过来，
        //   该片段需重新生成」，与 stripGeneratedVideos 的处理保持一致。
        ep.videoTaskId = undefined;
        ep.videoTaskStatus = undefined;
        ep.videoTaskError = undefined;
        ep.isGenerating = false;
        ep.videoGenerationProgress = 0;
        clearedVideoIds.add(String(ep.id ?? ep.title ?? clearedVideoIds.size));
      }
    }
    if (Array.isArray(ep.generatedVideos)) {
      ep.generatedVideos = ep.generatedVideos
        .map((v: any) => {
          if (!v?.url) return null;
          const t = transferred.get(v.url);
          return t ? { ...v, url: t.url, assetId: t.assetId } : null;
        })
        .filter(Boolean);
    }
    // 衍生片段首帧的来源视频：命中换新 URL，未命中保留原地址（仅用于幂等判定，残留危害低）
    if (ep.firstFrameSourceVideoUrl && transferred.has(ep.firstFrameSourceVideoUrl)) {
      ep.firstFrameSourceVideoUrl = transferred.get(ep.firstFrameSourceVideoUrl)!.url;
    }
    // 分镜参考音频：命中换新 URL，未命中保留原地址（参考素材，降级不阻断）
    if (Array.isArray(ep.shots)) {
      for (const shot of ep.shots) {
        if (Array.isArray(shot?.referenceAudios)) {
          shot.referenceAudios = shot.referenceAudios.map((u: string) => transferred.get(u)?.url || u);
        }
        if (shot?.referenceAudioMap && typeof shot.referenceAudioMap === 'object') {
          for (const k of Object.keys(shot.referenceAudioMap)) {
            const u = shot.referenceAudioMap[k];
            if (transferred.has(u)) shot.referenceAudioMap[k] = transferred.get(u)!.url;
          }
        }
        // 分镜参考附件（视频/音频）：assetId 实为附件 URL → 换新 URL
        for (const a of shot?.referenceAssets || []) {
          if ((a?.type === 'video' || a?.type === 'audio') && a.assetId && transferred.has(a.assetId)) {
            a.assetId = transferred.get(a.assetId)!.url;
          }
        }
      }
    }
  };

  for (const epData of Object.values(cleanedEpisodesData || {})) {
    const ep = epData as any;
    if (Array.isArray(ep?.episodes)) ep.episodes.forEach(rewriteEpisode);
  }
  if (Array.isArray(extraEpisodeData?.episodes)) {
    extraEpisodeData.episodes.forEach(rewriteEpisode);
  }
  if (Array.isArray(cleanedAssets?.currentEpisodeData?.episodes)) {
    cleanedAssets.currentEpisodeData.episodes.forEach(rewriteEpisode);
  }
  // 项目级音频资产：命中换新 URL
  if (Array.isArray(cleanedAssets?.audioAssets)) {
    cleanedAssets.audioAssets = cleanedAssets.audioAssets.map((a: any) =>
      a?.url && transferred.has(a.url) ? { ...a, url: transferred.get(a.url)!.url } : a,
    );
  }
  summary.clearedVideos = clearedVideoIds.size;
  return summary;
}

/**
 * 检测导入数据中的本地相对路径图片地址（形如 ./characters/avatars/… 或 /api/workspace/…）。
 * 这是导出 zip 内 workflow.json 的特征（仅供本地工作流使用）；
 * 导入必须使用保留原始 URL 的 workflow-cloud.json，否则相对路径在浏览器端全部 404。
 */
function containsLocalRelativeImagePaths(data: any): boolean {
  let found = false;
  const visit = (o: any) => {
    if (found || o === null || o === undefined) return;
    if (typeof o === 'string') {
      if (o.startsWith('./') || o.startsWith('/api/workspace/')) found = true;
      return;
    }
    if (Array.isArray(o)) {
      o.forEach(visit);
      return;
    }
    if (typeof o === 'object') {
      Object.values(o).forEach(visit);
    }
  };
  visit(data);
  return found;
}

/**
 * Workflow 数据导入 Hook：负责解析用户上传的 JSON 文件，
 * 同时支持 v2 完整项目格式与旧版平铺格式。
 */
export function useWorkflowImport(options: UseWorkflowImportOptions) {
  const {
    projectId,
    currentEpisode,
    setEpisodeList,
    setEpisodeIdMap,
    setCurrentEpisode,
    saveEpisodeData,
    saveProjectEpisodeInfo,
    resetLoadingStates,
  } = options;

  const fileInputRef = useRef<HTMLInputElement>(null);

  // 待导入数据 + 检测到的各分集步骤选项（弹窗选择分集与每集步骤）
  const [pendingImport, setPendingImport] = useState<{
    data: any;
    episodes: EpisodeStepOption[];
    isLegacy: boolean;
  } | null>(null);

  // 导入进度状态（确认导入后展示）
  const [importProgress, setImportProgress] = useState<ImportProgressState>({
    open: false,
    percent: 0,
    stage: '',
    episodes: [],
    done: false,
  });

  const [, setSearchParams] = useSearchParams();

  /** 实际执行导入：按所选分集/步骤过滤后清空目标项目并写入，全程展示进度 */
  const proceedImport = useCallback(
    async (
      rawData: any,
      selection: ImportSelection,
      videoFlags: Record<number, boolean> = {},
      cleanupOrphanAssets = false,
    ) => {
      if (!projectId) {
        message.error('导入失败：当前项目 ID 为空');
        return;
      }
      const isV2 = rawData.version === 2 && rawData.projectAssets;
      // 目标分集：过滤后的 currentEpisode（原 currentEpisode 未选中时为最小选中分集）
      const selectedNums = Object.keys(selection).map(Number).sort((a, b) => a - b);
      const targetEpisodeNum = isV2
        ? (selectedNums.includes(rawData.currentEpisode) ? rawData.currentEpisode : selectedNums[0]) || 1
        : 1;
      const targetStep = isV2 ? (selection[targetEpisodeNum] ?? 5) : (Object.values(selection)[0] ?? 5);

      // 初始化进度弹窗
      setImportProgress({
        open: true,
        percent: 2,
        stage: '清空项目数据…',
        episodes: selectedNums.map((n) => ({
          episodeNumber: isV2 ? n : 1,
          maxStep: selection[n] ?? 5,
          status: 'pending' as const,
        })),
        done: false,
      });

      // 设置导入锁：导入执行期间阻止项目切换等并发操作
      useWorkflowStore.getState().setIsImporting(true);
      try {
        try {
          await projectSyncApi.clearProjectData(projectId);
        } catch (e) {
          console.error('[导入] 清空项目数据失败:', e);
          message.error('导入失败：清空项目数据失败，请重试');
          setImportProgress((p) => ({ ...p, open: false }));
          return;
        }

        // 关键修复：导入会复用导出文件里的项目/片段 id——旧会话残留的批量视频队列
        // （localStorage 持久化，key 含 projectId）会在导入完成后弹「继续生成」确认，
        // 确认后 runQueue 会对刚导入（已按要求清除视频）的片段重新提交生成，
        // 表现为「导入时选择了不要视频，片段却莫名其妙出现视频」。导入即作废旧队列。
        // 内存中在跑的队列循环一并停止（令牌失效，旧循环下个检查点退出）
        useWorkflowStore.getState().stopBatchVideoQueue();
        try {
          // 登录隔离：与 batchVideoQueue.storageKey 同口径，只清当前用户前缀下的队列
          const queuePrefix = `${userStorage.getUserPrefix()}shotlib:batch-video-queue:${projectId}:`;
          for (let i = localStorage.length - 1; i >= 0; i--) {
            const key = localStorage.key(i);
            if (key && key.startsWith(queuePrefix)) {
              console.warn(`[导入] 清理残留批量视频队列: ${key}`);
              localStorage.removeItem(key);
            }
          }
        } catch { /* localStorage 不可用时忽略 */ }

        // 关键修复②：清除任务抽屉里属于本项目/这些片段的残留 episode-video 条目。
        // 导入复用导出文件的项目/片段 id，而旧会话的任务条目（localStorage 持久化）
        // 会在加载时被 checkPendingVideoTasks 恢复机制接回同 id 片段——恢复会置
        // isGenerating=true + videoTaskId，过期写回守卫被合法绕过，轮询从 ComfyUI
        // history 拿旧任务完成态把视频写回（实测：导入「不载入视频」后片段 1/2 的
        // 视频以「生成完成」姿态出现，服务端无视频，写入者即恢复后的旧轮询）。
        // 注意：必须在 filter/apply 之前清，恢复订阅随时可能触发。
        try {
          const importedEpisodeIds = new Set<string>();
          const collectIds = (epData: any) => {
            for (const e of epData?.episodes || []) {
              if (e?.id) importedEpisodeIds.add(e.id);
            }
          };
          for (const epData of Object.values(rawData?.episodesData || {})) collectIds(epData);
          collectIds(rawData?.currentEpisodeData);
          purgeVideoTaskEntriesForImport(projectId, importedEpisodeIds);
        } catch (e) {
          console.warn('[导入] 清理残留视频任务条目失败（继续导入）:', e);
        }

        // 按所选分集与每集步骤过滤数据
        const data = filterImportDataBySelection(rawData, selection, videoFlags);

        if (isV2) {
          const result = await applyV2ProjectData(data, {
            projectId,
            currentEpisode,
            setEpisodeList,
            setEpisodeIdMap,
            setCurrentEpisode,
            saveProjectEpisodeInfo,
            cleanupOrphanAssets,
            onProgress: (percent, stage) => setImportProgress((p) => ({ ...p, percent, stage: stage ?? p.stage })),
            onEpisodeStatus: (episodeNumber, status) =>
              setImportProgress((p) => ({
                ...p,
                episodes: p.episodes.map((e) => (e.episodeNumber === episodeNumber ? { ...e, status } : e)),
              })),
          });
          if (result === null) {
            // 导入中途中止（项目切换等）：直接结束，不展示完成态
            setImportProgress((p) => ({ ...p, open: false }));
            return;
          }
          const failed = result.failedEpisodes;
          setImportProgress((p) => ({ ...p, percent: 100, done: true, stage: '导入完成' }));
          if (failed.length > 0) {
            message.warning(`导入完成，但第 ${failed.join('、')} 集同步到后端失败，请勿刷新页面并重试导入`);
          } else {
            message.success(`已导入 ${selectedNums.length} 个分集的数据`);
          }
          // 附件转存失败必须显式告知：这些附件仍指向**原项目**的地址，
          // 跨项目共用会串图/串视频（此前完全静默，用户以为已转存到新项目 id）
          if (result.transferFailed > 0) {
            message.warning(
              `有 ${result.transferFailed} 个附件未能转存到当前项目（仍指向原项目地址），可能与原项目串图/串视频，请检查浏览器控制台的 [ensureCharacterImageAssets] 日志`,
            );
          }
          // 片段视频转存失败 → 视频已被清空（该片段需重新生成）。
          // 与上面的「附件仍指向原项目」是两回事，必须分开告知：
          // 混在一起会让用户以为视频还在，实际播放的是 404。
          if ((result.clearedVideos ?? 0) > 0) {
            message.warning(
              `有 ${result.clearedVideos} 个片段的视频未能转存到当前项目（已清空视频地址），这些片段需要重新生成视频；` +
              `请检查浏览器控制台的 [ensureEpisodeVideoAudioAssets] 日志`,
            );
          }
        } else {
          setImportProgress((p) => ({ ...p, percent: 40, stage: '写入当前分集数据…' }));
          applyLegacyData(data, {
            projectId,
            currentEpisode,
            saveEpisodeData,
          });
          setImportProgress((p) => ({ ...p, percent: 100, done: true, stage: '导入完成' }));
          message.success(`已导入前 ${targetStep} 步数据`);
        }

        // 重置加载状态
        resetLoadingStates();

        // 跳转到目标分集所选的步骤（URL step 从 1 开始）
        setSearchParams(
          (prev) => {
            const next = new URLSearchParams(prev);
            next.set('step', String(targetStep));
            return next;
          },
          { replace: true },
        );

        // 完成态停留片刻后关闭进度弹窗
        setTimeout(() => setImportProgress((p) => ({ ...p, open: false })), 1200);
      } finally {
        // 释放导入锁
        useWorkflowStore.getState().setIsImporting(false);
      }
    },
    [projectId, currentEpisode, setEpisodeList, setEpisodeIdMap, setCurrentEpisode, saveEpisodeData, saveProjectEpisodeInfo, resetLoadingStates, setSearchParams],
  );

  /** 分集/步骤选择弹窗确认后：走原有的两次高危确认，再执行导入 */
  const handleStepSelectConfirm = useCallback(
    (
      selection: ImportSelection,
      videoFlags: Record<number, boolean> = {},
      cleanupOrphanAssets = false,
    ) => {
      const pending = pendingImport;
      setPendingImport(null);
      if (!pending) return;
      const rawData = pending.data;
      const epCount = Object.keys(selection).length;
      const maxStep = Math.max(...Object.values(selection));

      Modal.confirm({
        title: '确认导入？',
        content: `⚠️ 高危操作：将清空当前项目的所有分集、片段、角色、场景、剧本、图片、快照和生成任务记录，并替换为导入内容（${epCount} 个分集，各分集导入到所选步骤，最深到第 ${maxStep} 步），删除后无法恢复。${cleanupOrphanAssets ? '\n另将清理本项目路径下已不再被引用的旧附件文件（不影响其它项目）。' : ''}`,
        okText: '继续',
        okButtonProps: { danger: true },
        cancelText: '取消',
        onOk: () => {
          Modal.confirm({
            title: '再次确认导入？',
            content: '这是最后一次确认，清空后数据无法恢复！',
            okText: '确认导入',
            okButtonProps: { danger: true },
            cancelText: '取消',
            // 注意：onOk 不能返回 proceedImport 的 Promise——
            // antd confirm 会等 Promise 完成才关闭弹窗，整个导入期间确认框
            // 会盖在进度弹窗上面。改为立即关闭，导入转后台由进度弹窗展示
            onOk: () => {
              void proceedImport(rawData, selection, videoFlags, cleanupOrphanAssets);
            },
          });
        },
      });
    },
    [pendingImport, proceedImport],
  );

  const handleFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;

      // 导入锁：防止同一标签页内并发导入导致数据混乱
      if (useWorkflowStore.getState().isImporting) {
        message.warning('正在导入中，请稍候');
        return;
      }

      const reader = new FileReader();
      reader.onload = async (event) => {
        // 设置导入锁
        useWorkflowStore.getState().setIsImporting(true);
        try {
          const content = event.target?.result as string;
          const data = JSON.parse(content);

          // 基础验证：检查是否是有效的 workflow 数据
          if (typeof data !== 'object' || data === null) {
            message.error('导入失败：文件格式不正确');
            return;
          }

          // 检查跨模式导入：剧本模式只能导入 workflow 数据
          if (data.category && data.category !== 'workflow') {
            message.error(`导入失败：该文件是${data.category === 'instant' ? '即时创作' : data.category}模式的数据，不能导入到剧本创作中`);
            return;
          }

          // 检查关键字段，确保是 workflow 数据
          const isV2ProjectData = data.version === 2 && data.projectAssets;
          const hasWorkflowData =
            isV2ProjectData ||
            typeof data.script === 'string' ||
            Array.isArray(data.characters) ||
            Array.isArray(data.scenes) ||
            Array.isArray(data.episodes) ||
            typeof data.topic === 'string';

          if (!hasWorkflowData) {
            message.error('导入失败：未识别到有效的工作流数据');
            return;
          }

          // 防呆：拦截导出 zip 内供本地使用的 workflow.json（图片为相对路径），
          // 引导改用 workflow-cloud.json；必须在清空项目数据之前拦截
          if (containsLocalRelativeImagePaths(data)) {
            message.error(
              `导入失败：文件「${file.name}」包含本地相对路径图片地址（如 ./characters/avatars/…），这是导出压缩包内供本地工作流使用的 workflow.json；请改用压缩包里的 workflow-cloud.json 导入`,
            );
            return;
          }

          // 识别各分集已完成的步数（连续，1-5）
          const episodes = detectEpisodeStepOptions(data);
          if (episodes.length === 0) {
            message.error('导入失败：文件中未检测到已完成的步骤数据（无剧本文本）');
            return;
          }

          // 打开分集/步骤选择弹窗：用户选择导入哪些分集、每集导入到第几步
          setPendingImport({ data, episodes, isLegacy: !isV2ProjectData });
        } catch (err) {
          console.error('导入数据失败:', err);
          message.error('导入失败：文件解析错误，请确认是有效的 JSON 文件');
        } finally {
          // 释放导入锁（解析阶段结束，弹窗期间允许用户取消）
          useWorkflowStore.getState().setIsImporting(false);
          // 清空 input，允许重复选择同一文件
          if (fileInputRef.current) {
            fileInputRef.current.value = '';
          }
        }
      };
      reader.onerror = () => {
        message.error('导入失败：文件读取错误');
        // 释放导入锁（文件读取错误时也需要释放）
        useWorkflowStore.getState().setIsImporting(false);
        if (fileInputRef.current) {
          fileInputRef.current.value = '';
        }
      };
      reader.readAsText(file);
    },
    [],
  );

  // 分集/步骤选择弹窗 + 导入进度弹窗（由页面渲染；.ts 文件中用 createElement 避免 JSX 语法）
  const importStepModal = pendingImport
    ? createElement(ImportStepSelectModal, {
        open: true,
        episodes: pendingImport.episodes,
        isLegacy: pendingImport.isLegacy,
        onCancel: () => setPendingImport(null),
        onConfirm: handleStepSelectConfirm,
      })
    : null;

  const importProgressModal = createElement(ImportProgressModal, { state: importProgress });

  return { fileInputRef, handleFileChange, importStepModal, importProgressModal };
}

// ===== v2 完整项目数据处理 =====
/**
 * 导入进度回调契约：
 * - onProgress(percent, stage?)：总体进度（0-100）与阶段描述
 * - onEpisodeStatus(episodeNumber, status)：各分集后端同步状态
 */
async function applyV2ProjectData(
  data: any,
  ctx: {
    projectId: string | undefined;
    currentEpisode: number;
    setEpisodeList: (list: number[]) => void;
    setEpisodeIdMap: (map: Record<number, string>) => void;
    setCurrentEpisode: (ep: number) => void;
    saveProjectEpisodeInfo: (
      projectId: string,
      episodes: number[],
      currentEpisode: number,
      episodeIdMap: Record<number, string>,
    ) => void;
    onProgress?: (percent: number, stage?: string) => void;
    onEpisodeStatus?: (episodeNumber: number, status: ImportEpisodeProgress['status']) => void;
    /** 导入完成后是否清理本项目已废弃的旧资产文件（默认不清理） */
    cleanupOrphanAssets?: boolean;
  },
): Promise<{ failedEpisodes: number[]; transferFailed: number; clearedVideos: number } | null> {
  const {
    projectId, currentEpisode, setEpisodeList, setEpisodeIdMap, setCurrentEpisode,
    saveProjectEpisodeInfo, onProgress, onEpisodeStatus,
    cleanupOrphanAssets = false,
  } = ctx;

  if (!projectId) {
    message.error('导入失败：当前项目 ID 为空');
    return { failedEpisodes: [], transferFailed: 0, clearedVideos: 0 };
  }

  // 捕获导入开始时的项目 ID，用于后续关键操作前校验项目上下文
  // 防止导入过程中用户切换项目导致数据写入错误项目
  const importProjectId = projectId;

  /** 校验当前项目是否与导入时一致，不一致则中止导入 */
  const validateProjectContext = (operation: string): boolean => {
    const currentPid = useWorkflowStore.getState().currentProjectId;
    if (currentPid !== importProjectId) {
      console.warn(`[导入] 项目上下文已变更（导入项目=${importProjectId}，当前项目=${currentPid}），中止操作：${operation}`);
      return false;
    }
    return true;
  };

  // 诊断：订阅 store.episodes 长度变化，捕获导入过程中 episodes 何时被清空
  const __unsubImport = useWorkflowStore.subscribe((state: any, prev: any) => {
    const cur = state.episodes?.length ?? -1;
    const pre = prev.episodes?.length ?? -1;
    if (cur !== pre) {
      console.warn('[导入诊断-SUB] episodes', pre, '→', cur, 'epNum=' + state.currentEpisodeNumber, 'activeChar=' + (state.activeCharacterIds?.length ?? -1));
      try { console.warn(new Error().stack); } catch { /* ignore */ }
    }
  });

  /** 中止导入：释放诊断订阅并返回 null（调用方据此不展示完成态） */
  const abortImport = (): null => {
    __unsubImport();
    return null;
  };

  onProgress?.(8, '解析并重映射数据…');

  const rawAssets = data.projectAssets || {};
  const rawEpisodesData = data.episodesData || {};
  const currentEpisodeData = data.currentEpisodeData || {};

  // ID 重映射（同时重映射 currentEpisodeData，确保回退路径 ID 一致）
  const {
    assets,
    episodesData: remappedEpisodesData,
    episodeIdMap: remappedEpisodeIdMap,
    currentEpisodeData: remappedCurrentEpisodeDataRaw,
    shotIdMap,
  } = remapImportedIds(rawAssets, rawEpisodesData, undefined, currentEpisodeData);

  // 关键修复：导入的数据中 assetId 指向原项目，需清除，避免写入新项目后解析失败
  const cleanedAssets = stripProjectImageAssetIds(assets);
  const cleanedEpisodesData: Record<number, any> = {};
  for (const [epNumStr, epData] of Object.entries(remappedEpisodesData)) {
    cleanedEpisodesData[Number(epNumStr)] = stripProjectImageAssetIds(epData);
  }
  // currentEpisodeData 同样剥离 assetId，保持与分集数据一致的处理
  const remappedCurrentEpisodeData = stripProjectImageAssetIds(remappedCurrentEpisodeDataRaw) || {};

  // 关键修复：导出数据中角色/场景可能重复（projectAssets + episodesData 各有一套），
  // 按 id 去重，保留第一次出现的条目（通常图片更完整）
  const dedupeById = (items: any[]): any[] => {
    const seen = new Set<string>();
    return items.filter((item: any) => {
      if (!item?.id) return true; // 无 id 的保留
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
  };
  if (Array.isArray(cleanedAssets.characters)) {
    cleanedAssets.characters = dedupeById(cleanedAssets.characters);
  }
  if (Array.isArray(cleanedAssets.scenes)) {
    cleanedAssets.scenes = dedupeById(cleanedAssets.scenes);
  }
  if (Array.isArray(cleanedAssets.props)) {
    cleanedAssets.props = dedupeById(cleanedAssets.props);
  }
  for (const epData of Object.values(cleanedEpisodesData)) {
    const ep = epData as any;
    if (Array.isArray(ep?.characters)) ep.characters = dedupeById(ep.characters);
    if (Array.isArray(ep?.scenes)) ep.scenes = dedupeById(ep.scenes);
  }
  if (Array.isArray(remappedCurrentEpisodeData?.characters)) {
    remappedCurrentEpisodeData.characters = dedupeById(remappedCurrentEpisodeData.characters);
  }
  if (Array.isArray(remappedCurrentEpisodeData?.scenes)) {
    remappedCurrentEpisodeData.scenes = dedupeById(remappedCurrentEpisodeData.scenes);
  }

  // 关键修复：旧版导出没有为每集单独保存 characters/scenes，
  // 导入时若某分集缺少，则回退到 projectAssets 的角色/场景，避免 step2 无法点击
  const sortedEpisodeNumbers = Object.keys(cleanedEpisodesData)
    .map((n) => Number(n))
    .sort((a, b) => a - b);
  for (const epNum of sortedEpisodeNumbers) {
    const epData = cleanedEpisodesData[epNum];
    if (!epData) continue;
    if (!Array.isArray(epData.characters) || epData.characters.length === 0) {
      epData.characters = JSON.parse(JSON.stringify(cleanedAssets.characters || []));
    }
    if (!Array.isArray(epData.scenes) || epData.scenes.length === 0) {
      epData.scenes = JSON.parse(JSON.stringify(cleanedAssets.scenes || []));
    }
  }

  // 关键修复：分集 scenes 的 imageUrls 来自陈旧的 localStorage 缓存，可能为空，
  // 而场景图实际存储在 projectAssets.scenes（导出时取自 state.scenes，最新）。
  // 这里按 id 把 projectAssets.scenes 的 imageUrls/imageAssetIds/imageUrl 合并到各分集 scenes，
  // 保证导入后场景图正确显示。characters 同理合并图片字段。
  syncEpisodeAssetsFromProject(cleanedEpisodesData, remappedCurrentEpisodeData, cleanedAssets);

  // 导入数据的目标分集：以文件记录的 currentEpisode 为准，默认第1集
  const targetEpisodeNum = data.currentEpisode || 1;
  // 优先使用已重映射的分集数据；缺失时回退到重映射后的 currentEpisodeData（ID 已对齐）
  const targetEpisodeData = cleanedEpisodesData[targetEpisodeNum] || remappedCurrentEpisodeData || {};
  console.log('[导入诊断-A] targetEpisodeData', {
    targetEpisodeNum,
    eps: targetEpisodeData?.episodes?.length,
    activeChar: targetEpisodeData?.activeCharacterIds?.length,
    activeScene: targetEpisodeData?.activeSceneIds?.length,
    cleanedKeys: Object.keys(cleanedEpisodesData),
  });

  // 关键修复：跨项目导入后旧 assetId 已剥离，按 imageUrl 在当前项目新建 image_asset 行并回填 assetId，
  // 使 resolveImageAssets / 合规检查在新项目可用（character 行同步带上 assetId）
  // 但先删除该项目旧的角色/场景/image_asset 行，避免新旧 ID 不同导致 loadWorkflowFromServer 时返回重复角色

  // 校验项目上下文：ensureCharacterImageAssets 前确认项目未切换
  if (!validateProjectContext('ensureCharacterImageAssets')) {
    message.warning('导入已中止：项目已切换');
    return abortImport();
  }

  // 项目旧数据已在导入前由 clearProjectData 彻底清空（drama-episode.service.clearProjectData），
  // 此处不再单独删除资产；ensureCharacterImageAssets 会按导入数据重建 image_asset 行。
  onProgress?.(12, '重建图片资产…');
  const imageTransfer = await ensureCharacterImageAssets(projectId, cleanedAssets, cleanedEpisodesData, (done, total) => {
    onProgress?.(12 + Math.round(20 * (total > 0 ? done / total : 1)), `重建图片资产（${done}/${total}）…`);
  }, remappedCurrentEpisodeData);

  // 视频/音频资产转存到新项目（修复跨项目导入视频错串：URL/assetId 残留项目A 地址）
  onProgress?.(34, '转存视频/音频资产…');
  const mediaTransfer = await ensureEpisodeVideoAudioAssets(projectId, cleanedAssets, cleanedEpisodesData, (done, total) => {
    onProgress?.(34 + Math.round(10 * (total > 0 ? done / total : 1)), `转存视频/音频资产（${done}/${total}）…`);
  }, remappedCurrentEpisodeData);
  // 转存失败数：导入完成后必须提示用户（此前完全静默 → 用户以为资产已转存到新项目，
  // 实际仍指向旧项目路径 → 跨项目串图/串视频）
  const transferFailed = (imageTransfer?.failed || 0) + (mediaTransfer?.failed || 0);

  // 项目级剧本（旧格式回退用）和目标分集专属剧本
  const importedScript = typeof cleanedAssets.script === 'string' ? cleanedAssets.script : '';
  // 关键修复：目标分集应使用自己的剧本，而非项目级剧本（两者可能不同）
  // 注意：episodesData 中的 script 字段可能是 JSON 编码的 {"script":"..."} 字符串，
  // 需要解析提取纯文本；projectAssets.script 则是纯文本。
  const targetScript = extractScriptText(targetEpisodeData.script) || importedScript;

  // 取消可能存在的待执行自动保存，避免导入过程中数据被写到错误分集
  cancelDebouncedSave();
  // 关键修复：清除 SaveGuard 快照和重置标记，避免导入前后数据量差异导致保存被拦截
  saveGuard.clearSnapshot();
  saveGuard.clearResetMark();

  // 校验项目上下文：setState 写入前确认项目未切换
  if (!validateProjectContext('setState-写入数据')) {
    message.warning('导入已中止：项目已切换');
    return abortImport();
  }

  // 关键修复：先把 store 中的分集号切换到目标分集，确保后续 setState 触发的自动保存也落到正确分集
  // episodeDataOwner 同步切换：导入期间 store 承载的就是目标分集的数据，
  // 保存路径据此校验载荷归属（否则「指针=目标集、数据=别集」会写错行）
  useWorkflowStore.setState({
    currentProjectId: projectId,
    currentEpisodeNumber: targetEpisodeNum,
    episodeDataOwner: targetEpisodeNum,
  });

  onProgress?.(44, '写入本地缓存…');
  // 同步到后端的分集总数（目标分集 + 其余分集），用于按分集推进进度（50% → 100%）
  const syncEpisodeNumbers = Object.keys(cleanedEpisodesData).map(Number).filter((n) => !isNaN(n));
  const syncTotal = syncEpisodeNumbers.length || 1;
  let syncDone = 0;
  const reportSyncProgress = () => {
    onProgress?.(50 + Math.round(50 * (syncDone / syncTotal)));
  };

  try {
    // 加载项目资产到 workflowStore
    useWorkflowStore.setState({
      textModel: cleanedAssets.textModel ?? useWorkflowStore.getState().textModel,
      imageModel: cleanedAssets.imageModel ?? useWorkflowStore.getState().imageModel,
      videoModel: cleanedAssets.videoModel ?? useWorkflowStore.getState().videoModel,
      sceneModel: cleanedAssets.sceneModel ?? useWorkflowStore.getState().sceneModel,
      eraModel: cleanedAssets.eraModel ?? useWorkflowStore.getState().eraModel,
      voiceModel: cleanedAssets.voiceModel ?? useWorkflowStore.getState().voiceModel,
      // 风格锚点字段（agentType/subStyle/artStyle + hints）与 era/关系网兜底必须保留当前项目值，
      // 不能写死默认值：旧导出文件缺这些字段（导出侧曾漏 subStyle），若重置为 'realism'/空，
      // 导入后自动同步会把全片风格锚点静默覆盖，后续剧本生成/解析/分镜全链路丢画风（生产事故：
      // 动漫项目导入旧格式文件后第3集全部变写实）。与上方 model 字段的兜底写法同构。
      agentType: cleanedAssets.agentType ?? useWorkflowStore.getState().agentType,
      artStyle: cleanedAssets.artStyle ?? useWorkflowStore.getState().artStyle,
      artStylePromptHint: cleanedAssets.artStylePromptHint ?? useWorkflowStore.getState().artStylePromptHint,
      subStyle: cleanedAssets.subStyle ?? useWorkflowStore.getState().subStyle,
      subStyleHint: cleanedAssets.subStyleHint ?? useWorkflowStore.getState().subStyleHint,
      skills: cleanedAssets.skills ?? ['character', 'scene', 'dialogue', 'plot'],
      genre: cleanedAssets.genre ?? '',
      characters: targetEpisodeData.characters ?? cleanedAssets.characters ?? [],
      scenes: targetEpisodeData.scenes ?? cleanedAssets.scenes ?? [],
      props: targetEpisodeData.props ?? cleanedAssets.props ?? [],
      era: targetEpisodeData.era ?? cleanedAssets.era ?? useWorkflowStore.getState().era,
      relationshipNetwork: targetEpisodeData.relationshipNetwork ?? cleanedAssets.relationshipNetwork ?? useWorkflowStore.getState().relationshipNetwork,
      textModels: cleanedAssets.textModels ?? useWorkflowStore.getState().textModels,
      imageModels: cleanedAssets.imageModels ?? useWorkflowStore.getState().imageModels,
      videoModels: cleanedAssets.videoModels ?? useWorkflowStore.getState().videoModels,
      voiceModels: cleanedAssets.voiceModels ?? useWorkflowStore.getState().voiceModels,
      audioAssets: cleanedAssets.audioAssets ?? [],
      // 音乐提示词（项目级）：导入后弹窗仍能看到之前生成的提示词与配乐
      musicPrompts: cleanedAssets.musicPrompts ?? { styleAxis: '', items: [] },
      // 关键修复：使用目标分集的专属剧本，而非项目级剧本
      script: targetScript,
      // 当前分集数据（currentStep 根据实际数据校准，避免有片段但 step 不可点击）
      currentStep: calibrateCurrentStep(
        targetEpisodeData.currentStep ?? 0,
        targetEpisodeData.episodes ?? [],
        targetEpisodeData.activeCharacterIds ?? [],
        targetEpisodeData.activeSceneIds ?? [],
        targetEpisodeData.isSimplifiedMode ?? false,
      ),
      topic: targetEpisodeData.topic ?? '',
      summary: targetEpisodeData.summary ?? '',
      previousEpisodeScript: targetEpisodeData.previousEpisodeScript ?? '',
      previousEpisodeSummary: targetEpisodeData.previousEpisodeSummary ?? '',
      // 同上：目标分集的上一集片段必须取本集值——漏掉会继承导入前 store 里的旧值
      previousEpisodeFragments: targetEpisodeNum === 1 ? [] : (targetEpisodeData.previousEpisodeFragments ?? []),
      isEnding: targetEpisodeData.isEnding ?? false,
      isSimplifiedMode: targetEpisodeData.isSimplifiedMode ?? false,
      activeCharacterIds: targetEpisodeData.activeCharacterIds ?? [],
      activeSceneIds: targetEpisodeData.activeSceneIds ?? [],
      activePropIds: targetEpisodeData.activePropIds ?? [],
      episodes: targetEpisodeData.episodes ?? [],
      // 整集合成视频是分集级字段——漏掉会继承导入前 store 的旧值（可能还是上一个项目的）
      composedVideoUrl: targetEpisodeData.composedVideoUrl ?? '',
    });
    // 排障追踪：导入写入 store 的片段中带视频的数量（选择「不载入视频」时应为 0）
    {
      const withVideo = (targetEpisodeData.episodes ?? []).filter((e: any) => e?.generatedVideoUrl || (e?.generatedVideos || []).length > 0);
      // eslint-disable-next-line no-console
      console.error(`[LOAD-TRACE] 导入 setState: 片段 ${(targetEpisodeData.episodes ?? []).length} 个，其中带视频 ${withVideo.length} 个`, withVideo.map((e: any) => `${e.title}(${e.id.slice(0, 8)})`));
    }

    const __diagAfterSet = useWorkflowStore.getState();
    console.log('[导入诊断-B] setState后立即读取 store', {
      eps: __diagAfterSet.episodes?.length,
      activeChar: __diagAfterSet.activeCharacterIds?.length,
      activeScene: __diagAfterSet.activeSceneIds?.length,
      epNum: __diagAfterSet.currentEpisodeNumber,
      pid: __diagAfterSet.currentProjectId,
    });

    // 恢复分集列表信息
    if (data.episodeList && Array.isArray(data.episodeList)) {
      // 去重：导入文件里的分集号清单若含重复号，分集 tab 会渲染出两个「第N集」
      // （localStorage 侧写回时已去重，两边不一致 → 导入后当场出现重复 tab，
      //   刷新才对账修好）
      const uniqueForState = Array.from(new Set(data.episodeList as number[])).sort(
        (a: number, b: number) => a - b,
      );
      setEpisodeList(uniqueForState);
    }
    setEpisodeIdMap(remappedEpisodeIdMap);
    if (data.currentEpisode && typeof data.currentEpisode === 'number') {
      setCurrentEpisode(data.currentEpisode);
    }

    // 恢复所有分集数据到 localStorage
    if (cleanedEpisodesData && typeof cleanedEpisodesData === 'object') {
      for (const [epNumStr, epData] of Object.entries(cleanedEpisodesData)) {
        const epNum = Number(epNumStr);
        if (!isNaN(epNum) && epData) {
          try {
            const epKey = getEpisodeDataKey(projectId, epNum);
            userStorage.setItem(epKey, JSON.stringify({ ...epData, _savedAt: Date.now() }));

            // 角色场景现在是项目级资产，写入分集数据缓存即可
            await saveEpisodeDataToStorage(projectId, epNum, { ...epData, _savedAt: Date.now() });
          } catch (e) {
            console.warn(`[导入] 恢复第${epNum}集数据到 localStorage 失败:`, e);
          }
        }
      }
    }

    // 保存项目资产到 localStorage（项目级资产中不再包含 script）
    const assetsKey = getProjectAssetsKey(projectId);
    try {
      const projectAssets = {
        ...cleanedAssets,
        _savedAt: Date.now(),
      };
      // 项目级资产中不应再包含 script（已按分集独立存储）
      delete projectAssets.script;
      userStorage.setItem(assetsKey, JSON.stringify(projectAssets));
      await saveProjectAssetsToStorage(projectId, projectAssets);
    } catch (e) {
      console.warn('[导入] 保存项目资产到本地存储失败:', e);
    }

    // 关键修复：剧本按目标分集保存到 localStorage，使用分集专属剧本
    if (targetScript.trim().length > 0) {
      await saveScriptToStorage(projectId, targetEpisodeNum, targetScript);
    }
    onProgress?.(48, '本地缓存写入完成，准备同步后端…');

    if (Array.isArray(data.episodeList)) {
      // 去重：导入文件里的分集号清单若含重复号，分集 tab 会渲染出两个「第N集」，
      // 且写回缓存后变成粘性重复（每次刷新都重复）
      // 必须先判 Array.isArray：导入文件里的 episodeList 未必是数组
      // （脏数据/其它版本导出的对象），直接 new Set(非可迭代值) 会抛 TypeError
      // 把整个导入中断（这里在 try 之外，抛错不会被下面的 catch 兜住）
      const uniqueEpisodeList = Array.from(
        new Set(data.episodeList as number[]),
      ).sort((a: number, b: number) => a - b);
      // 解除「该集刚被删除」墓碑：导入会把这些分集重新写回后端，
      // 若墓碑还在（删除后 30 分钟内导入），ensureDramaEpisode 会拒绝创建 →
      // 该集同步失败、后端无行、tab 里留一个点了就 404 的空集
      for (const epNum of uniqueEpisodeList) {
        try {
          unmarkEpisodeDeleted(projectId, epNum);
        } catch (e) {
          console.warn('[导入] 解除分集删除墓碑失败:', e);
        }
      }
      saveProjectEpisodeInfo(projectId, uniqueEpisodeList, data.currentEpisode ?? currentEpisode, remappedEpisodeIdMap);
    }

    // 校验项目上下文：saveToServer 前确认项目未切换
    if (!validateProjectContext('saveToServer')) {
      message.warning('导入已中止：项目已切换');
      return null;
    }

    // 关键修复：立即同步到后端，确保导入数据持久化到正确分集
    const __diagBeforeSave = useWorkflowStore.getState();
    console.log('[导入诊断-C] saveToServer前 store', {
      eps: __diagBeforeSave.episodes?.length,
      activeChar: __diagBeforeSave.activeCharacterIds?.length,
      activeScene: __diagBeforeSave.activeSceneIds?.length,
      epNum: __diagBeforeSave.currentEpisodeNumber,
    });
    const stateSnapshot = {
      ...useWorkflowStore.getState(),
      script: targetScript,
      // 载荷归属=目标分集（保存路径据此校验）
      episodeDataOwner: targetEpisodeNum,
    };
    console.log('[导入诊断-D] stateSnapshot', {
      eps: stateSnapshot.episodes?.length,
      activeChar: stateSnapshot.activeCharacterIds?.length,
    });

    // 关键修复（导入 409 根因）：clearProjectData 已清空并重建分集行（version 重置为 1），
    // 此时页面残留的 expectedVersion（导入前加载/切换分集时记录）必然与新版号不符，
    // 带 expectedVersion 保存会被后端 409 拒绝——导入独占项目状态，清除版本基准强制写入
    clearEpisodeDataVersion();

    onEpisodeStatus?.(targetEpisodeNum, 'saving');
    onProgress?.(50, `同步第 ${targetEpisodeNum} 集到后端…`);
    const success = await saveToServer(stateSnapshot, targetEpisodeNum);
    const failedEpisodes: number[] = [];
    if (success) {
      console.log(`[导入] 第${targetEpisodeNum}集数据已同步到后端`);
      onEpisodeStatus?.(targetEpisodeNum, 'done');
    } else {
      console.warn(`[导入] 第${targetEpisodeNum}集数据同步到后端失败`);
      onEpisodeStatus?.(targetEpisodeNum, 'failed');
      failedEpisodes.push(targetEpisodeNum);
    }
    syncDone += 1;
    reportSyncProgress();

    // 校验项目上下文：保存非目标分集前确认项目未切换
    if (!validateProjectContext('saveEpisodeDataToServer-非目标分集')) {
      console.warn('[导入] 项目已切换，跳过保存剩余分集数据');
      return { failedEpisodes, transferFailed, clearedVideos: mediaTransfer.clearedVideos ?? 0 };
    }

    // 关键修复：保存所有非目标分集的数据到后端
    // 导入时 saveToServer 只保存了目标分集（targetEpisodeNum），其他分集数据仅写入 localStorage。
    // 切换分集时 loadWorkflowFromServer 从后端加载，如果没有后端数据会导致空数据 + 上一集残留。
    for (const epNumStr of Object.keys(cleanedEpisodesData)) {
      const epNum = Number(epNumStr);
      if (isNaN(epNum) || epNum === targetEpisodeNum) continue; // 目标分集已保存，跳过

      // 校验项目上下文：每个分集保存前确认项目未切换
      if (!validateProjectContext(`saveEpisodeDataToServer-第${epNum}集`)) {
        console.warn(`[导入] 项目已切换，跳过第${epNum}集及后续分集保存`);
        break;
      }

      const epData = cleanedEpisodesData[epNum];
      if (!epData) continue;

      // 构造分集级状态快照，合并项目级数据供 extractEpisodeData 使用
      const epIsSimplified = epData.isSimplifiedMode ?? (epNum !== 1);
      const epStateSnapshot = {
        ...stateSnapshot,
        currentProjectId: projectId,
        currentEpisodeNumber: epNum,
        // 载荷归属=本集：保存路径据此校验（导入逐集回写，必须自证归属）
        episodeDataOwner: epNum,
        currentStep: calibrateCurrentStep(
          epData.currentStep ?? 0,
          epData.episodes ?? [],
          epData.activeCharacterIds ?? [],
          epData.activeSceneIds ?? [],
          epIsSimplified,
        ),
        topic: epData.topic ?? '',
        summary: epData.summary ?? '',
        previousEpisodeScript: epNum === 1 ? '' : (epData.previousEpisodeScript ?? ''),
        previousEpisodeSummary: epNum === 1 ? '' : (epData.previousEpisodeSummary ?? ''),
        // 同上：previousEpisodeFragments 必须取本集自己的值——漏掉会继承 stateSnapshot
        // （目标分集）的上一集片段，导入后第2/3/4集的续写上下文串成第1集的。
        // 口径与 useEpisodeManager 加载分集时一致（第1集恒为空，其余取本集值）。
        previousEpisodeFragments: epNum === 1 ? [] : (epData.previousEpisodeFragments ?? []),
        isEnding: epData.isEnding ?? false,
        isSimplifiedMode: epData.isSimplifiedMode ?? (epNum !== 1),
        activeCharacterIds: epData.activeCharacterIds ?? [],
        activeSceneIds: epData.activeSceneIds ?? [],
        // 关键修复：必须覆写 activePropIds——漏掉会继承 stateSnapshot（目标分集）的
        // 道具选择，导致所有分集道具列表错串到目标分集的道具（旧系统导出各集
        // activePropIds 可能悬空，覆写后为空数组，展示端按剧本道具名回退匹配）
        activePropIds: epData.activePropIds ?? [],
        episodes: epData.episodes ?? [],
        // 同上：整集合成视频取本集值，避免继承目标分集的
        composedVideoUrl: epData.composedVideoUrl ?? '',
        // 导出数据中每集可能包含 script 字段；旧格式无则回退空字符串，后端已有剧本不会被覆盖
        // 注意：script 可能是 JSON 编码的 {"script":"..."} 字符串，需解析
        script: extractScriptText(epData.script),
      };

      // 临时切换 store 中的分集号，确保 saveEpisodeDataToServer 能找到正确的 episodeId
      useWorkflowStore.setState({
        currentProjectId: projectId,
        currentEpisodeNumber: epNum,
        episodeDataOwner: epNum,
      });
      // 防止导入期间订阅者重新武装自动保存（isImporting 守卫之外的双保险）
      cancelDebouncedSave();

      // 同步该集的剧本到 localStorage
      const epScript = typeof epData.script === 'string' ? epData.script : '';
      if (epScript.trim().length > 0) {
        await saveScriptToStorage(projectId, epNum, epScript);
      }

      // 关键修复（导入 409 根因）：模块级版本号在上一集保存成功后已变成该集的新版本号，
      // 直接用于本集（新行 version=1）必然 409——逐集清除版本基准，强制写入
      clearEpisodeDataVersion();

      // 关键修复（导入 SaveGuard 误拦截根因）：SaveGuard 的快照是**跨分集共享的全局单份**，
      // 保存第 1 集成功后 recordSnapshot 记下的是**第 1 集**的片段数（本例 16）；
      // 继续保存第 2/3/4 集时快照仍是第 1 集的，而本例第 2/3/4 集本就**没有片段**
      // （续写集：片段在第 1 集，自身只有剧本/上文摘要）→ 指纹片段数 0 vs 快照 16
      // = 下降 100% ≥ 阈值 0.8 → 被判「疑似数据被清空」BLOCKED → 三集全部同步失败，
      // 且拦截发生在 episodeId 查找之前，连分集行都没建出来（后端只剩第 1 集）。
      // 各集片段数本就独立、互不相同，快照跨集比较没有意义——逐集清快照（同
      // useEpisodeManager 新建分集处的同款处置），让本集按「首次保存」放行。
      saveGuard.clearSnapshot();

      onEpisodeStatus?.(epNum, 'saving');
      onProgress?.(50 + Math.round(50 * (syncDone / syncTotal)), `同步第 ${epNum} 集到后端…`);
      try {
        const epSuccess = await saveEpisodeDataToServer(epStateSnapshot, epNum);
        if (epSuccess) {
          console.log(`[导入] 第${epNum}集数据已同步到后端`);
          onEpisodeStatus?.(epNum, 'done');
        } else {
          console.warn(`[导入] 第${epNum}集数据同步到后端失败`);
          onEpisodeStatus?.(epNum, 'failed');
          failedEpisodes.push(epNum);
        }
      } catch (epErr) {
        console.warn(`[导入] 第${epNum}集数据同步异常:`, epErr);
        onEpisodeStatus?.(epNum, 'failed');
        failedEpisodes.push(epNum);
      }
      syncDone += 1;
      reportSyncProgress();
    }

    // 清理本项目已废弃的旧资产文件（用户勾选时）：
    // 重复导入同一项目会在项目路径下堆积不再被引用的旧副本（库行已被 clearProjectData
    // 重建，文件却还在）。必须在**所有分集保存完成之后**执行 —— 此时存活集合才是最新的。
    if (cleanupOrphanAssets) {
      try {
        onProgress?.(96, '清理本项目已废弃的旧资产文件…');
        const cleanupRes = await projectSyncApi.cleanupOrphanAssets(projectId, {
          projectType: 'drama',
        });
        if (cleanupRes.success && cleanupRes.data) {
          console.log(
            `[导入] 旧资产清理完成: 扫描 ${cleanupRes.data.scanned} 个对象, 保留 ${cleanupRes.data.kept}, 删除 ${cleanupRes.data.deleted}, 失败 ${cleanupRes.data.failed?.length || 0}`,
          );
          if ((cleanupRes.data.deleted || 0) > 0) {
            message.success(
              `已清理本项目 ${cleanupRes.data.deleted} 个不再被引用的旧资产文件`,
            );
          }
        } else {
          console.warn('[导入] 旧资产清理未成功:', cleanupRes?.message);
        }
      } catch (e) {
        // 清理失败不影响导入结果（数据已落库，文件残留只是占空间）
        console.warn('[导入] 清理旧资产文件失败（不影响导入结果）:', e);
      }
    }

    // 导入片段 IR 优化内容（2026-11-06）：必须在**所有分集保存到后端之后**——
    // 参考图 URL 转存完成后才算得出最终值（签名依赖 URL），
    // 否则导入的 IR 行签名不匹配 → 行看似已优化实则失效（等于没导入）。
    try {
      const st = useWorkflowStore.getState();
      await importIrRows(
        data.irData,
        shotIdMap,
        cleanedEpisodesData,
        (cleanedAssets?.characters || []) as any[],
        (cleanedAssets?.scenes || []) as any[],
        (cleanedAssets?.props || []) as any[],
        (cleanedAssets?.videoModels || st.videoModels || []) as any[],
        st.currentEpisodeNumber,
        st.episodeMaxDuration || 15,
        [st.subStyleHint || undefined, st.artStylePromptHint || undefined],
      );
    } catch (e) {
      console.warn('[导入] IR 内容导入失败(不影响其余导入):', e);
    }
    return { failedEpisodes, transferFailed, clearedVideos: mediaTransfer.clearedVideos ?? 0 };
  } finally {
    // 始终恢复 store 中的分集号到目标分集
    // 导入循环中临时切换了 currentEpisodeNumber，必须恢复，否则切换分集时
    // flushSave() 会把目标分集的数据错误地保存到最后一集（#2集）的后端记录中
    useWorkflowStore.setState({
      currentEpisodeNumber: targetEpisodeNum,
      episodeDataOwner: targetEpisodeNum,
    });
    __unsubImport();
  }
}

// ===== 旧格式：平铺的 workflow 数据 =====
function applyLegacyData(
  data: any,
  ctx: {
    projectId: string | undefined;
    currentEpisode: number;
    saveEpisodeData: (projectId: string, episode: number) => Promise<boolean> | boolean;
  },
) {
  const { projectId, currentEpisode, saveEpisodeData } = ctx;

  // 关键修复：旧格式数据中的 assetId 同样指向原项目，需清除
  const cleanedData = stripProjectImageAssetIds(data);

  useWorkflowStore.setState({
    currentStep: cleanedData.currentStep ?? 0,
    topic: cleanedData.topic ?? '',
    script: cleanedData.script ?? '',
    textModel: cleanedData.textModel ?? useWorkflowStore.getState().textModel,
    // 风格锚点字段与 era/关系网兜底保留当前项目值（旧格式文件缺这些字段，
    // 写死 'realism'/空/null 会经随后的 saveEpisodeData 把项目风格锚点静默清空，
    // 全链路丢画风——详见上方主格式导入处同款注释）
    agentType: cleanedData.agentType ?? useWorkflowStore.getState().agentType,
    artStyle: cleanedData.artStyle ?? useWorkflowStore.getState().artStyle,
    artStylePromptHint: cleanedData.artStylePromptHint ?? useWorkflowStore.getState().artStylePromptHint,
    subStyle: cleanedData.subStyle ?? useWorkflowStore.getState().subStyle,
    subStyleHint: cleanedData.subStyleHint ?? useWorkflowStore.getState().subStyleHint,
    skills: cleanedData.skills ?? ['character', 'scene', 'dialogue', 'plot'],
    genre: cleanedData.genre ?? '',
    imageModel: cleanedData.imageModel ?? useWorkflowStore.getState().imageModel,
    videoModel: cleanedData.videoModel ?? useWorkflowStore.getState().videoModel,
    sceneModel: cleanedData.sceneModel ?? useWorkflowStore.getState().sceneModel,
    eraModel: cleanedData.eraModel ?? useWorkflowStore.getState().eraModel,
    characters: cleanedData.characters ?? [],
    scenes: cleanedData.scenes ?? [],
    props: cleanedData.props ?? [],
    era: cleanedData.era ?? useWorkflowStore.getState().era,
    relationshipNetwork: cleanedData.relationshipNetwork ?? useWorkflowStore.getState().relationshipNetwork,
    previousEpisodeScript: cleanedData.previousEpisodeScript ?? '',
    episodes: cleanedData.episodes ?? [],
    isSimplifiedMode: cleanedData.isSimplifiedMode ?? false,
    activeCharacterIds: cleanedData.activeCharacterIds ?? [],
    activeSceneIds: cleanedData.activeSceneIds ?? [],
    textModels: cleanedData.textModels ?? useWorkflowStore.getState().textModels,
    imageModels: cleanedData.imageModels ?? useWorkflowStore.getState().imageModels,
    videoModels: cleanedData.videoModels ?? useWorkflowStore.getState().videoModels,
    voiceModels: cleanedData.voiceModels ?? useWorkflowStore.getState().voiceModels,
    audioAssets: cleanedData.audioAssets ?? [],
    musicPrompts: cleanedData.musicPrompts ?? { styleAxis: '', items: [] },
  });

  // 保存到当前分集
  if (projectId) {
    saveEpisodeData(projectId, currentEpisode);
  }
}
