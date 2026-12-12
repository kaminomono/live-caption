@echo off
chcp 65001 >nul
title 直播即時字幕 - 辨識模型比較測試
set "PY=%LOCALAPPDATA%\FWhisperGUI\venv\Scripts\python.exe"
if not exist "%PY%" (
  echo 找不到字幕服務的 Python 環境,請先執行 安裝服務啟動器.bat
  pause
  exit /b 1
)
echo 用同一段聲音比較各辨識模型的結果與速度,完成後自動開啟 HTML 報告(存在 server\bench)
echo 請先在擴充功能「停止字幕」,讓顯示卡記憶體空出來,速度與記憶體數字才準
echo 可以把影音檔拖到這個 bat 上;或在下方輸入檔案路徑 / YouTube 網址(網址會用 yt-dlp 下載第 10~20 分鐘)
echo.
set PYTHONIOENCODING=utf-8
"%PY%" -u "%~dp0asr_bench.py" %*
pause
