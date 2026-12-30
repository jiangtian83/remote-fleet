#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "[Remote Fleet] Node.js not found. Install Node.js 22 from https://nodejs.org"
  exit 1
fi
if [ ! -d node_modules/ws ]; then
  echo "[Remote Fleet] Installing ws dependency..."
  npm install ws@8 --no-audit --no-fund
fi
PORT="${RF_RELAY_PORT:-17600}"
echo "[Remote Fleet] Starting relay hub on TCP ${PORT} ..."
echo "[Remote Fleet] Allow inbound TCP ${PORT} in firewall / cloud security group."
echo "[Remote Fleet] Add this host address to both peers: Settings -> Manual Add Device"
exec node relay/server.mjs
