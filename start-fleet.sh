#!/usr/bin/env bash
# Remote Fleet 一体端：装在哪台电脑，哪台就能控别人也能被控
set -e
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "[RF] 未检测到 Node.js，请先安装 Node.js 22: https://nodejs.org"
  exit 1
fi
if [ ! -d node_modules ]; then
  echo "[RF] 首次运行，正在安装依赖（仅需一次）..."
  npm install --no-audit --no-fund
fi
exec node fleet/index.js
