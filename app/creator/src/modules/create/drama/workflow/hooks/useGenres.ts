import { useState, useEffect } from 'react';
import { getGenresApi, type GenreItem } from '../api/scriptApi';
import { message } from '../../../../../shared/utils/message';

export type { GenreItem };

/**
 * 剧本类型（题材）列表。
 * @param creationMode 创作模式（项目级）：三模式题材库完全隔离（2026-11-29）——
 *   story→电影题材库、mood→氛围题材库、drama/缺省→付费短剧题材库；模式变化时重新加载。
 */
/** 三种合法创作模式（缺省/未知一律按 drama 处理，与后端一致） */
export type GenreMode = 'drama' | 'story' | 'mood';

export function useGenres(creationMode?: string) {
  const [genres, setGenres] = useState<GenreItem[]>([]);
  const [loading, setLoading] = useState(false);
  /** 当前 genres 列表实际属于哪个模式（三模式题材库隔离后，调用方据此判断列表是否可用于当前模式） */
  const [loadedMode, setLoadedMode] = useState<GenreMode | null>(null);

  useEffect(() => {
    // 取消标志：模式快速切换时，旧请求晚到不得覆盖新模式的题材库
    let cancelled = false;
    const fetchGenres = async () => {
      setLoading(true);
      try {
        const res = await getGenresApi(creationMode);
        if (cancelled) return;
        if (res.success && res.data) {
          setGenres(res.data.items || []);
          setLoadedMode(creationMode === 'story' || creationMode === 'mood' ? creationMode : 'drama');
        }
      } catch (e) {
        if (cancelled) return;
        console.error('获取剧本类型失败:', e);
        message.error('获取剧本类型失败');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    fetchGenres();
    return () => {
      cancelled = true;
    };
  }, [creationMode]);

  return { genres, loading, loadedMode };
}
