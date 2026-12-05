@echo off
chcp 65001 >nul
set "PY=%LOCALAPPDATA%\FWhisperGUI\venv\Scripts\python.exe"
"%PY%" "%~dp0install_host.py" --uninstall
pause
