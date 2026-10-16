import { useState, useRef, useCallback } from 'react';

export interface PreviewRequestData {
  endpoint: string;
  body: any;
  apiDocUrl?: string;
}

export interface UsePreviewRequestOptions {
  enabled: boolean;
  fetchPreview?: (endpoint: string, body: any) => Promise<any>;
}

/** 请求预览被取消时的返回值标记 */
export const PREVIEW_CANCELLED = Symbol('PREVIEW_CANCELLED');

/** 判断是否为预览取消标记 */
export function isPreviewCancelled(value: unknown): value is typeof PREVIEW_CANCELLED {
  return value === PREVIEW_CANCELLED;
}

export function usePreviewRequest(options: UsePreviewRequestOptions) {
  const { enabled, fetchPreview } = options;
  const [isOpen, setIsOpen] = useState(false);
  const [data, setData] = useState<any>(null);
  const pendingActionRef = useRef<(() => Promise<any> | any) | null>(null);
  const pendingResolveRef = useRef<((value: any) => void) | null>(null);
  const pendingRejectRef = useRef<((reason?: any) => void) | null>(null);

  const previewRequest = useCallback(
    async (requestData: PreviewRequestData | PreviewRequestData[], action: () => Promise<any> | any) => {
      if (!enabled) {
        return action();
      }

      let previewData: any = requestData;

      if (fetchPreview) {
        if (Array.isArray(requestData)) {
          // 批量请求：并行获取所有 preview
          const results = await Promise.all(
            requestData.map(async (req) => {
              if (!req.endpoint) return req;
              try {
                const response = await fetchPreview(req.endpoint, req.body);
                if (response?.success && response.data?.preview) {
                  return response.data.preview;
                }
              } catch {
                // fallback
              }
              return req;
            })
          );
          previewData = results;
        } else if (requestData.endpoint) {
          try {
            const response = await fetchPreview(requestData.endpoint, requestData.body);
            if (response?.success && response.data?.preview) {
              previewData = response.data.preview;
            }
          } catch {
            // fallback to original data
          }
        }
      }

      setData(previewData);
      pendingActionRef.current = action;
      setIsOpen(true);

      return new Promise<any>((resolve, reject) => {
        pendingResolveRef.current = resolve;
        pendingRejectRef.current = reject;
      });
    },
    [enabled, fetchPreview]
  );

  const handleSend = useCallback(async () => {
    setIsOpen(false);
    if (pendingActionRef.current) {
      try {
        const result = await pendingActionRef.current();
        pendingResolveRef.current?.(result);
      } catch (e) {
        pendingRejectRef.current?.(e);
      } finally {
        pendingActionRef.current = null;
        pendingResolveRef.current = null;
        pendingRejectRef.current = null;
      }
    }
    setData(null);
  }, []);

  const handleCancel = useCallback(() => {
    setIsOpen(false);
    // 用户取消时不 reject，避免 fire-and-forget 调用点出现未捕获的 Promise 拒绝
    pendingResolveRef.current?.(PREVIEW_CANCELLED);
    pendingActionRef.current = null;
    pendingResolveRef.current = null;
    pendingRejectRef.current = null;
    setData(null);
  }, []);

  return {
    isOpen,
    data,
    previewRequest,
    handleSend,
    handleCancel,
  };
}
