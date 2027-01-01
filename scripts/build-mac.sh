#!/usr/bin/env bash
set -euo pipefail

# 在 Apple Silicon Mac 上构建 MiracleAgents NG arm64 安装包。
# Windows/Linux 不能可靠交叉产出包含 Node 与 better-sqlite3 原生模块的 macOS Runtime。

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
METABOT_DIR="${METABOT_SOURCE_DIR:-}"

if [[ -z "$METABOT_DIR" ]]; then
  if [[ -d "$ROOT/../metabot" ]]; then
    METABOT_DIR="$(cd "$ROOT/../metabot" && pwd)"
  else
    echo "找不到 MetaBot 源码目录。请设置 METABOT_SOURCE_DIR，或把 metabot 放在 miracleagents 的同级目录。" >&2
    exit 1
  fi
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "此脚本必须在 macOS 上运行。" >&2
  exit 1
fi

if [[ "$(uname -m)" != "arm64" ]]; then
  echo "当前脚本只构建 Apple Silicon (arm64)；Intel Mac 请改用 --x64 目标。" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "未找到 Node.js。请先安装 Node.js >= 22.19.0（推荐 22 LTS 最新版）。" >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
NODE_MINOR="$(node -p 'process.versions.node.split(".")[1]')"
if (( NODE_MAJOR < 22 || (NODE_MAJOR == 22 && NODE_MINOR < 19) )); then
  echo "Node.js 版本过低：$(node -v)，需要 >= 22.19.0。" >&2
  exit 1
fi

if [[ "${SKIP_METABOT_BUILD:-0}" != "1" ]]; then
  echo "[1/4] 构建 MetaBot：$METABOT_DIR"
  cd "$METABOT_DIR"
  if [[ ! -d node_modules ]]; then
    if [[ -f package-lock.json ]]; then
      npm ci
    else
      npm install
    fi
  fi
  # 从其他架构/系统复制源码目录时，确保原生模块在当前 Mac/Node 下重建。
  npm rebuild better-sqlite3
  npm run build
  npm run build:bridge
else
  echo "[1/4] 跳过 MetaBot 构建（SKIP_METABOT_BUILD=1）"
fi

echo "[2/4] 安装 MiracleAgents 依赖"
cd "$ROOT"
if [[ ! -d node_modules ]]; then
  npm ci
fi

echo "[3/4] 运行测试、渲染构建并暂存 macOS Runtime"
npm run verify
npm run runtime:stage

echo "[4/4] 打包 arm64 DMG/ZIP"
electron-builder --mac dmg zip --arm64

echo
echo "构建完成。产物位于：$ROOT/release"
ls -lh "$ROOT"/release/*arm64.dmg "$ROOT"/release/*arm64.zip 2>/dev/null || true
