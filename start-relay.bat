@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul || (
  echo [Remote Fleet] Node.js not found. Install Node.js 22 from https://nodejs.org
  pause
  exit /b 1
)
if not exist "node_modules\ws" (
  echo [Remote Fleet] Installing ws dependency...
  call npm install ws@8 --no-audit --no-fund
)
if "%RF_RELAY_PORT%"=="" set "RF_RELAY_PORT=17600"
echo.
echo [Remote Fleet] Starting relay hub on TCP %RF_RELAY_PORT% ...
echo [Remote Fleet] Allow inbound TCP %RF_RELAY_PORT% in Windows Firewall and your cloud security group.
echo [Remote Fleet] Add this host address to both peers: Settings - Manual Add Device
echo.
node relay\server.mjs
pause
