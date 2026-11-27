#!/usr/bin/env bash
# 从仓库权威源组装 pilot-auto-run Claude Code 插件压缩包
# 输入：docs/skills/pilot-auto-run/（skill + references）、.claude/agents/pilot-*.md（8 个 subagent）
# 输出：dist/.claude-plugin/marketplace.json + dist/plugins/pilot-auto-run.zip（供静态托管）
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$(cd "$(dirname "${1:-$ROOT/app/creator/dist}")" 2>/dev/null && pwd)/$(basename "${1:-$ROOT/app/creator/dist}")"
SKILL_SRC="$ROOT/docs/skills/pilot-auto-run"
AGENTS_SRC="$ROOT/.claude/agents"
BUILD="$(mktemp -d)"
trap 'rm -rf "$BUILD"' EXIT

[ -f "$SKILL_SRC/SKILL.md" ] || { echo "缺少 skill 权威文件: $SKILL_SRC/SKILL.md" >&2; exit 1; }
[ -d "$SKILL_SRC/references" ] || { echo "缺少 references 目录: $SKILL_SRC/references" >&2; exit 1; }

PLUGIN="$BUILD/pilot-auto-run"
mkdir -p "$PLUGIN/.claude-plugin" "$PLUGIN/skills/pilot-auto-run" "$PLUGIN/agents"

cat > "$PLUGIN/.claude-plugin/plugin.json" <<'EOF'
{
  "name": "pilot-auto-run",
  "displayName": "shotlibUI 智能创作",
  "version": "1.0.0",
  "description": "按 pilot 14 步流程自动做剧（新建/续作），含 8 个专职 subagent：剧本审阅、观众审阅、重写、头像、多视图、场景道具、片段审阅、视频片段并行生成。",
  "author": {
    "name": "shotlibUI",
    "url": "https://ui-web.shotlib.com"
  },
  "homepage": "https://ui-web.shotlib.com",
  "license": "MIT",
  "keywords": ["shotlib", "pilot", "drama", "video"],
  "skills": ["./skills/pilot-auto-run"],
  "agents": [
    "./agents/pilot-script-reviewer.md",
    "./agents/pilot-audience-reviewer.md",
    "./agents/pilot-script-rewriter.md",
    "./agents/pilot-avatar-agent.md",
    "./agents/pilot-views-agent.md",
    "./agents/pilot-image-agent.md",
    "./agents/pilot-segment-reviewer.md",
    "./agents/pilot-video-agent.md"
  ]
}
EOF

cp "$SKILL_SRC/SKILL.md" "$PLUGIN/skills/pilot-auto-run/SKILL.md"
cp -R "$SKILL_SRC/references" "$PLUGIN/skills/pilot-auto-run/references"
cp "$AGENTS_SRC"/pilot-*.md "$PLUGIN/agents/"

# 校验插件结构
claude plugin validate "$PLUGIN" >/dev/null || {
  echo "插件校验失败（claude plugin validate）" >&2
  claude plugin validate "$PLUGIN" >&2
  exit 1
}

mkdir -p "$OUT/.claude-plugin" "$OUT/plugins"
cp "$ROOT/marketplace/.claude-plugin/marketplace.json" "$OUT/.claude-plugin/marketplace.json"
(cd "$BUILD" && zip -qr "$OUT/plugins/pilot-auto-run.zip" pilot-auto-run)

echo "插件已生成：$OUT/plugins/pilot-auto-run.zip"
echo "marketplace 已生成：$OUT/.claude-plugin/marketplace.json"
