import { useState, useCallback } from 'react';
import { useApiPreviewStore } from '@/shared/stores/apiPreviewStore';

export interface UseInstantVideoReturn {
  apiPreviewMode: boolean;
  setApiPreviewMode: (v: boolean) => void;
  videoPreviewOpen: boolean;
  setVideoPreviewOpen: (v: boolean) => void;
  videoPreviewData: any;
  setVideoPreviewData: (v: any) => void;
  videoPreviewItemId: string | null;
  setVideoPreviewItemId: (v: string | null) => void;
}

export const useInstantVideo = (): UseInstantVideoReturn => {
  const { apiPreviewEnabled, setApiPreviewEnabled } = useApiPreviewStore();

  const setApiPreviewMode = useCallback((v: boolean) => {
    setApiPreviewEnabled(v);
  }, [setApiPreviewEnabled]);

  const [videoPreviewOpen, setVideoPreviewOpen] = useState(false);
  const [videoPreviewData, setVideoPreviewData] = useState<any>(null);
  const [videoPreviewItemId, setVideoPreviewItemId] = useState<string | null>(null);

  return {
    apiPreviewMode: apiPreviewEnabled,
    setApiPreviewMode,
    videoPreviewOpen,
    setVideoPreviewOpen,
    videoPreviewData,
    setVideoPreviewData,
    videoPreviewItemId,
    setVideoPreviewItemId,
  };
};
