import { useState, useEffect } from 'react';
import { buildUrl, getMemberTokenFromCookie } from '../../../../shared/config/api';

export interface PresetOptions {
  steps: any[];
  randomPools: Record<string, string[]>;
}

export interface GetDramaPresetsResponse {
  success: boolean;
  data: PresetOptions;
  message?: string;
}

export async function getDramaPresetsApi(): Promise<GetDramaPresetsResponse> {
  const token = getMemberTokenFromCookie();
  const res = await fetch(buildUrl('/api/creator/character/presets/avatar'), {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json();
}

export function useDramaPresets() {
  const [avatarOptions, setAvatarOptions] = useState<PresetOptions>({ steps: [], randomPools: {} });
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    const loadPresets = async () => {
      setIsLoading(true);
      try {
        const res = await getDramaPresetsApi();
        if (res.success && res.data) {
          setAvatarOptions(res.data);
        }
      } catch (e) {
        console.error('加载短剧预设数据失败:', e);
      } finally {
        setIsLoading(false);
      }
    };
    loadPresets();
  }, []);

  return {
    avatarOptions,
    isLoadingPresets: isLoading,
  };
}
