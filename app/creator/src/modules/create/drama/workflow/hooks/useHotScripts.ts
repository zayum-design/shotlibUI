import { useState, useEffect } from 'react';
import { getHotScriptsApi } from '../api/scriptApi';
import { message } from '../../../../../shared/utils/message';

export interface HotScriptItem {
  title: string;
  content: string;
  clicks: number;
}

export function useHotScripts(subStyle?: string) {
  const [hotScripts, setHotScripts] = useState<HotScriptItem[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const fetchHotScripts = async () => {
      setLoading(true);
      try {
        const res = await getHotScriptsApi(subStyle);
        if (res.success && res.data) {
          setHotScripts(res.data.items || []);
        }
      } catch (e) {
        console.error('获取热门剧本失败:', e);
        message.error('获取热门剧本失败');
      } finally {
        setLoading(false);
      }
    };

    fetchHotScripts();
  }, [subStyle]);

  return { hotScripts, loading };
}
