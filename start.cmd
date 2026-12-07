@echo off
setlocal
cd /d "%~dp0"
set "GOBAN_NODE="
for /f "delims=" %%I in ('where node.exe 2^>nul') do if not defined GOBAN_NODE set "GOBAN_NODE=%%I"
if not defined GOBAN_NODE if exist "C:\Users\ANS\AppData\Local\Kiro-Cli\node.exe" set "GOBAN_NODE=C:\Users\ANS\AppData\Local\Kiro-Cli\node.exe"
if not defined GOBAN_NODE if exist "%LOCALAPPDATA%\Kiro-Cli\node.exe" set "GOBAN_NODE=%LOCALAPPDATA%\Kiro-Cli\node.exe"
if not defined GOBAN_NODE (
  echo Install Node.js 22 or newer and add node.exe to PATH.
  pause
  exit /b 1
)
"%GOBAN_NODE%" app\server\server.js --setup --open
if errorlevel 1 pause
