#!/usr/bin/env bash
# Remote Fleet 一体端：装在哪台电脑，哪台就能控别人也能被控
set -e
cd "$(dirname "$0")"
# WSLg 的 Wayland 合成器与 xcap/libwayshot 不兼容（UnsupportedVersion 会让 Rust 直接 abort），
# 但 WSLg 同时提供 XWayland（DISPLAY=:0），强制切到 X11 后端即可正常截图
if grep -qi microsoft /proc/version 2>/dev/null || [ -n "${WSL_DISTRO_NAME:-}" ]; then
  if [ -n "${WAYLAND_DISPLAY:-}" ] || [ "${XDG_SESSION_TYPE:-}" = "wayland" ]; then
    unset WAYLAND_DISPLAY
    export XDG_SESSION_TYPE=x11
    echo "[RF] 检测到 WSL，已切换为 X11 截图后端（XWayland）"
  fi
fi
if ! command -v node >/dev/null 2>&1; then
  echo "[RF] 未检测到 Node.js，请先安装 Node.js 22: https://nodejs.org"
  exit 1
fi
if [ ! -d node_modules ]; then
  echo "[RF] 首次运行，正在安装依赖（仅需一次）..."
  npm install --no-audit --no-fund
fi
exec node fleet/index.js
