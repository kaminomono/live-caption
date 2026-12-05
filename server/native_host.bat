@echo off
rem Native Messaging entry for Chrome. Do not run directly and do not print anything.
"%LOCALAPPDATA%\FWhisperGUI\venv\Scripts\python.exe" -u "%~dp0native_host.py" %*
