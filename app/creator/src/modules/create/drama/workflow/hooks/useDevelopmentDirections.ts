import { useState, useEffect, useCallback, useRef } from 'react';
import {
  getDevelopmentDirectionsApi,
  type DevelopmentCategory,
  type DevelopmentDirection,
} from '../api/scriptApi';

export interface DevelopmentDirectionsState {
  categories: DevelopmentCategory[];
  isLoading: boolean;
  error: string | null;
}

/**
 * 分集发展方向选择 hook
 * 从后端 /api/creator/script/development-directions 获取预制分类与方向
 *
 * @param creationMode 创作模式（项目级）：方向预设按模式隔离（2026-11-29 三模式隔离）——
 *   story→电影叙事的方向（按段落功能）、mood→氛围影像的方向（按情绪运动）、
 *   drama/缺省→付费短剧的方向。模式变化时重新加载；同一模式已加载成功则不重复请求。
 */
export function useDevelopmentDirections(creationMode?: string) {
  const [categories, setCategories] = useState<DevelopmentCategory[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** 当前 categories 实际属于哪个模式（缺省/未知一律按 drama，与后端一致） */
  const loadedModeRef = useRef<string | null>(null);
  /** 请求序号：模式快速切换时，旧请求晚到不得覆盖新模式的预设 */
  const requestSeqRef = useRef(0);
  const modeKey = creationMode ?? 'drama';
  const modeKeyRef = useRef(modeKey);
  modeKeyRef.current = modeKey;

  const loadDirections = useCallback(async () => {
    // 已加载成功则不再重复请求（与改造前语义一致）
    if (loadedModeRef.current === modeKeyRef.current) return;
    setIsLoading(true);
    setError(null);
    const seq = ++requestSeqRef.current;
    try {
      const res = await getDevelopmentDirectionsApi(creationMode);
      // 已被更新的请求取代（模式已切换）⇒ 丢弃晚到的旧响应
      if (seq !== requestSeqRef.current) return;
      if (res.success && res.data?.categories) {
        setCategories(res.data.categories);
        loadedModeRef.current = modeKeyRef.current;
      } else {
        setError(res.message || '加载发展方向失败');
      }
    } catch (e: any) {
      if (seq !== requestSeqRef.current) return;
      setError(e?.message || '加载发展方向失败');
      console.error('[useDevelopmentDirections] 加载失败:', e);
    } finally {
      if (seq === requestSeqRef.current) setIsLoading(false);
    }
  }, [creationMode]);

  // 组件挂载时及创作模式变化时自动加载
  useEffect(() => {
    loadDirections();
  }, [loadDirections, modeKey]);

  return {
    categories,
    isLoading,
    error,
    reload: loadDirections,
  };
}

export type { DevelopmentCategory, DevelopmentDirection };
