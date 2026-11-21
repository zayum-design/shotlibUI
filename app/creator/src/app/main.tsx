/**
 * 开源版入口
 * 与商业版的差异：无邀请码捕获；登录初始化改为轻量版
 * （GET /api/auth/me 恢复登录态 + 401 统一登出监听）
 */
import { StrictMode, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
// 必须最先引入:非安全上下文(局域网 IP)下 crypto.randomUUID 缺失的兜底
import '@/shared/utils/cryptoPolyfill'
import './index.css'
import AppRouter from './AppRouter.tsx'
import { useThemeStore } from '@/shared/stores/themeStore'
import { useAuthStore } from '@/shared/stores/authStore'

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

// ========== 登录态初始化（会员体系） ==========
// 1) GET /api/auth/me 恢复登录态（cookie 里的 member_token 有效则保持登录）
// 2) 注册 401 监听：任意接口返回 401 时统一强制登出（apiRequest/loggedFetch 派发事件）
useAuthStore.getState().startAuthWatch()
void useAuthStore.getState().init()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ThemeInitializer />
    <AppRouter />
  </StrictMode>,
)
