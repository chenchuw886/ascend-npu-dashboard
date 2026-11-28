@echo off
setlocal
cd /d "%~dp0"
if "%PORT%"=="" set PORT=8787
if "%POLL_MS%"=="" set POLL_MS=3000
echo Starting NPU Dashboard on http://127.0.0.1:%PORT% (poll=%POLL_MS%ms) ...
node server.js
pause
