@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
title 直播即時字幕 - 安裝 / 修復環境與服務啟動器
set "APP=%LOCALAPPDATA%\FWhisperGUI"
set "VENV=%APP%\venv"
set "PY=%VENV%\Scripts\python.exe"

echo ================================================
echo  直播即時字幕 安裝 / 修復
echo  執行環境與 FWhisperGUI 共用: %VENV%
echo ================================================
echo  [1] 檢查並安裝缺少的項目(預設,10 秒後自動選擇)
echo  [2] 強制重新安裝全部套件(環境異常時使用)
choice /C 12 /T 10 /D 1 /N /M "請選擇 [1/2]: "
set "REPAIR="
if errorlevel 2 set "REPAIR=--repair"
echo.
echo  是否安裝 Haas-JA 日文辨識引擎?(日文最快最準,需 Vulkan 顯示卡驅動,約 700MB)
echo  [Y] 安裝 / 更新   [N] 不安裝(預設,10 秒後自動選擇)
choice /C YN /T 10 /D N /N /M "請選擇 [Y/N]: "
set "HAAS="
if not errorlevel 2 set "HAAS=--haas"
echo.
echo  是否安裝 Cohere Transcribe 2 辨識引擎?(14 種語言,日文準確度高、沒人聲時不易亂出字,約 2.5GB)
echo  [Y] 安裝 / 更新   [N] 不安裝(預設,10 秒後自動選擇)
choice /C YN /T 10 /D N /N /M "請選擇 [Y/N]: "
set "COHERE="
if not errorlevel 2 set "COHERE=1"
echo.
echo  是否安裝人聲分離?(歌回、背景音樂大聲時先去掉伴奏再辨識;onnxruntime 約 300MB + 模型 66MB)
echo  [Y] 安裝 / 更新   [N] 不安裝(預設,10 秒後自動選擇)
choice /C YN /T 10 /D N /N /M "請選擇 [Y/N]: "
set "SEP="
if not errorlevel 2 set "SEP=1"
echo.
echo  是否下載 llama-server(本地 AI 翻譯「內建啟動」用,依顯示卡選 CUDA / Vulkan / CPU 版,約 200~700MB)?
echo  [Y] 下載 / 更新   [N] 不下載(預設,10 秒後自動選擇;之後也可在設定頁下載)
choice /C YN /T 10 /D N /N /M "請選擇 [Y/N]: "
set "LLAMA="
if not errorlevel 2 set "LLAMA=1"
echo.

echo [1/3] 檢查 Python 虛擬環境
if exist "%PY%" (
  "%PY%" -c "import sys, venv" >nul 2>&1
  if errorlevel 1 (
    echo    虛擬環境已損壞^(可能是系統 Python 被移除或升級^),重新建立...
    rmdir /s /q "%VENV%"
  ) else (
    echo    ✓ 虛擬環境正常
    goto :have_venv
  )
)
call :find_python
if not defined SYSPY (
  echo    找不到 Python 3.9 以上版本,使用 winget 安裝 Python 3.12^(可能會跳出授權視窗^)...
  where winget >nul 2>&1
  if errorlevel 1 (
    echo    ✗ 找不到 winget,請手動安裝 Python: https://www.python.org/downloads/
    echo      安裝時請勾選 Add python.exe to PATH,完成後重新執行本檔。
    pause
    exit /b 1
  )
  winget install -e --id Python.Python.3.12 --scope user --accept-package-agreements --accept-source-agreements
  call :find_python
)
if not defined SYSPY (
  echo    ✗ 安裝後仍找不到 Python,請重新開機或手動安裝後再執行本檔。
  pause
  exit /b 1
)
echo    使用 !SYSPY! 建立虛擬環境...
if not exist "%APP%" mkdir "%APP%"
"!SYSPY!" -m venv "%VENV%"
if errorlevel 1 (
  echo    ✗ 建立虛擬環境失敗^(請確認 Python 安裝時有包含 pip / venv^)
  pause
  exit /b 1
)
echo    ✓ 虛擬環境已建立

:have_venv
echo.
echo [2/3] 檢查 / 安裝套件
set PYTHONIOENCODING=utf-8
"%PY%" "%~dp0setup_env.py" %REPAIR% %HAAS%
if errorlevel 1 (
  pause
  exit /b 1
)
if defined COHERE (
  echo    ── Cohere Transcribe 2
  "%PY%" "%~dp0setup_cohere.py"
  if errorlevel 1 echo    ⚠ Cohere Transcribe 2 安裝失敗,不影響字幕服務;可稍後重新執行本檔
)
if defined SEP (
  echo    ── 人聲分離
  "%PY%" "%~dp0setup_sep.py"
  if errorlevel 1 echo    ⚠ 人聲分離安裝失敗,不影響字幕服務;可稍後重新執行本檔
)
if defined LLAMA (
  echo    ── llama-server
  "%PY%" "%~dp0llama_get.py"
  if errorlevel 1 echo    ⚠ llama-server 下載失敗,不影響字幕服務;可稍後在設定頁重新下載
)
echo.
echo [3/3] 註冊服務啟動器
"%PY%" "%~dp0install_host.py"
if errorlevel 1 (
  echo    ✗ 註冊失敗
  pause
  exit /b 1
)
echo.
echo 完成。之後在擴充功能按「開始字幕」就會自動啟動字幕服務。
echo 若移動了擴充功能資料夾,或環境出問題,重新執行本檔即可。
pause
exit /b 0

:find_python
rem 依序嘗試 py 啟動器、PATH 上的 python、使用者安裝目錄;排除 Microsoft Store 的假 python
set "SYSPY="
for %%C in ("py -3" "python") do (
  if not defined SYSPY (
    for /f "usebackq delims=" %%P in (`%%~C -c "import sys,venv,ensurepip;print(sys.executable) if sys.version_info>=(3,9) else exit(1)" 2^>nul`) do set "SYSPY=%%P"
  )
)
if not defined SYSPY (
  for /d %%D in ("%LOCALAPPDATA%\Programs\Python\Python3*") do (
    if exist "%%D\python.exe" set "SYSPY=%%D\python.exe"
  )
)
exit /b 0
