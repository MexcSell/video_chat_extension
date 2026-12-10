@echo off
rem Builds Video Chat Assistant into a Windows .exe with PyInstaller.
rem Run on Windows with Python 3.10 to 3.13 from python.org. Produces:
rem     dist\VideoChatAssistant\VideoChatAssistant.exe   (ship the whole folder)
rem The service device's console serves this build automatically once dist\VideoChatAssistant exists.
cd /d "%~dp0"
set "CHECK=import sys; sys.exit(0 if (3, 10) <= sys.version_info[:2] <= (3, 13) else 1)"

rem Reuse install.bat's .venv (it has numpy, sounddevice, websockets), then add PyInstaller.
if not exist .venv\Scripts\python.exe call install.bat /nopause || goto fail
.venv\Scripts\python.exe -c "%CHECK%" || (echo .venv uses an unsupported Python. Delete .venv and run build.bat again. & goto fail)

.venv\Scripts\python.exe -m pip install --upgrade pip
.venv\Scripts\python.exe -m pip install "pyinstaller>=6" || goto fail

rem Clean a previous build so stale files are not shipped.
if exist build rmdir /s /q build
if exist dist rmdir /s /q dist

.venv\Scripts\python.exe -m PyInstaller --noconfirm vca_windows.spec || goto fail

if not exist dist\VideoChatAssistant\VideoChatAssistant.exe goto fail
echo.
echo Built dist\VideoChatAssistant\VideoChatAssistant.exe
echo The console's "Windows" download now serves this build.
pause
exit /b 0

:fail
echo.
echo Build failed. See the messages above.
pause
exit /b 1
