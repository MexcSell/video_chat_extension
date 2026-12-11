@echo off
rem Installs Questions and answers (vca_qa.py): what install.bat installs, and the packages in requirements-qa.txt.
cd /d "%~dp0"
call install.bat /nopause || goto fail
.venv\Scripts\python.exe -m pip install -r requirements-qa.txt || goto fail
.venv\Scripts\python.exe -c "import tkinter, soundcard, pystray, PIL, websockets, numpy" || goto fail
if /i "%~1"=="/nopause" exit /b 0
echo.
echo Installed. Start Questions ^& answers with start-qa.bat.
pause
exit /b 0

:fail
echo.
echo Installation failed. See the messages above.
if /i not "%~1"=="/nopause" pause
exit /b 1
