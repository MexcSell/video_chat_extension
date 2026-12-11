@echo off
rem Starts Questions and answers. It runs in the notification area: look for its icon next to the clock.
cd /d "%~dp0"
if not exist .venv\Scripts\pythonw.exe goto install
.venv\Scripts\python.exe -c "import soundcard, pystray, PIL" >nul 2>nul || goto install
goto start
:install
call install-qa.bat /nopause || exit /b 1
:start
start "" .venv\Scripts\pythonw.exe vca_qa.py
