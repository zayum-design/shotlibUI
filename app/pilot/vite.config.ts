import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import { createReadStream, existsSync, statSync } from 'fs'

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
}

/**
 * 本地 uploads 兜底（仅 dev/preview server）：
 * 后端 nest tsc 编译保留源码结构（dist/src/main.js），其静态挂载 join(__dirname,'..','uploads')
 * 指向 backend/dist/uploads（不存在），而写入口径是 cwd/uploads=backend/uploads——读写错位导致
 * /uploads/* 全部 404（图片/视频不显示）。前端无法改后端，这里 dev server 直接从
 * 仓库 backend/uploads 提供 /uploads，命不中的路径放行给后端代理。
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
    name: 'pilot-local-uploads',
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
