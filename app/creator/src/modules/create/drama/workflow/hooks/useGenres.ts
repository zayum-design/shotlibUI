import { useState, useEffect } from 'react';
import { getGenresApi, type GenreItem } from '../api/scriptApi';
import { message } from '../../../../../shared/utils/message';

export type { GenreItem };

export function useGenres() {
  const [genres, setGenres] = useState<GenreItem[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const fetchGenres = async () => {
      setLoading(true);
      try {
        const res = await getGenresApi();
        if (res.success && res.data) {
          setGenres(res.data.items || []);
        }
      } catch (e) {
        console.error('获取剧本类型失败:', e);
        message.error('获取剧本类型失败');
      } finally {
        setLoading(false);
      }
    };

    fetchGenres();
  }, []);

  return { genres, loading };
}
