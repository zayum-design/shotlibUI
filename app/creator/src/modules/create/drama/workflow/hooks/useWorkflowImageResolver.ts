import { useEffect, useMemo } from 'react';
import { useWorkflowStore } from '../stores/workflowStore';
import { useAssetImageResolver } from './useAssetImageResolver';

/**
 * 基于当前 workflowStore 的 projectId 解析图片资产
 */
export function useWorkflowImageResolver() {
  const projectId = useWorkflowStore((state) => state.currentProjectId);
  return useAssetImageResolver({ projectId });
}

/**
 * 解析单张图片资产
 * @param assetId 图片资产ID
 * @param fallbackUrl 解析失败时的回退URL
 */
export function useResolvedImageUrl(
  assetId?: string,
  fallbackUrl?: string,
): string {
  const { resolve, getUrl } = useWorkflowImageResolver();

  useEffect(() => {
    if (assetId) {
      resolve([assetId]).catch((e) => console.warn('[useResolvedImageUrl] 解析失败:', e));
    }
  }, [assetId, resolve]);

  return getUrl(assetId) || fallbackUrl || '';
}

/**
 * 批量解析图片资产
 * @param assetIds 图片资产ID数组（可含 undefined）
 */
export function useResolvedImageUrls(
  assetIds: (string | undefined)[],
): {
  getUrl: (assetId?: string) => string;
  /**
   * 资产解析结果映射：**引用会随解析完成而变化**。
   * 调用方把它放进 useMemo 依赖，资产解析完成时即可重算
   * （getUrl 的引用恒定，单靠它当依赖会导致解析完成后 memo 不刷新）。
   */
  resolvedMap: Record<string, unknown>;
} {
  const { resolve, getUrl, resolvedMap } = useWorkflowImageResolver();

  const validIds = useMemo(
    () => assetIds.filter((id): id is string => !!id),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [assetIds.join(',')],
  );

  useEffect(() => {
    if (validIds.length > 0) {
      resolve(validIds).catch((e) => console.warn('[useResolvedImageUrls] 解析失败:', e));
    }
  }, [validIds, resolve]);

  return { getUrl, resolvedMap };
}
