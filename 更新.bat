@echo off
chcp 65001 >nul
title 直播即時字幕 - 更新
rem 把更新腳本複製到暫存資料夾再執行:更新時會覆蓋本資料夾的檔案(包含腳本本身)
set "UPD=%TEMP%\live-caption-update-%RANDOM%.ps1"
copy /y "%~dp0server\update.ps1" "%UPD%" >nul || (echo 找不到 server\update.ps1,請重新下載完整的擴充功能 & pause & exit /b 1)
powershell -NoProfile -ExecutionPolicy Bypass -File "%UPD%" -Root "%~dp0." & del "%UPD%" >nul 2>&1 & exit /b
