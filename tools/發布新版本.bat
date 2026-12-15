@echo off
chcp 65001 >nul
title 直播即時字幕 - 發布新版本
rem 開發者用:依 manifest.json 的版本號建立 GitHub Release(需要 git 與已登入的 gh)
set PYTHONIOENCODING=utf-8
python "%~dp0release.py" %*
pause
