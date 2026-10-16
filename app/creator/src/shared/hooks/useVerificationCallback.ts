import { useEffect } from 'react';
import { completeVerification } from '../api/userMaterialApi';

const GROUP_ID_KEY = 'seedance_group_id';
const VERIFIED_KEY = 'seedance_verified';

/**
 * 全局 Hook：在 App 根组件挂载时检测 URL 中的真人验证回调参数
 * 火山引擎 H5 验证完成后会重定向到 CallbackURL，携带 bytedToken 和 resultCode
 *
 * 使用 localStorage（跨标签页共享），确保 popup 窗口回调后主窗口能读取到 groupId
 */
export function useVerificationCallback() {
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const bytedToken = params.get('bytedToken');
    const resultCode = params.get('resultCode');

    if (bytedToken && resultCode) {
      // 清理 URL 参数
      const url = new URL(window.location.href);
      url.searchParams.delete('bytedToken');
      url.searchParams.delete('resultCode');
      url.searchParams.delete('algorithmBaseRespCode');
      url.searchParams.delete('reqMeasureInfoValue');
      url.searchParams.delete('verify_type');
      window.history.replaceState({}, '', url.toString());

      completeVerification(bytedToken, resultCode)
        .then((res) => {
          if (res.success && res.data?.groupId) {
            localStorage.setItem(GROUP_ID_KEY, res.data.groupId);
            localStorage.setItem(VERIFIED_KEY, 'true');
            // 如果是 popup 窗口，自动关闭
            if (window.opener) {
              window.close();
            }
          }
        })
        .catch((err) => {
          console.error('验证回调处理失败:', err);
        });
    }
  }, []);
}

export function getVerifiedGroupId(): string | null {
  return localStorage.getItem(GROUP_ID_KEY);
}

export function clearVerificationState(): void {
  localStorage.removeItem(GROUP_ID_KEY);
  localStorage.removeItem(VERIFIED_KEY);
}
