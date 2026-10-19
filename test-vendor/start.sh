#!/bin/bash
# 启动模拟 ComfyUI 测试厂商(已在运行时先强杀再重启)
# 用法: ./test-vendor/start.sh [端口]   (默认 8188)
cd "$(dirname "$0")"
PORT="${1:-8188}"
export PORT
export PYTHON_PATH="${PYTHON_PATH:-python3}"
export FFMPEG_PATH="${FFMPEG_PATH:-ffmpeg}"

# 杀掉占用该端口的旧实例(按端口精确匹配,避免误杀其他 node 进程)
OLD_PID=$(lsof -ti tcp:"${PORT}" 2>/dev/null)
if [ -n "$OLD_PID" ]; then
  echo "检测到端口 ${PORT} 已被占用(PID: ${OLD_PID}),强制终止旧实例..."
  kill -9 $OLD_PID 2>/dev/null
  sleep 0.5
fi
# 兜底:清理同目录下的残留 server.js 进程
pkill -f "node .*test-vendor/server\.js" 2>/dev/null

echo "启动模拟 ComfyUI: http://127.0.0.1:${PORT}"
echo "后端 .env 配置: COMFYUI_BASE_URL=http://127.0.0.1:${PORT}"
exec node server.js
