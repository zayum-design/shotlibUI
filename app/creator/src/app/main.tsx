/**
 * 开源版入口（由 oss-sync 整文件替换）
 * 与商业版的差异：无登录初始化（AuthInitializer / AuthLoadingGuard / LoginModal）、
 * 无邀请码捕获
 */
import { StrictMode, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
// 必须最先引入:非安全上下文(局域网 IP)下 crypto.randomUUID 缺失的兜底
import '@/shared/utils/cryptoPolyfill'
import './index.css'
import AppRouter from './AppRouter.tsx'
import { useThemeStore } from '@/shared/stores/themeStore'

// ========== 控制台日志开关（运行时，由 .env 的 VITE_DEBUG_LOG 控制） ==========
// VITE_DEBUG_LOG !== 'true' 时（生产模式）静默 console.log/info/debug，
// 保留 console.warn/error 便于线上排查；开发模式（VITE_DEBUG_LOG=true）保留全部日志
if (import.meta.env.VITE_DEBUG_LOG !== 'true') {
  console.log = () => {};
  console.info = () => {};
  console.debug = () => {};
}

// ========== 在 React 渲染前初始化主题（避免闪烁） ==========
(function initThemeBeforeRender() {
  const fallback = typeof localStorage !== 'undefined'
    ? localStorage.getItem('cc_theme_fallback')
    : null;
  const theme = fallback === 'light' || fallback === 'dark' ? fallback : 'dark';
  document.documentElement.setAttribute('data-theme', theme);
})();

// 主题初始化组件（开源版无登录态：首访直接用本地兜底主题，不从服务端加载）
const ThemeInitializer = () => {
  const { isLoaded } = useThemeStore();

  useEffect(() => {
    if (isLoaded) return;
    const fallback = typeof localStorage !== 'undefined'
      ? localStorage.getItem('cc_theme_fallback')
      : null;
    if (fallback === 'light' || fallback === 'dark') {
      useThemeStore.setState({ theme: fallback, isLoaded: true });
    } else {
      useThemeStore.setState({ isLoaded: true });
    }
  }, [isLoaded]);

  return null;
};

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeInitializer />
    <AppRouter />
  </StrictMode>,
)
