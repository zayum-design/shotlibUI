/**
 * compliance.ts — pilot 版 Seedance 自动合规送审（零人工干预）
 *
 * 背景（2026-11-27）：pilot 原本把合规链路整体裁剪（判定恒 false、公网 URL 直提），
 * 用 Seedance 系列模型提交视频时未送审的参考图会被厂商拒绝。本模块参照商业版
 * 合规链路（VideoComplianceDialog 的「上传 AIGC 素材组 → asset:// 提交 → 结果写
 * image_asset.data.seedance」三段）实现**程序化自动送审**：
 *   1. 反查提交体 referenceImageUrls 中每张图的 image_asset 行（assetKey）；
 *   2. 已入库（resolve 响应 data.seedance.isCompliant）→ 直接替换 asset://；
 *   3. 未入库 → getOrCreateAigcGroup + createAigcAsset 送审 → patchImageAssetData
 *      落库 → 替换 asset://；
 *   4. 任一环失败即抛错，由调用方中止该片段生成（pilot 是自动流程，不弹人工 dialog）。
 *
 * 会话级缓存：URL → 火山 assetId（模块级 Map），同一项目内重复生成免重审。
 * 本模块不接触厂商专属常量（data key / scheme 走 compliance-factory helper）。
 */
import type { Character, Scene, Prop, Episode, ModelInfo } from '@/modules/create/drama/pilot/contracts/types';
import { getComplianceHelpers, readAnyCompliance } from '@/modules/create/drama/workflow/providers/compliance-factory';
import { getOrCreateAigcGroup, createAigcAsset } from '@/shared/api/userMaterialApi';
import { resolveImageAssetsApi, patchImageAssetDataApi } from '@/modules/create/drama/pilot/api/projectApi';
import type { VideoSubmitPlan } from '@/modules/create/drama/pilot/video/submitVideo';

/** 判断模型是否需要资产合规检查（读厂商 model.json 的 supports.requires_compliance） */
export function isPilotComplianceRequired(models: ModelInfo[], modelId?: string): boolean {
  if (!modelId) return false;
  const model = models.find((m) => m.id === modelId);
  const helpers = getComplianceHelpers(model?.provider);
  return helpers?.isComplianceRequired(model as any) ?? false;
}

/** 会话级缓存：projectId → (imageUrl → 火山合规 assetId) */
const complianceCache = new Map<string, Map<string, string>>();

/**
 * 构建 URL → image_asset 行 UUID（assetKey）反查索引。
 * 来源与装配层收集口径对齐：角色三类图 / 场景图 / 道具图 / 片段首尾帧 /
 * 分镜参考附件（referenceAssets.assetId 即 URL，assetKey 为行 UUID）。
 */
function buildUrlToAssetKeyIndex(params: {
  characters: Character[];
  scenes: Scene[];
  props: Prop[];
  episodes: Episode[];
}): Map<string, string> {
  const index = new Map<string, string>();
  for (const c of params.characters) {
    for (const img of [...(c.avatarImages || []), ...(c.multiViewImages || []), ...(c.fullBodyImages || [])]) {
      if (img?.imageUrl && img?.assetId) index.set(img.imageUrl, img.assetId);
    }
  }
  for (const s of params.scenes) {
    (s.imageUrls || []).forEach((url, i) => {
      const key = s.imageAssetIds?.[i];
      if (url && key) index.set(url, key);
    });
  }
  for (const p of params.props || []) {
    (p.imageUrls || []).forEach((url, i) => {
      const key = p.imageAssetIds?.[i];
      if (url && key) index.set(url, key);
    });
  }
  for (const ep of params.episodes) {
    if (ep.firstFrameImageUrl && ep.firstFrameImageAssetId) index.set(ep.firstFrameImageUrl, ep.firstFrameImageAssetId);
    if (ep.lastFrameImageUrl && ep.lastFrameImageAssetId) index.set(ep.lastFrameImageUrl, ep.lastFrameImageAssetId);
    for (const shot of ep.shots || []) {
      if (shot.referenceImageUrl && shot.referenceImageAssetId) index.set(shot.referenceImageUrl, shot.referenceImageAssetId);
      for (const a of (shot as any).referenceAssets || []) {
        if (a?.type === 'image' && a?.assetId && a?.assetKey) index.set(a.assetId, a.assetKey);
      }
    }
  }
  return index;
}

/**
 * 对提交计划中的参考图执行自动合规送审，返回参考图已替换为 asset:// 的新计划。
 * 无需送审的图（已是 asset://、找不到 assetKey 的历史数据）保持原样提交。
 *
 * @throws 任一图片送审/落库失败时抛错（调用方中止生成）
 */
export async function ensurePilotEpisodeCompliance(params: {
  projectId: string;
  plan: VideoSubmitPlan;
  /** 提交模型 provider（构造合规 data patch 用） */
  provider?: string;
  characters: Character[];
  scenes: Scene[];
  props: Prop[];
  episodes: Episode[];
}): Promise<VideoSubmitPlan> {
  const { projectId, plan, provider, characters, scenes, props, episodes } = params;
  const urls = plan.body?.referenceImageUrls as string[] | undefined;
  if (!Array.isArray(urls) || urls.length === 0) return plan;

  const cache = complianceCache.get(projectId) ?? new Map<string, string>();
  complianceCache.set(projectId, cache);

  const index = buildUrlToAssetKeyIndex({ characters, scenes, props, episodes });

  // 1) 分流：已缓存 / 待查库存 / 需新送审
  const pendingResolve = new Map<string, string>(); // assetKey → url
  for (const url of urls) {
    if (!url || url.startsWith('asset://') || cache.has(url)) continue;
    const assetKey = index.get(url);
    if (!assetKey) {
      console.warn('[pilot-compliance] 参考图无 image_asset 行，按原始 URL 提交:', url);
      continue;
    }
    pendingResolve.set(assetKey, url);
  }

  // 2) 批量读库存合规状态（resolve 响应含 data，读厂商合规 key）
  if (pendingResolve.size > 0) {
    try {
      const res = await resolveImageAssetsApi(projectId, { asset_ids: [...pendingResolve.keys()] });
      const resolved = (res.data ?? {}) as Record<string, { data?: Record<string, any> }>;
      for (const [assetKey, url] of pendingResolve) {
        const compliance = readAnyCompliance(resolved[assetKey]?.data);
        if (compliance?.assetId && compliance.isCompliant) {
          cache.set(url, compliance.assetId);
        }
      }
    } catch (e) {
      // 读取失败不致命：后续逐张送审兜底（多一次上传而已）
      console.warn('[pilot-compliance] 库存合规状态读取失败，走逐张送审兜底:', e);
    }
  }

  // 3) 逐张送审未入库的图（形象照/场景图/首帧等；任一失败即抛错中止）。
  //    素材组惰性获取：全部已入库（缓存/库存命中）时不发这次请求
  const needUpload = urls.some((url) => !!url && !url.startsWith('asset://') && !cache.has(url) && index.has(url));
  let groupId = '';
  if (needUpload) {
    const groupRes = await getOrCreateAigcGroup();
    if (!groupRes.success || !groupRes.data?.groupId) {
      throw new Error(`AIGC 素材组获取失败：${groupRes.message || '未知错误'}`);
    }
    groupId = groupRes.data.groupId;
  }
  for (const url of urls) {
    if (!url || url.startsWith('asset://') || cache.has(url)) continue;
    const assetKey = index.get(url);
    if (!assetKey) continue;
    console.log('[pilot-compliance] 自动送审参考图:', url);
    const uploadRes = await createAigcAsset(groupId, url);
    if (!uploadRes.success || !uploadRes.data?.assetId) {
      throw new Error(`参考图合规送审失败（${url}）：${uploadRes.message || '未知错误'}`);
    }
    const { assetId, groupId: resGroupId, sourceUrl } = uploadRes.data;
    // 结果落库 image_asset.data.seedance（刷新/重启后免重审）
    const patchHelpers = getComplianceHelpers(provider);
    if (patchHelpers) {
      try {
        const patch = patchHelpers.buildCompliancePatch({
          assetId,
          isCompliant: true,
          groupId: resGroupId || groupId,
          url: sourceUrl,
        });
        await patchImageAssetDataApi(projectId, assetKey, patch);
      } catch (e) {
        // 落库失败不中止（本次会话仍有内存缓存），仅告警
        console.warn('[pilot-compliance] 合规结果落库失败（本次会话内仍有效）:', assetKey, e);
      }
    }
    cache.set(url, assetId);
  }

  // 4) 替换提交体参考图为 asset://
  const replaced = urls.map((url) => {
    const assetId = cache.get(url);
    return assetId ? `asset://${assetId}` : url;
  });
  const replacedCount = replaced.filter((u) => u.startsWith('asset://')).length;
  console.log(`[pilot-compliance] 送审完成: ${replacedCount}/${urls.length} 张参考图已入库替换`);
  return {
    ...plan,
    body: { ...plan.body, referenceImageUrls: replaced },
  };
}
