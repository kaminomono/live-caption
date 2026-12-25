@echo off
chcp 65001 >nul
title 直播即時字幕 - 自動測試
cd /d "%~dp0.."
set "Q="
if "%~1"=="快速" set "Q=--quick"
where py >nul 2>&1 && (py -3 tests\run.py %Q%) || (python tests\run.py %Q%)
echo.
pause
