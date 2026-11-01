import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

// 后端代理目标可通过 VITE_API_PROXY_TARGET 覆盖（与 app/creator 同约定）
const apiProxy = {
  '/api': {
    target: process.env.VITE_API_PROXY_TARGET || 'http://localhost:3000',
    changeOrigin: true,
  },
  '/uploads': {
    target: process.env.VITE_API_PROXY_TARGET || 'http://localhost:3000',
    changeOrigin: true,
  },
}

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    host: '0.0.0.0',
    port: 5178,
    proxy: apiProxy,
  },
  preview: {
    host: '0.0.0.0',
    port: 5178,
    proxy: apiProxy,
  },
})
