@echo off
rem Installs the app for processing on the service device. Needs Python 3.10 to 3.13 from python.org.
rem Python 3.14 is not supported: Kokoro (kokoro-onnx) has no release for it.
rem install-local.bat calls this with /nopause.
cd /d "%~dp0"
set "CHECK=import sys; sys.exit(0 if (3, 10) <= sys.version_info[:2] <= (3, 13) else 1)"

if not exist .venv\Scripts\python.exe goto makevenv
.venv\Scripts\python.exe -c "%CHECK%" && goto venvready
echo The existing .venv uses an unsupported Python version. Recreating it.
rmdir /s /q .venv
if not exist .venv goto makevenv
echo Could not delete the old .venv folder. Close the app and run this again.
goto fail

:makevenv
if exist .venv rmdir /s /q .venv
call :findpython || goto nopython
echo Using %PY%
%PY% -m venv .venv || goto fail

:venvready
.venv\Scripts\python.exe -m pip install --upgrade pip
.venv\Scripts\python.exe -m pip install -r requirements.txt || goto fail
.venv\Scripts\python.exe -c "import tkinter, sounddevice" || goto fail
if /i "%~1"=="/nopause" exit /b 0
echo.
echo Installed. Start the app with start.bat.
echo To also process on this computer, run install-local.bat.
pause
exit /b 0

rem Sets PY to the newest Python from 3.13 down to 3.10.
:findpython
for %%v in (3.13 3.12 3.11 3.10) do (
  py -%%v -c "%CHECK%" >nul 2>nul && (
    set "PY=py -%%v"
    exit /b 0
  )
)
python -c "%CHECK%" >nul 2>nul && (
  set "PY=python"
  exit /b 0
)
exit /b 1

:nopython
echo.
echo No Python 3.10 to 3.13 was found. Python 3.14 is not supported yet.
echo Install Python 3.13 from python.org with "tcl/tk and IDLE" selected, then run install.bat again.
echo It can stay installed next to Python 3.14.
if /i not "%~1"=="/nopause" pause
exit /b 1

:fail
echo.
echo Installation failed. See the messages above.
if /i not "%~1"=="/nopause" pause
exit /b 1
