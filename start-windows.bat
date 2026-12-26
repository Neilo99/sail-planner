@echo off
rem Double-click to start the sailing dashboard.
rem
rem To add the boat's wind instrument, put your gateway's setting between the quotes, for example:
rem   set "INSTRUMENT=--udp 2000"
rem   set "INSTRUMENT=--tcp 192.168.4.1:PORT"
rem   set "INSTRUMENT=--signalk http://localhost:3000"
set "INSTRUMENT="

cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Get the LTS version from https://nodejs.org and try again.
  pause
  exit /b 1
)
start "" /b cmd /c "timeout /t 2 /nobreak >nul & start "" http://localhost:8080"
echo Keep this window open while you use the dashboard.
node local.mjs %INSTRUMENT%
pause
