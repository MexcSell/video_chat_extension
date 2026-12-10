"""Show the extension's Q&A panel in a translucent native desktop window."""
import os
from pathlib import Path
import struct
import sys
from threading import Thread

from PySide6.QtCore import QObject, QRect, Qt, QTimer, QUrl, Signal, Slot
from PySide6.QtGui import QCursor, QKeySequence, QShortcut
from PySide6.QtWebChannel import QWebChannel
from PySide6.QtWebEngineCore import QWebEnginePage, QWebEngineScript
from PySide6.QtWebEngineWidgets import QWebEngineView
from PySide6.QtWidgets import QApplication


HERE = Path(__file__).resolve().parent
PANEL_URL = QUrl.fromLocalFile(str(HERE / "panel.html"))
LENGTH = struct.Struct("=I")  # Native messaging uses native-endian, 32-bit byte counts.


def panel_script():
    for directory in (HERE, HERE.parent, HERE.parent / "extension"):
        path = directory / "panel-ui.js"
        if path.is_file():
            return path.read_text(encoding="utf-8")
    raise FileNotFoundError("The window helper needs the extension's panel-ui.js.")


class PanelPage(QWebEnginePage):
    def acceptNavigationRequest(self, url, navigation_type, is_main_frame):
        return is_main_frame and url == PANEL_URL


class Bridge(QObject):
    message = Signal(str)  # Browser message for the local panel, as JSON.
    closed = Signal()

    def __init__(self, window):
        super().__init__(window)
        self.window = window
        self.drag_timer = QTimer(self)
        self.drag_timer.timeout.connect(self.update_drag)

    def read_browser(self):
        # A separate file object keeps a blocked read out of Python's stdin shutdown.
        try:
            with open(0, "rb", closefd=False) as stream:
                while True:
                    header = stream.read(LENGTH.size)
                    if len(header) != LENGTH.size:
                        break
                    size, = LENGTH.unpack(header)
                    if size == 0 or size > 64 * 1024 * 1024:
                        break
                    payload = stream.read(size)
                    if len(payload) != size:
                        break
                    self.message.emit(payload.decode("utf-8"))
        except (OSError, UnicodeError):
            pass
        finally:
            self.closed.emit()

    @Slot(str)
    def send(self, raw):
        payload = raw.encode("utf-8")
        try:
            sys.stdout.buffer.write(LENGTH.pack(len(payload)) + payload)
            sys.stdout.buffer.flush()
        except OSError:
            self.closed.emit()

    @Slot()
    def focus(self):
        self.window.showNormal()
        self.window.raise_()
        self.window.activateWindow()

    @Slot()
    def close(self):
        self.window.close()

    @Slot()
    def move(self):
        if not self.window.windowHandle().startSystemMove():
            self.begin_drag("")

    @Slot(str)
    def resize(self, direction):
        edges = {"n": Qt.Edge.TopEdge, "e": Qt.Edge.RightEdge,
                 "s": Qt.Edge.BottomEdge, "w": Qt.Edge.LeftEdge}
        if direction in ("n", "e", "s", "w", "ne", "nw", "se", "sw"):
            edge = edges[direction[0]]
            if len(direction) == 2:
                edge |= edges[direction[1]]
            if not self.window.windowHandle().startSystemResize(edge):
                self.begin_drag(direction)

    def begin_drag(self, direction):
        # Cocoa, for example, does not provide startSystemResize on frameless windows.
        self.direction = direction
        self.drag_start = QCursor.pos()
        self.start_rect = self.window.geometry()
        self.drag_timer.start(16)

    def update_drag(self):
        if not QApplication.mouseButtons() & Qt.MouseButton.LeftButton:
            self.drag_timer.stop()
            return
        delta = QCursor.pos() - self.drag_start
        rect = QRect(self.start_rect)
        if not self.direction:
            rect.translate(delta)
        if "w" in self.direction:
            rect.setLeft(min(rect.left() + delta.x(), rect.right() - self.window.minimumWidth() + 1))
        if "e" in self.direction:
            rect.setWidth(max(rect.width() + delta.x(), self.window.minimumWidth()))
        if "n" in self.direction:
            rect.setTop(min(rect.top() + delta.y(), rect.bottom() - self.window.minimumHeight() + 1))
        if "s" in self.direction:
            rect.setHeight(max(rect.height() + delta.y(), self.window.minimumHeight()))
        self.window.setGeometry(rect)


def main():
    if sys.platform == "win32":
        import msvcrt
        for descriptor in (0, 1):
            msvcrt.setmode(descriptor, os.O_BINARY)

    app = QApplication([sys.argv[0]])
    app.setApplicationName("Video Chat Assistant")
    window = QWebEngineView()
    window.setWindowFlags(Qt.WindowType.Window | Qt.WindowType.FramelessWindowHint)
    window.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
    window.setContextMenuPolicy(Qt.ContextMenuPolicy.NoContextMenu)
    window.setWindowTitle("Video Chat Assistant")
    window.setMinimumSize(300, 120)
    window.resize(900, 420)
    shortcut = QShortcut(QKeySequence.StandardKey.Close, window)
    shortcut.activated.connect(window.close)

    page = PanelPage(window)
    page.setBackgroundColor(Qt.GlobalColor.transparent)
    window.setPage(page)
    script = QWebEngineScript()
    script.setSourceCode(panel_script())
    script.setInjectionPoint(QWebEngineScript.InjectionPoint.DocumentCreation)
    script.setWorldId(QWebEngineScript.ScriptWorldId.MainWorld)
    page.scripts().insert(script)
    channel = QWebChannel(page)
    bridge = Bridge(window)
    bridge.closed.connect(app.quit)
    channel.registerObject("desktop", bridge)
    page.setWebChannel(channel)
    page.loadFinished.connect(lambda ok: None if ok else app.exit(1))
    page.renderProcessTerminated.connect(lambda *_: app.exit(1))
    window.load(PANEL_URL)
    Thread(target=bridge.read_browser, daemon=True).start()
    return app.exec()


if __name__ == "__main__":
    sys.exit(main())
