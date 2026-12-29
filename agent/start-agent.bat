@echo off
chcp 65001 >nul
cd /d "%~dp0\.."
where node >nul 2>nul
if errorlevel 1 (
  echo [RF] 未检测到 Node.js，请先安装 Node.js 22: https://nodejs.org
  pause
  exit /b 1
)
if not exist "node_modules" (
  echo [RF] 首次运行，正在安装依赖...
  call npm install --no-audit --no-fund
  if errorlevel 1 ( pause & exit /b 1 )
)
if not exist "agent\config.json" (
  copy /Y "agent\config.example.json" "agent\config.json" >nul
)
echo [RF] 启动被控端，连接方式见 agent\config.json 的 urls ...
node "agent\index.js"
pause
