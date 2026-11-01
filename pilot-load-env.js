/**
 * pilot.sh stable 专用 env 预加载器（node -r 在启动主程序前加载）
 *
 * 背景：stable 的 env 由 backend/.env.stable 提供（AI Key/厂商地址等），但
 * @nestjs/config 的文件选择由 NODE_ENV 硬编码（production 固定读 .env），
 * 且 build-stable.sh 生成 .env.stable 时把 DB_DATABASE/PORT/REDIS_DB/LOG_DIR
 * 改写成了 stable 环境自己的值（shotlib_local_stable/3003/db3/logs/stable）。
 * load-stable-env.js 用 dotenv override 语义会让文件值盖过一切进程注入——
 * pilot-stable 直接用它就会撞上 stable 环境的库/端口，所以 pilot 用自己的预载器：
 *
 * 1) 非 override 方式注入 backend/.env.stable 的键（缺 key 时兜底 .env，由 nest 读取）
 * 2) 最后钉死 pilot-stable 的运行时隔离键（进程级赋值，最高优先级，不被任何文件覆盖）
 *
 * 由 pilot.sh 注入：PILOT_BACKEND_DIR / PILOT_DB_NAME / PILOT_BACKEND_PORT /
 * PILOT_REDIS_DB / PILOT_LOG_DIR。
 */
const path = require('path')

const backendDir = process.env.PILOT_BACKEND_DIR
if (!backendDir) {
  console.error('[pilot-load-env] 缺少 PILOT_BACKEND_DIR 注入,应由 pilot.sh 启动')
  process.exit(1)
}

// 以 createRequire 定位 backend/node_modules 里的 dotenv（本文件在仓库根，无自身依赖）
const req = require('module').createRequire(path.join(backendDir, 'package.json'))
try {
  // 复用 stable 配置（AI Key/厂商地址等）；override:false = 不盖已有进程注入
  req('dotenv').config({ path: path.join(backendDir, '.env.stable'), override: false })
} catch (e) {
  console.warn('[pilot-load-env] 读取 .env.stable 失败（继续，由 nest 读 .env 兜底）:', e.message)
}

// 钉死 pilot-stable 隔离键（最后赋值，最高优先级）
process.env.NODE_ENV = 'production'
process.env.DB_DATABASE = process.env.PILOT_DB_NAME
process.env.PORT = String(process.env.PILOT_BACKEND_PORT)
process.env.REDIS_DB = String(process.env.PILOT_REDIS_DB)
process.env.LOG_DIR = process.env.PILOT_LOG_DIR || 'logs/pilot-stable'
console.log('[pilot-load-env] pilot-stable 环境就绪:', {
  DB_DATABASE: process.env.DB_DATABASE,
  PORT: process.env.PORT,
  REDIS_DB: process.env.REDIS_DB,
  LOG_DIR: process.env.LOG_DIR,
})
