/**
 * 短视频类型预设加载 hook（仿 drama 的 useGenres）
 * 拉取 /api/creator/creative/video-types 供 step1 类型卡片/子类型/时长档/平台渲染
 */
import { useState, useEffect } from 'react';
import {
  getCreativeVideoTypesApi,
  type CreativeVideoTypesData,
} from '../api/creativeApi';
import { message } from '@/shared/utils/message';

export function useCreativeVideoTypes() {
  const [data, setData] = useState<CreativeVideoTypesData | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const fetchTypes = async () => {
      setLoading(true);
      try {
        const res = await getCreativeVideoTypesApi();
        if (res.success && res.data) {
          setData(res.data);
        }
      } catch (e) {
        console.error('获取短视频类型预设失败:', e);
        message.error('获取短视频类型预设失败');
      } finally {
        setLoading(false);
      }
    };

    fetchTypes();
  }, []);

  return { data, loading };
}
