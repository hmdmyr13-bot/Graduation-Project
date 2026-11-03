@echo off
title ICRS - Intelligent Classroom Reservation System
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Download it from https://nodejs.org ^(version 22.13 or newer^).
  pause
  exit /b 1
)
node --no-warnings server.js --open
pause
