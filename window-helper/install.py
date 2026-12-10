"""Install the transparent Q&A window for this desktop user."""

import argparse
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile
import venv


HOST = "com.video_chat_assistant.window"
SOURCE = Path(__file__).resolve().parent


def extension_id(value):
    if not re.fullmatch(r"[a-p]{32}", value):
        raise argparse.ArgumentTypeError("copy the 32-letter Video Chat Assistant ID from chrome://extensions")
    return value


def locations():
    """The program directory and browser user data directories for this OS."""
    if sys.platform == "win32":
        return Path(os.environ["LOCALAPPDATA"]) / "Video Chat Assistant" / "window", []
    if sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
        return base / "Video Chat Assistant" / "window", [base / "Google" / "Chrome", base / "Chromium"]
    if sys.platform.startswith("linux"):
        data = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share")
        config = Path(os.environ.get("CHROME_CONFIG_HOME") or os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
        return data / "video-chat-assistant" / "window", [config / "google-chrome", config / "chromium"]
    raise SystemExit("The desktop window supports Windows, macOS and Linux.")


def write(path, data, executable=False):
    """Replace the complete file, including an existing registration on upgrade."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as file:
        pending = Path(file.name)
        file.write(data)
    try:
        if executable:
            pending.chmod(0o700)
        pending.replace(path)
    finally:
        pending.unlink(missing_ok=True)


def install(ids):
    directory, profiles = locations()
    # In the download, window-helper sits inside the unpacked extension.
    panel = SOURCE.parent / "panel-ui.js"
    if not panel.is_file():
        panel = SOURCE.parent / "extension" / "panel-ui.js"
    assets = [SOURCE / name for name in ("host.py", "window.js", "panel.html")] + [panel]
    for asset in assets:
        if not asset.is_file():
            raise SystemExit(f"Missing {asset.name}. Extract the complete extension download and try again.")

    env = directory / "venv"
    python = env / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
    print(f"Installing the desktop window in {directory}", flush=True)
    venv.EnvBuilder(with_pip=True).create(env)
    subprocess.run([python, "-m", "pip", "install", "--only-binary=:all:", "PySide6>=6.7,<7"], check=True)
    subprocess.run([python, "-c", "from PySide6 import QtWebEngineWidgets, QtWebChannel"], check=True)
    for asset in assets:
        write(directory / asset.name, asset.read_bytes())

    if sys.platform == "win32":
        launcher = directory / "launch.bat"
        write(launcher, b'@echo off\r\n"%~dp0venv\\Scripts\\python.exe" -u "%~dp0host.py" %*\r\n')
    else:
        launcher = directory / "launch"
        command = f'exec {shlex.quote(str(python))} -u {shlex.quote(str(directory / "host.py"))} "$@"'
        write(launcher, f"#!/bin/sh\n{command}\n".encode(), executable=True)

    manifest = json.dumps({
        "name": HOST,
        "description": "Video Chat Assistant Q&A window",
        "path": str(launcher),
        "type": "stdio",
        "allowed_origins": [f"chrome-extension://{id_}/" for id_ in dict.fromkeys(ids)],
    }, indent=2).encode() + b"\n"
    if sys.platform == "win32":
        import winreg
        path = directory / f"{HOST}.json"
        write(path, manifest)
        for browser in (r"Google\Chrome", "Chromium"):
            with winreg.CreateKey(winreg.HKEY_CURRENT_USER, rf"Software\{browser}\NativeMessagingHosts\{HOST}") as key:
                winreg.SetValueEx(key, "", 0, winreg.REG_SZ, str(path))
    else:
        for profile in profiles:
            write(profile / "NativeMessagingHosts" / f"{HOST}.json", manifest)
    print('Installed. In Video Chat Assistant, click "Open in own window".')


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("extension_id", type=extension_id, nargs="+", help="Video Chat Assistant ID from chrome://extensions")
    try:
        install(parser.parse_args().extension_id)
    except (OSError, subprocess.CalledProcessError) as exc:
        sys.exit(f"Installation failed: {exc}")
