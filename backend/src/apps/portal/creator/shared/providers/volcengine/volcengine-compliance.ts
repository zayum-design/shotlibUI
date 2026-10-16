/**
 * 火山引擎 Seedance 合规检查相关常量与纯函数。
 *
 * 合规检查是 Seedance 专属能力，其 data key（`seedance`）与 URL scheme（`asset://`）
 * 作为厂商常量集中在此。通用服务/业务代码不得硬编码这些字面量。
 */

/** image_asset.data 中存放 Seedance 合规信息的 key */
export const SEEDANCE_DATA_KEY = 'seedance';

/** Seedance 资产 URL 协议前缀 */
export const ASSET_URL_SCHEME = 'asset://';

export interface SeedanceCompliance {
  /** 火山引擎 AIGC assetId（asset-xxx） */
  assetId: string;
  isCompliant: boolean;
  /** AIGC 素材组 ID */
  groupId?: string;
  /** 入库后可访问 URL（createAigcAsset 返回的 sourceUrl） */
  url?: string;
}

/** 构建 image_asset.data 的 seedance patch（浅合并到 data 顶层） */
export function buildCompliancePatch(
  payload: SeedanceCompliance,
): Record<string, SeedanceCompliance> {
  return { [SEEDANCE_DATA_KEY]: payload };
}

/** 从 image_asset.data 读取 Seedance 合规信息 */
export function readCompliance(
  data?: Record<string, any>,
): SeedanceCompliance | undefined {
  return data?.[SEEDANCE_DATA_KEY] as SeedanceCompliance | undefined;
}

/** 由火山 assetId 构造 asset:// URL */
export function toAssetUrl(assetId: string): string {
  return `${ASSET_URL_SCHEME}${assetId}`;
}

/** 判断 URL 是否为 Seedance asset:// 协议 */
export function isAssetUrl(url?: string): boolean {
  return !!url && url.startsWith(ASSET_URL_SCHEME);
}

/** 从 asset:// URL 解析出火山 assetId */
export function parseAssetUrl(url?: string): string | undefined {
  if (!isAssetUrl(url)) return undefined;
  return url!.slice(ASSET_URL_SCHEME.length);
}
