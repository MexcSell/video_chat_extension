"""Type text into the focused window, and listen for a global hotkey. Windows only, through user32."""
import ctypes
import os
import sys
import threading
import time

from voice_core import typing_delays

IS_WINDOWS = sys.platform == "win32"

# Fixed-width types, so the structures have Windows' layout on any system and can be checked anywhere.
WORD, DWORD, LONG, ULONG_PTR = ctypes.c_uint16, ctypes.c_uint32, ctypes.c_int32, ctypes.c_size_t
INPUT_KEYBOARD, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE = 1, 0x0002, 0x0004
MODIFIERS = (0x10, 0x11, 0x12, 0x5B, 0x5C)  # Shift, Ctrl, Alt, left and right Windows keys.
MOD_ALT, MOD_CONTROL, MOD_SHIFT, MOD_NOREPEAT = 0x1, 0x2, 0x4, 0x4000
WM_HOTKEY, WM_QUIT = 0x0312, 0x0012
HOTKEYS = {  # Name shown in the app: (modifiers, virtual key).
    "ctrl+alt+space": (MOD_CONTROL | MOD_ALT, 0x20), "ctrl+shift+space": (MOD_CONTROL | MOD_SHIFT, 0x20),
    "f8": (0, 0x77), "f9": (0, 0x78), "pause": (0, 0x13),
}


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [("wVk", WORD), ("wScan", WORD), ("dwFlags", DWORD), ("time", DWORD), ("dwExtraInfo", ULONG_PTR)]


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [("dx", LONG), ("dy", LONG), ("mouseData", DWORD), ("dwFlags", DWORD), ("time", DWORD),
                ("dwExtraInfo", ULONG_PTR)]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [("uMsg", DWORD), ("wParamL", WORD), ("wParamH", WORD)]


class _INPUTUNION(ctypes.Union):
    _fields_ = [("ki", KEYBDINPUT), ("mi", MOUSEINPUT), ("hi", HARDWAREINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [("type", DWORD), ("union", _INPUTUNION)]


class TypingError(Exception):
    pass


def utf16_units(text):
    data = text.encode("utf-16-le")
    return [int.from_bytes(data[i:i + 2], "little") for i in range(0, len(data), 2)]


def key_events(text):
    """A key press and release per UTF-16 unit. A character outside the BMP is two units, a surrogate pair."""
    events = []
    for unit in utf16_units(text):
        for flags in (KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP):
            events.append(INPUT(type=INPUT_KEYBOARD, union=_INPUTUNION(ki=KEYBDINPUT(wVk=0, wScan=unit, dwFlags=flags))))
    return events


class Typer:
    """Enter text where the keyboard focus is, as keystrokes."""
    def __init__(self):
        if not IS_WINDOWS:
            return
        self.user32 = ctypes.WinDLL("user32", use_last_error=True)
        self.user32.SendInput.argtypes = (ctypes.c_uint, ctypes.POINTER(INPUT), ctypes.c_int)
        self.user32.SendInput.restype = ctypes.c_uint
        self.user32.GetForegroundWindow.restype = ctypes.c_void_p
        self.user32.GetWindowThreadProcessId.argtypes = (ctypes.c_void_p, ctypes.POINTER(DWORD))
        self.user32.GetAsyncKeyState.restype = ctypes.c_short

    def foreground(self):
        return self.user32.GetForegroundWindow()

    def is_own(self, window):
        pid = DWORD()
        self.user32.GetWindowThreadProcessId(window, ctypes.byref(pid))
        return pid.value == os.getpid()

    def wait_for_modifiers(self, limit=3.0):
        """Wait until the hotkey's keys are up. Ctrl held while typing would turn letters into shortcuts."""
        end = time.monotonic() + limit
        while any(self.user32.GetAsyncKeyState(k) & 0x8000 for k in MODIFIERS) and time.monotonic() < end:
            time.sleep(0.02)

    def send(self, text):
        events = key_events(text)
        for start in range(0, len(events), 500):
            batch = events[start:start + 500]
            array = (INPUT * len(batch))(*batch)
            if self.user32.SendInput(len(batch), array, ctypes.sizeof(INPUT)) != len(batch):
                raise TypingError("Windows blocked the typing. A window that runs as administrator "
                                  "accepts typing only from an app that also runs as administrator.")

    def type_text(self, text, cps, stopped=lambda: False):
        """Type one character at a time like a person, at about cps keys per second, or all at once when cps
        is 0. Stops if the focus moves to another window."""
        if not IS_WINDOWS:
            raise TypingError("Typing into other windows works on Windows only")
        target = self.foreground()
        if not target or self.is_own(target):
            raise TypingError("Click into the box where the text should go, then speak. "
                              "Use the hotkey to start and stop without clicking this window.")
        self.wait_for_modifiers()
        if not cps:
            self.send(text)
            return
        for index, (char, delay) in enumerate(typing_delays(text, cps)):
            time.sleep(delay)
            if stopped():
                return
            if self.foreground() != target:
                raise TypingError("Typing stopped because another window took the focus. Not typed: " + text[index:])
            self.send(char)


class Hotkey:
    """Call back when a system-wide hotkey is pressed, whichever window has the focus."""
    def __init__(self, name, callback):
        self.name, self.callback = name, callback
        self.thread_id, self.error = None, ""
        self.ready = threading.Event()
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()
        self.ready.wait(2)

    def run(self):
        from ctypes import wintypes
        user32, kernel32 = ctypes.WinDLL("user32", use_last_error=True), ctypes.WinDLL("kernel32")
        self.thread_id = kernel32.GetCurrentThreadId()
        modifiers, key = HOTKEYS[self.name]
        if not user32.RegisterHotKey(None, 1, modifiers | MOD_NOREPEAT, key):
            self.error = f"The hotkey {self.name} is in use by another app. Choose another."
            self.ready.set()
            return
        self.ready.set()
        msg = wintypes.MSG()
        try:
            while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                if msg.message == WM_HOTKEY:
                    self.callback()
        finally:
            user32.UnregisterHotKey(None, 1)

    def close(self):
        if self.thread_id:
            ctypes.WinDLL("user32").PostThreadMessageW(self.thread_id, WM_QUIT, 0, 0)
