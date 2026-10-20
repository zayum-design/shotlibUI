import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

// https://vite.dev/config/
// 后端代理目标可通过 VITE_API_PROXY_TARGET 覆盖(开源版本地双端并行时指向 3001)
const apiProxy = {
  '/api': {
    target: process.env.VITE_API_PROXY_TARGET || 'http://localhost:3000',
    changeOrigin: true
  },
  '/uploads': {
    target: process.env.VITE_API_PROXY_TARGET || 'http://localhost:3000',
    changeOrigin: true
  },
}

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  // 日志开关改为运行时控制：在 src/app/main.tsx 读取 VITE_DEBUG_LOG 环境变量，
  // 生产模式（VITE_DEBUG_LOG !== 'true'）静默 console.log/info/debug，保留 warn/error
  server: {
    host: '0.0.0.0',
    port: 5175,
    proxy: apiProxy,
  },
  // vite preview(开源版 build.sh 生产模式)与 dev server 共用同一套代理
  // 端口支持 VITE_PREVIEW_PORT 覆盖:build.sh 传 5176 与 dev.sh(5175)同时运行
  preview: {
    host: '0.0.0.0',
    port: parseInt(process.env.VITE_PREVIEW_PORT || '5175', 10),
    proxy: apiProxy,
  },
})
