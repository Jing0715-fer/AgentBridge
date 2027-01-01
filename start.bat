@echo off
setlocal
title AgentBridge v3 - Multi-Agent Workbench
if exist "%LOCALAPPDATA%\pi-node\current\node.exe" set "PATH=%LOCALAPPDATA%\pi-node\current;%LOCALAPPDATA%\pi-node;%PATH%"
cd /d "%~dp0"

if not exist "dist\server\index.js" (
  echo [AgentBridge v3] Building TypeScript server & React UI...
  call npm run build
  if errorlevel 1 (
    echo [AgentBridge v3] Build failed!
    pause
    exit /b 1
  )
)

echo [AgentBridge v3] Starting AgentBridge on http://127.0.0.1:3880 ...
start "" http://127.0.0.1:3880
node server.js
echo.
echo [AgentBridge v3] Process exited with code %ERRORLEVEL%.
pause
