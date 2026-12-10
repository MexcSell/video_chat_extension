# PyInstaller spec for the Video Chat Assistant Windows app.
#
# Build on Windows (PyInstaller cannot cross-compile): run build.bat, or
#     pip install pyinstaller
#     pyinstaller vca_windows.spec
#
# Output: dist\VideoChatAssistant\VideoChatAssistant.exe  (a folder — ship the whole folder).
# The console's "Windows" download zips this folder and drops config.json (the service address) beside the .exe.
#
# This builds the app for processing on the service device (the default). Processing on this computer
# (faster-whisper, kokoro-onnx) is not bundled: it pulls in large native libraries that bloat and often
# break a frozen build. Users who need on-device models can still run the app from source with
# install-local.bat. See README.txt.

a = Analysis(
    ["vca_windows.py"],
    pathex=[],
    binaries=[],
    datas=[],
    hiddenimports=["sounddevice", "numpy", "websockets"],
    hookspath=[],
    runtime_hooks=[],
    excludes=[
        "test_voice_core", "pytest", "tkinter.test",
        "faster_whisper", "kokoro_onnx", "av", "onnxruntime", "torch",  # on-device models, not bundled
        "matplotlib", "pandas", "scipy", "PIL",                          # never imported; keep the build small
    ],
    noarchive=False,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="VideoChatAssistant",
    debug=False,
    strip=False,
    upx=False,
    console=False,          # a GUI app (Tkinter); no console window
    icon="icons\\app.ico" if __import__("os").path.exists("icons\\app.ico") else None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="VideoChatAssistant",
)
