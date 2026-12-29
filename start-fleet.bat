@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto no_node
if exist node_modules goto run
echo [RF] 首次运行，正在安装依赖（仅需一次）...
call npm install --no-audit --no-fund
if errorlevel 1 goto fail_install
:run
node fleet\index.js
pause
exit /b 0

:no_node
echo [RF] 未检测到 Node.js，请先安装 Node.js 22: https://nodejs.org
pause
exit /b 1

:fail_install
echo [RF] 依赖安装失败，请检查网络后重试
pause
exit /b 1
