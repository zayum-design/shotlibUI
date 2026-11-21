import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import { createReadStream, existsSync, statSync } from 'fs'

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

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
}

/**
 * 本地 uploads 兜底（dev/preview server）：
 * 后端 nest tsc 编译保留源码结构（dist/src/main.js），其静态挂载 join(__dirname,'..','uploads')
 * 指向 backend/dist/uploads（不存在），而写入口径是 cwd/uploads=backend/uploads——读写错位导致
 * /uploads/* 全部 404（图片/视频不显示）。后端文件禁改，这里 dev server 直接从仓库
 * backend/uploads 提供 /uploads，命不中的路径放行给后端代理。
 * （与 pilot 独立版 vite.config 同款，来源：pilot 整合时并入）
 */
function serveLocalUploads(): Plugin {
  const uploadsRoot = path.resolve(__dirname, '../../backend/uploads')
  const handler = (req: any, res: any, next: () => void) => {
    const urlPath = decodeURIComponent((req.url || '').split('?')[0])
    const file = path.normalize(path.join(uploadsRoot, urlPath))
    // 路径穿越防护：规范化后必须仍位于 uploadsRoot 内
    if (!file.startsWith(uploadsRoot) || !existsSync(file) || !statSync(file).isFile()) {
      next()
      return
    }
    res.setHeader('Content-Type', MIME[path.extname(file).toLowerCase()] || 'application/octet-stream')
    createReadStream(file).pipe(res)
  }
  return {
    name: 'creator-local-uploads',
    configureServer(server) {
      server.middlewares.use('/uploads', handler)
    },
    configurePreviewServer(server) {
      server.middlewares.use('/uploads', handler)
    },
  }
}

export default defineConfig({
  plugins: [react(), serveLocalUploads()],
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
