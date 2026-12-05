@echo off
chcp 65001 >nul
title 直播即時字幕 - 轉錄服務
set "PY=%LOCALAPPDATA%\FWhisperGUI\venv\Scripts\python.exe"
if not exist "%PY%" (
  echo 找不到 FWhisperGUI 的 Python 環境:
  echo   %PY%
  echo 請先執行 安裝服務啟動器.bat 安裝環境後再執行本檔。
  pause
  exit /b 1
)
"%PY%" -c "import websockets" 2>nul
if errorlevel 1 (
  echo 首次執行:安裝 websockets 套件到 FWhisperGUI 環境...
  "%PY%" -m pip install "websockets>=12"
  if errorlevel 1 ( echo websockets 安裝失敗 & pause & exit /b 1 )
)
set PYTHONIOENCODING=utf-8
"%PY%" -u "%~dp0live_caption_server.py"
pause
