import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

// https://vite.dev/config/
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
    // 后端代理目标可通过 VITE_API_PROXY_TARGET 覆盖(开源版本地双端并行时指向 3001)
    proxy: {
      '/api': {
        target: process.env.VITE_API_PROXY_TARGET || 'http://localhost:3000',
        changeOrigin: true
      },
      '/uploads': {
        target: process.env.VITE_API_PROXY_TARGET || 'http://localhost:3000',
        changeOrigin: true
      },
    },
  },
})
