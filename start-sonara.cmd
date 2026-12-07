@echo off
rem Starts the SONARA server and opens the app in your browser. Close this window to stop SONARA.
cd /d "%~dp0"
title SONARA
start "" cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:4870"
node server\launcher.js
pause
