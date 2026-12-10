"""Check the native Q&A window's pixels over another application on a composited X11 display.

Use the helper's PySide6 Python environment. For an isolated display, install Xvfb,
xauth and xcompmgr, then run from the repository root:

    xvfb-run -a sh -c 'xcompmgr -n & python tests/window_alpha.py'
"""
import json
from pathlib import Path
import select
import struct
import subprocess
import sys
import time

from PySide6.QtCore import Qt
from PySide6.QtWidgets import QApplication, QWidget


HOST = Path(__file__).resolve().parents[1] / "window-helper" / "host.py"
BLUE, RED = (64, 160, 224), (240, 40, 48)
DARK, LIGHT = (14, 17, 24), (248, 249, 251)


def send(host, **message):
    payload = json.dumps(message).encode()
    host.stdin.write(struct.pack("=I", len(payload)) + payload)
    host.stdin.flush()


def receive(host):
    if not select.select([host.stdout], [], [], 15)[0]:
        raise AssertionError("The window helper did not reply")
    size, = struct.unpack("=I", host.stdout.read(4))
    return json.loads(host.stdout.read(size))


def half(foreground, background):
    return tuple(round((f + b) / 2) for f, b in zip(foreground, background))


def wait_for_pixel(screen, expected, point=None):
    deadline = time.monotonic() + 5
    actual = None
    while time.monotonic() < deadline:
        QApplication.processEvents()
        desktop = screen.grabWindow(0).toImage()
        # On the first sample, find a flat patch of the actual window wherever the WM placed it.
        candidates = [point] if point else (
            (x, y) for y in range(32, desktop.height() - 32, 32)
            for x in range(32, desktop.width() - 32, 32))
        for x, y in candidates:
            offsets = [(0, 0)] if point else [(0, 0), (16, 0), (0, 16)]
            for dx, dy in offsets:
                actual = desktop.pixelColor(x + dx, y + dy).getRgb()[:3]
                if max(abs(a - b) for a, b in zip(actual, expected)) > 2:
                    break
            else:
                return x, y
        time.sleep(0.05)
    raise AssertionError(f"Expected {expected} at {point or 'the panel interior'}, sampled {actual}")


def main():
    app = QApplication([])
    if app.platformName() != "xcb":
        raise SystemExit("Run on a composited X11 test display.")
    screen = app.primaryScreen()
    backdrop = QWidget()
    backdrop.setWindowFlags(Qt.WindowType.FramelessWindowHint)
    backdrop.setStyleSheet(f"background:rgb{BLUE}")
    backdrop.showFullScreen()
    wait_for_pixel(screen, BLUE, (32, 32))

    with subprocess.Popen([sys.executable, HOST], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as host:
        try:
            assert receive(host) == {"type": "ready"}
            send(host, type="init", settings={"opacity": 0.5})
            sync = receive(host)
            assert sync["cmd"] == {"type": "offscreen", "cmd": {"type": "sync"}}
            send(host, type="reply", id=sync["id"], result={"ok": True})
            point = wait_for_pixel(screen, half(DARK, BLUE))

            backdrop.setStyleSheet(f"background:rgb{RED}")
            wait_for_pixel(screen, half(DARK, RED), point)
            for opacity, expected in [(0, RED), (0.5, half(LIGHT, RED)), (1, LIGHT)]:
                send(host, type="settings", settings={"opacity": opacity, "theme": "light"})
                wait_for_pixel(screen, expected, point)
        finally:
            host.stdin.close()
            try:
                host.wait(timeout=5)
            except subprocess.TimeoutExpired:
                host.kill()
                raise
        assert host.returncode == 0
    print("The native window shows the live backdrop at the saved opacity and after slider changes.")


if __name__ == "__main__":
    main()
