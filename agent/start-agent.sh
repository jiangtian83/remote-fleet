#!/usr/bin/env bash
set -e
cd "$(dirname "$0")/.."
if ! command -v node >/dev/null 2>&1; then
  echo "[RF] 需要 Node.js >= 18，请先安装: https://nodejs.org" >&2
  exit 1
fi
if [ ! -d node_modules ]; then
  echo "[RF] 首次运行，正在安装依赖..."
  npm install --no-audit --no-fund
fi
if [ ! -f agent/config.json ]; then
  cp agent/config.example.json agent/config.json
fi
echo "[RF] 启动被控端，连接方式见 agent/config.json 的 urls ..."
exec node agent/index.js
