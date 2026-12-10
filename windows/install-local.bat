@echo off
rem Adds Whisper and Kokoro, so this computer can translate and speak without the service device.
rem The models download on first use: Whisper Large V3 is 3.1 GB, Kokoro 354 MB.
cd /d "%~dp0"
rem install.bat creates .venv, or recreates it when it uses a Python other than 3.10 to 3.13.
call install.bat /nopause || goto fail
.venv\Scripts\python.exe -m pip install -r requirements-local.txt || goto fail
echo.
echo Installed. In the app, choose Process on: This computer.
pause
exit /b 0
:fail
echo.
echo Installation failed. See the messages above.
pause
exit /b 1
