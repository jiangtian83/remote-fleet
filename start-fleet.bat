@echo off
setlocal
title Remote Fleet
cd /d "%~dp0"
chcp 65001 >nul

where node >nul 2>nul
if not errorlevel 1 goto have_node
if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "PATH=%ProgramFiles(x86)%\nodejs;%PATH%"
if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "PATH=%LOCALAPPDATA%\Programs\nodejs;%PATH%"
where node >nul 2>nul
if errorlevel 1 goto no_node

:have_node
if exist "node_modules\ws\package.json" goto run
echo [RF] First run: installing dependencies (one time only, needs internet)...
call npm install --no-audit --no-fund
if not exist "node_modules\ws\package.json" goto fail_install

:run
node "fleet\index.js"
set "EXITCODE=%ERRORLEVEL%"
echo.
echo [RF] Remote Fleet stopped (exit code %EXITCODE%).
pause
exit /b %EXITCODE%

:no_node
echo [RF] Node.js was not found on this computer.
echo [RF] Please install Node.js 22 LTS first: https://nodejs.org/
echo [RF] After installing, run start-fleet.bat again.
pause
exit /b 1

:fail_install
echo [RF] Dependency installation failed. Please check your network and try again.
echo [RF] You can also run "npm install" manually in this folder.
pause
exit /b 1
