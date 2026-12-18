"""Video Chat Assistant · Questions & answers for Windows.

What the browser extension does, for meeting apps on the desktop (Zoom, Teams, Skype, Discord…): Start support
sends what the computer's speakers play, which is the other person, to the service device. Their questions and
your answers show in a Questions & answers window that stays on top and can be made see-through. It runs in the
notification area (the tray): Hide, or closing the window, puts it back there.

It signs in to the same service device as the extension, as the same account, and both can be open at once: each
shows the same questions and answers. One of them runs Start support at a time; the service device allows one
call per account.

Start with start-qa.bat, or: pythonw vca_qa.py
"""
import ctypes
import os
import queue
import sys
import threading
import time
import tkinter as tk
import tkinter.font as tkfont
import traceback
from tkinter import filedialog, messagebox, ttk

import qa_core as core
from qa_core import EFFORTS, MAX_FILES, MAX_SENTENCES, MIN_OPACITY, MODES, SIGN, SPACING, sentences_label
from voice_core import APP_DIR, ServiceClient, ServiceError, typing_delays
from win_input import INPUT, INPUT_KEYBOARD, IS_WINDOWS, KEYBDINPUT, KEYEVENTF_KEYUP, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, \
    MOD_SHIFT, Typer, TypingError, _INPUTUNION

try:
    from PIL import Image, ImageDraw, ImageTk
except ImportError:
    Image = ImageDraw = ImageTk = None
try:
    import pystray
except Exception:  # Without it (or Pillow) the window minimizes to the taskbar instead of the tray.
    pystray = None
if Image is None:
    pystray = None

TITLE = "Questions & answers · Video Chat Assistant"
# Keys that work in every app. F8 and F9 alone belong to the browser extension (Typing, Generate Answer): taken
# here, the browser would no longer get them, so the defaults add Ctrl.
KEYS = {"none": None, "ctrl+f8": (MOD_CONTROL, 0x77), "ctrl+f9": (MOD_CONTROL, 0x78),
        "ctrl+shift+f8": (MOD_CONTROL | MOD_SHIFT, 0x77), "ctrl+shift+f9": (MOD_CONTROL | MOD_SHIFT, 0x78),
        "ctrl+alt+f8": (MOD_CONTROL | MOD_ALT, 0x77), "ctrl+alt+f9": (MOD_CONTROL | MOD_ALT, 0x78),
        "f8": (0, 0x77), "f9": (0, 0x78)}
KEY_LABEL = {k: "None" if k == "none" else "+".join(p.capitalize() if len(p) > 2 else p.upper() for p in k.split("+"))
             for k in KEYS}
ESCAPE = (0, 0x1B)
THEMES = {
    "dark": {"bg": "#1b222b", "rail": "#151c23", "ink": "#edf1f3", "muted": "#9fb0c0", "accent": "#b2e887",
             "question": "#8cc9c1", "code": "#273140", "edge": "#33404c", "err": "#ff8c8c", "entry": "#10151b",
             "button": "#2a3542", "active": "#3a4a5c", "on": "#3b6fb6", "live": "#e05d50", "ok": "#4caf7d",
             "thumb": "#5d6e80"},
    "light": {"bg": "#f8faf8", "rail": "#eef3f1", "ink": "#172821", "muted": "#52645d", "accent": "#276739",
              "question": "#247166", "code": "#e4ebe6", "edge": "#ccd8d1", "err": "#ac3c32", "entry": "#ffffff",
              "button": "#e2ede7", "active": "#cfe0d6", "on": "#2f6fde", "live": "#c23b30", "ok": "#206349",
              "thumb": "#98aca1"},
}
FONT = "Segoe UI" if IS_WINDOWS else "DejaVu Sans"
MONO = "Consolas" if IS_WINDOWS else "DejaVu Sans Mono"


# ---- Windows: keys that work in every app, and typing like a person ----
class GlobalKeys:
    """System-wide hotkeys on a thread of their own. Esc is taken only while Typing runs."""
    WM_APP = 0x8000

    def __init__(self, dispatch):
        self.dispatch = dispatch  # dispatch(callback): runs it on the window's thread.
        self.callbacks, self.requests = {}, queue.Queue()
        self.thread_id = None
        self.ready = threading.Event()
        if IS_WINDOWS:
            threading.Thread(target=self.run, daemon=True).start()
            self.ready.wait(2)

    def set(self, slot, combo, callback):
        """Register combo (modifiers, key) as hotkey number slot, or remove it when combo is None. Returns "" or why
        Windows refused (another app has the key)."""
        if not IS_WINDOWS or not self.thread_id:
            return ""
        done, result = threading.Event(), {}
        self.requests.put((slot, combo, callback, done, result))
        ctypes.windll.user32.PostThreadMessageW(self.thread_id, self.WM_APP, 0, 0)
        done.wait(2)
        return result.get("error", "")

    def run(self):
        from ctypes import wintypes
        user32, kernel32 = ctypes.WinDLL("user32", use_last_error=True), ctypes.WinDLL("kernel32")
        msg = wintypes.MSG()
        user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 0)  # Gives this thread its message queue.
        self.thread_id = kernel32.GetCurrentThreadId()
        self.ready.set()
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            if msg.message == 0x0312:  # WM_HOTKEY
                callback = self.callbacks.get(msg.wParam)
                if callback:
                    self.dispatch(callback)
            elif msg.message == self.WM_APP:
                while not self.requests.empty():
                    slot, combo, callback, done, result = self.requests.get()
                    if slot in self.callbacks:
                        user32.UnregisterHotKey(None, slot)
                        del self.callbacks[slot]
                    if combo:
                        if user32.RegisterHotKey(None, slot, combo[0] | MOD_NOREPEAT, combo[1]):
                            self.callbacks[slot] = callback
                        else:
                            result["error"] = "in use by another app"
                    done.set()


def key_input(vk, up=False):
    return INPUT(type=INPUT_KEYBOARD, union=_INPUTUNION(ki=KEYBDINPUT(wVk=vk, wScan=0, dwFlags=KEYEVENTF_KEYUP if up else 0)))


class Keyboard(Typer):
    """Typing into another app, like a person, as the extension types into a page. A line break is Shift+Enter, so
    a chat box does not send the message part way."""
    def line_break(self):
        events = [key_input(0x10), key_input(0x0D), key_input(0x0D, True), key_input(0x10, True)]
        array = (INPUT * len(events))(*events)
        if self.user32.SendInput(len(events), array, ctypes.sizeof(INPUT)) != len(events):
            raise TypingError("Windows blocked the typing. A window that runs as administrator accepts typing only "
                              "from an app that also runs as administrator.")

    def type_like_person(self, text, cps, stopped):
        """Type text into the window that has the focus. Returns the characters not typed when it stopped early."""
        target = self.foreground()
        if not target or self.is_own(target):
            raise TypingError("Click into the box where the text should go first.")
        self.wait_for_modifiers()
        text = text.replace("\r\n", "\n").replace("\r", "\n")
        if not cps:
            for index, line in enumerate(text.split("\n")):
                if index:
                    self.line_break()
                if line:
                    self.send(line)
            return 0
        for index, (char, delay) in enumerate(typing_delays(text, cps)):
            end = time.monotonic() + delay
            while time.monotonic() < end:
                if stopped():
                    return len(text) - index
                time.sleep(min(0.02, max(0, end - time.monotonic())))
            if stopped():
                return len(text) - index
            if self.foreground() != target:
                raise TypingError("Typing stopped because another window took the focus.")
            self.line_break() if char == "\n" else self.send(char)
        return 0


SHELL = {"Shell_TrayWnd", "Shell_SecondaryTrayWnd", "NotifyIconOverflowWindow", "TopLevelWindowForOverflowXamlIsland",
         "Progman", "WorkerW", "Windows.UI.Core.CoreWindow", "XamlExplorerHostIslandWindow"}


SHOWN_HERE = "Support goes on in its own case."  # A case picked while support runs is shown in this window only.


def packed(widget):
    """Shown by pack: true at once, also while the window is hidden (winfo_ismapped waits until it is drawn)."""
    return widget.winfo_manager() == "pack"


def window_class(window):
    name = ctypes.create_unicode_buffer(256)
    ctypes.windll.user32.GetClassNameW(ctypes.c_void_p(window), name, 256)
    return name.value


def display_lines(box):
    """How many lines a Text shows, wrapped lines counted."""
    counted = box.count("1.0", "end", "displaylines")
    value = counted[0] if isinstance(counted, tuple) else counted
    return int(value or 1)


def own_windows_dpi():
    if IS_WINDOWS:
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(1)
        except Exception:
            pass


INSTANCE = None  # The mutex that marks this copy as running, held until the program ends.


def single_instance():
    """True when no other copy runs. A second copy would show a second tray icon and fight over the keys."""
    global INSTANCE
    if not IS_WINDOWS:
        return True
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateMutexW.restype = ctypes.c_void_p
    INSTANCE = kernel32.CreateMutexW(None, False, "VideoChatAssistantQA")
    return ctypes.get_last_error() != 183  # ERROR_ALREADY_EXISTS


def tray_image(live=False):
    """The tray icon: a speech bubble, red while support runs."""
    image = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    color = (200, 60, 50, 255) if live else (31, 100, 71, 255)
    draw.rounded_rectangle((4, 6, 60, 46), radius=12, fill=color)
    draw.polygon([(16, 44), (14, 60), (32, 44)], fill=color)
    draw.text((20, 14), "Q&A", fill=(255, 255, 255, 255))
    return image


class Tray:
    """The icon in the notification area. Its menu runs on pystray's thread; each choice is handed to the window."""
    def __init__(self, app):
        self.app = app
        self.icon = None
        if not pystray:
            return
        post = app.post
        menu = pystray.Menu(
            pystray.MenuItem("Show Questions && answers", lambda: post(app.show), default=True),
            pystray.MenuItem(lambda _: "Stop support" if app.support else "Start support", lambda: post(app.toggle_support),
                             enabled=lambda _: app.signed_in),
            pystray.MenuItem("Make the window solid", lambda: post(app.make_solid)),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Sign out", lambda: post(app.sign_out), enabled=lambda _: app.signed_in),
            pystray.MenuItem("Quit", lambda: post(app.quit)))
        self.icon = pystray.Icon("VideoChatAssistantQA", tray_image(), "Video Chat Assistant · Q&A", menu)
        self.icon.run_detached()

    def live(self, on):
        if self.icon:
            self.icon.icon = tray_image(on)
            self.icon.title = "Video Chat Assistant · " + ("support running" if on else "Q&A")
            self.icon.update_menu()

    def notify(self, text):
        if self.icon:
            try:
                self.icon.notify(text, "Video Chat Assistant")
            except Exception:
                pass

    def stop(self):
        if self.icon:
            self.icon.stop()


# ---- the window ----
class App:
    def __init__(self, root):
        self.root = root
        self.settings = core.load_settings()
        self.client = ServiceClient(self.settings["server"], self.settings["token"])
        self.conv = core.Conversation()
        self.inbox = queue.Queue()
        self.events = self.support = self.capture = None
        self.signed_in = False
        self.reviewed = None          # The question picked in the conversation list, or None for the latest.
        self.typing = None            # The stop flag of the Typing run in progress.
        self.last_window = None       # The last window of another app that had the focus: Typing types there.
        self.audio_level, self.dirty, self.hidden_told = 0.0, set(), False
        self.case_list = {"cases": []}  # GET /api/cases: the Video chat case picker's list.
        self.cases_timer = self.drawn_cases = None
        self.files = []               # The files in the question box: {id, kind, name, uploading, thumb}.
        self.recording = None         # Capture-Audio or Capture-Video running: {kind, rec, timer}.
        self.keyboard = Keyboard() if IS_WINDOWS else None
        self.keys = GlobalKeys(self.post)
        self.theme = THEMES.get(self.settings["theme"], THEMES["dark"])
        self.build()
        self.tray = Tray(self)
        self.apply_look()
        self.bind_keys()
        self.pump()
        self.watch_focus()
        if not self.tray.icon:  # Without a tray icon the window is the only way in.
            self.root.after(100, self.show)
        if self.settings["token"]:
            self.status("Signing in…")
            self.work(self.client.me, self.resumed, self.resume_failed)
        else:
            self.show_sign_in()

    # -- threads: everything that touches the window runs on its thread --
    def post(self, fn, *args):
        self.inbox.put((fn, args))

    def pump(self):
        try:
            while True:
                fn, args = self.inbox.get_nowait()
                try:
                    fn(*args)
                except Exception:
                    traceback.print_exc()
        except queue.Empty:
            pass
        if self.dirty:
            self.redraw()
        self.meter()
        self.root.after(40, self.pump)

    def work(self, fn, done=None, fail=None):
        """Run fn on a thread (the network), then done(result) or fail(error) on the window's thread."""
        def run():
            try:
                result = fn()
            except Exception as err:
                self.post(fail or self.failed, err)
            else:
                if done:
                    self.post(done, result)
        threading.Thread(target=run, daemon=True).start()

    def failed(self, err):
        self.message(str(err), True)

    # -- building the window --
    def build(self):
        r = self.root
        r.title(TITLE)
        r.minsize(520, 340)
        r.geometry(self.settings["geometry"] or "900x560")
        r.protocol("WM_DELETE_WINDOW", self.hide)
        r.attributes("-topmost", self.settings["topmost"])
        r.attributes("-alpha", self.settings["opacity"])
        size = self.settings["text_size"]
        self.fonts = {"ui": tkfont.Font(family=FONT, size=10), "bold": tkfont.Font(family=FONT, size=10, weight="bold"),
                      "text": tkfont.Font(family=FONT, size=size), "strong": tkfont.Font(family=FONT, size=size, weight="bold"),
                      "em": tkfont.Font(family=FONT, size=size, slant="italic"),
                      "question": tkfont.Font(family=FONT, size=size + 2, weight="bold"),
                      "speech": tkfont.Font(family=FONT, size=size + 2, weight="bold", slant="italic"),
                      "mono": tkfont.Font(family=MONO, size=max(8, size - 2)),
                      "small": tkfont.Font(family=FONT, size=max(8, size - 3)),
                      "small_bold": tkfont.Font(family=FONT, size=max(8, size - 3), weight="bold"),
                      "small_mono": tkfont.Font(family=MONO, size=max(7, size - 5))}
        self.themed = []  # (widget, {option: theme key})
        self.scroll_styles = {}  # ttk style name -> the theme key of its trough

        def themed(widget, **roles):
            self.themed.append((widget, roles))
            return widget

        def button(parent, text, command, **kw):
            return themed(tk.Button(parent, text=text, command=command, relief="flat", bd=0, padx=10, pady=4,
                                    font=self.fonts["ui"], cursor="hand2", **kw),
                          bg="button", fg="ink", activebackground="active", activeforeground="ink")
        self.button = button

        # The bar: connection, Start support, transparency, and the buttons that change the view.
        bar = self.bar = themed(tk.Frame(r, padx=8, pady=6), bg="rail")
        bar.pack(fill="x")
        # The buttons on the right are packed first: a long state gives way to them, as in the web panel.
        self.hide_button = button(bar, "Hide", self.hide)
        self.hide_button.pack(side="right")
        self.more_button = button(bar, "Settings", self.toggle_settings)
        self.more_button.pack(side="right", padx=(0, 6))
        self.history_button = button(bar, "", self.toggle_history)
        self.history_button.pack(side="right", padx=(0, 6))
        self.dot = themed(tk.Canvas(bar, width=12, height=12, highlightthickness=0), bg="rail")
        self.dot.create_oval(2, 2, 11, 11, fill="#888", outline="", tags="dot")
        self.dot.pack(side="left")
        self.state_label = themed(tk.Label(bar, text="", font=self.fonts["bold"], anchor="w"), bg="rail", fg="ink")
        self.state_label.pack(side="left", padx=(6, 10))
        self.start = button(bar, "Start support", self.toggle_support)
        self.start.pack(side="left")
        self.level_bar = themed(tk.Canvas(bar, width=60, height=8, highlightthickness=0), bg="edge")
        self.level_bar.create_rectangle(0, 0, 0, 8, fill="#4caf7d", outline="", tags="level")
        self.level_bar.pack(side="left", padx=(8, 0))
        # The case: which conversation is open, and what can be done with it, at the top where it is found first.
        # Delete case stands apart on the right, so it is not pressed in place of New.
        cases = self.cases_bar = themed(tk.Frame(r, padx=8, pady=2), bg="rail")
        self.delete_button = button(cases, "Delete case", self.delete_case)
        self.delete_button.pack(side="right", padx=(10, 0))
        # Video chat case: the account's cases, newest first. Picking one opens it in every window. Start support
        # continues the case shown here; it makes a new case only when the account has none.
        themed(tk.Label(cases, text="Video chat case", font=self.fonts["ui"]), bg="rail", fg="muted").pack(side="left", padx=(0, 4))
        self.case_var = tk.StringVar(value="New case")
        self.case_label = "New case"  # The picker's whole label; case_var holds what fits.
        self.case_menu = tk.OptionMenu(cases, self.case_var, "New case")
        self.case_menu.configure(relief="flat", bd=0, highlightthickness=0, font=self.fonts["bold"], anchor="w")
        themed(self.case_menu, bg="button", fg="ink", activebackground="active", activeforeground="ink")
        themed(self.case_menu["menu"], bg="entry", fg="ink", activebackground="on", activeforeground="ink")
        self.case_menu.pack(side="left", padx=(0, 10))
        self.save_button = button(cases, "Save as text", self.save_text)
        self.save_button.pack(side="left", padx=(0, 6))
        button(cases, "New", self.new_case).pack(side="left")
        cases.bind("<Configure>", lambda _: self.fit_case_label())
        # How the window looks, always in reach: transparency is changed while the meeting runs behind it.
        look = self.look = themed(tk.Frame(r, padx=8, pady=2), bg="rail")
        look.pack(fill="x")
        self.compact = False  # A small window: the look row moves under Settings, so the answer keeps its room.
        r.bind("<Configure>", self.resized, add="+")

        def slider(parent, low, high, command, length):
            return themed(tk.Scale(parent, from_=low, to=high, orient="horizontal", length=length, showvalue=False,
                                   command=command, bd=0, width=12, highlightthickness=0, sliderrelief="flat"),
                          bg="button", troughcolor="edge", activebackground="on")
        themed(tk.Label(look, text="Transparency", font=self.fonts["ui"]), bg="rail", fg="muted").pack(side="left", padx=(0, 6))
        # 0 %: solid. Up to 80 %: the window lets the meeting show through, text and all.
        self.alpha = slider(look, 0, round((1 - MIN_OPACITY) * 100), self.set_opacity, 150)
        self.alpha.pack(side="left")
        self.alpha_label = themed(tk.Label(look, text="", width=5, anchor="w", font=self.fonts["ui"]), bg="rail", fg="ink")
        self.alpha_label.pack(side="left", padx=(4, 12))
        themed(tk.Label(look, text="Text size", font=self.fonts["ui"]), bg="rail", fg="muted").pack(side="left", padx=(0, 6))
        size = slider(look, 11, 28, self.set_text_size, 100)
        size.pack(side="left")
        self.size_label = themed(tk.Label(look, text="", width=6, anchor="w", font=self.fonts["ui"]), bg="rail", fg="ink")
        self.size_label.pack(side="left", padx=(4, 12))
        # The space between the question and its answer, and between the conversation's entries.
        themed(tk.Label(look, text="Spacing", font=self.fonts["ui"]), bg="rail", fg="muted").pack(side="left", padx=(0, 6))
        spacing = slider(look, SPACING[0], SPACING[1], self.set_spacing, 100)
        spacing.pack(side="left")
        self.spacing_label = themed(tk.Label(look, text="", width=6, anchor="w", font=self.fonts["ui"]), bg="rail", fg="ink")
        self.spacing_label.pack(side="left", padx=(4, 12))
        self.top_var = tk.BooleanVar(value=self.settings["topmost"])
        themed(tk.Checkbutton(look, text="Always on top", variable=self.top_var, command=self.set_topmost,
                              font=self.fonts["ui"], bd=0, highlightthickness=0),
               bg="rail", fg="ink", selectcolor="entry", activebackground="rail", activeforeground="ink").pack(side="left")
        self.alpha.set(round((1 - self.settings["opacity"]) * 100))
        size.set(self.settings["text_size"])
        self.size_label.configure(text=f"{self.settings['text_size']} pt")
        spacing.set(self.settings["spacing"])

        # Settings: the account's answer settings, and how this window looks.
        self.more = themed(tk.Frame(r, padx=8, pady=4), bg="rail")
        self.mode_var = tk.StringVar(value="current")
        self.sentences_var = tk.StringVar(value=sentences_label(3))
        self.effort_var = tk.StringVar(value=EFFORTS["low"])
        self.speaker_var = tk.StringVar(value=self.settings["speaker"] or "Default speakers")
        self.theme_var = tk.StringVar(value=self.settings["theme"])
        self.type_key_var = tk.StringVar(value=KEY_LABEL.get(self.settings["typing_hotkey"], "None"))
        self.gen_key_var = tk.StringVar(value=KEY_LABEL.get(self.settings["generate_hotkey"], "None"))

        def labeled(text, widget, row, column):
            themed(tk.Label(self.more, text=text, font=self.fonts["ui"]), bg="rail", fg="muted").grid(
                row=row, column=column, sticky="w", padx=(0, 4), pady=2)
            widget.grid(row=row, column=column + 1, sticky="w", padx=(0, 14), pady=2)

        def menu(variable, choices, command):
            widget = tk.OptionMenu(self.more, variable, *choices, command=command)
            widget.configure(relief="flat", bd=0, highlightthickness=0, font=self.fonts["ui"])
            themed(widget, bg="button", fg="ink", activebackground="active", activeforeground="ink")
            themed(widget["menu"], bg="entry", fg="ink", activebackground="on", activeforeground="ink")
            return widget
        self.mode_menu = menu(self.mode_var, list(MODES.values()), self.set_mode)
        labeled("Answer generation", self.mode_menu, 0, 0)
        labeled("Answer length", menu(self.sentences_var, [sentences_label(n) for n in range(1, MAX_SENTENCES + 1)],
                                      self.set_sentences), 0, 2)
        labeled("Depth of thinking", menu(self.effort_var, list(EFFORTS.values()), self.set_effort), 1, 0)
        labeled("Theme", menu(self.theme_var, ["dark", "light"], self.set_theme), 1, 2)
        # Capture-Image and Capture-Video: the program last used (the standard), or every screen.
        self.capture_var = tk.StringVar(value=core.CAPTURE_AREAS[self.settings["capture_area"]])
        labeled("Capture", menu(self.capture_var, list(core.CAPTURE_AREAS.values()), self.set_capture_area), 2, 0)
        self.auto_fit_var = tk.BooleanVar(value=self.settings["auto_fit"])
        themed(tk.Checkbutton(self.more, text="Fit question and answer automatically", variable=self.auto_fit_var,
                              command=self.set_auto_fit, font=self.fonts["ui"], bd=0, highlightthickness=0),
               bg="rail", fg="ink", selectcolor="entry", activebackground="rail", activeforeground="ink").grid(
            row=2, column=2, columnspan=2, sticky="w", pady=2)
        # What only this program has: the call's sound, keys that work in every app, and its sign-in.
        self.speaker_menu = menu(self.speaker_var, ["Default speakers"], self.set_speaker)
        labeled("Call audio from", self.speaker_menu, 3, 0)
        labeled("Typing key", menu(self.type_key_var, list(KEY_LABEL.values()), lambda v: self.set_key("typing_hotkey", v)), 3, 2)
        labeled("Generate Answer key", menu(self.gen_key_var, list(KEY_LABEL.values()),
                                            lambda v: self.set_key("generate_hotkey", v)), 4, 0)
        self.account_label = themed(tk.Label(self.more, text="", font=self.fonts["ui"]), bg="rail", fg="muted")
        self.account_label.grid(row=5, column=0, columnspan=2, sticky="w")
        button(self.more, "Sign out", self.sign_out).grid(row=5, column=2, sticky="w")

        # The questions and answers: the one in view on the left, the conversation on the right.
        self.body = themed(tk.PanedWindow(r, orient="horizontal", sashwidth=5, bd=0), bg="edge")
        self.main = themed(tk.Frame(self.body), bg="bg")
        self.head = themed(tk.Frame(self.main, padx=14, pady=6), bg="bg")
        self.head.pack(fill="x")
        self.head_label = themed(tk.Label(self.head, text="", font=self.fonts["small_bold"], anchor="w"), bg="bg", fg="muted")
        self.head_label.pack(side="left")
        self.latest_button = button(self.head, "Back to the latest", self.show_latest)
        # The question above a line, its answer below it. Dragging the line shares the room between them; with Fit
        # automatically, the question has the room while the other person speaks (their words fill it) and while it
        # waits for its answer, and the answer once it comes (fit_qa).
        self.qa = themed(tk.PanedWindow(self.main, orient="vertical", sashwidth=5, bd=0, sashcursor="sb_v_double_arrow"),
                         bg="edge")
        self.qa.pack(fill="both", expand=True)
        self.qpane = themed(tk.Frame(self.qa), bg="bg")
        # The question, the answer and the conversation each show their scroll bar. The question's shows when it is
        # longer than its room.
        self.question_frame = themed(tk.Frame(self.qpane), bg="bg")
        self.question = self.text_box(self.question_frame, height=1, roles={"bg": "bg", "fg": "question"})
        self.question.configure(font=self.fonts["question"], padx=14)
        self.scroll_bar(self.question, "bg", hide=True)
        self.question.pack(side="left", fill="both", expand=True)
        self.question_frame.pack(fill="both", expand=True)
        self.answer_frame = themed(tk.Frame(self.qa), bg="bg")
        self.answer = self.text_box(self.answer_frame, height=1, roles={"bg": "bg", "fg": "ink"})
        self.answer.configure(padx=14, pady=2)
        self.scroll_bar(self.answer, "bg").pack(side="right", fill="y")
        self.answer.pack(side="left", fill="both", expand=True)
        self.qa.add(self.qpane, stretch="never", minsize=0)
        self.qa.add(self.answer_frame, stretch="always", minsize=0)
        self.held = False  # The line was dragged while Fit automatically is on: it stays there until the next question.
        self.qa.bind("<Configure>", lambda _: self.fit_qa())
        self.qa.bind("<ButtonPress-1>", self.grab_line)
        self.qa.bind("<ButtonRelease-1>", self.drop_line)
        self.rail = themed(tk.Frame(self.body), bg="rail")
        themed(tk.Label(self.rail, text="Conversation", font=self.fonts["bold"], anchor="w", padx=10, pady=6),
               bg="rail", fg="muted").pack(fill="x")
        self.history = self.text_box(self.rail, height=10, roles={"bg": "rail", "fg": "ink"})
        self.history.configure(padx=10, font=self.fonts["small"])
        rail_bar = self.scroll_bar(self.history, "rail")
        rail_bar.pack(side="right", fill="y")
        # The conversation keeps its latest question in view while it is scrolled to the end, also when the window
        # is shown or resized, as the web panel's does.
        self.rail_at_end, self.rail_sizing = True, False

        def rail_scrolled(first, last):
            rail_bar.set(first, last)
            if not self.rail_sizing:
                self.rail_at_end = float(last) > 0.98

        def rail_sized(_):
            if self.rail_at_end:
                self.rail_sizing = True
                self.rail_to_end()
                self.history.after_idle(lambda: (self.rail_to_end(), setattr(self, "rail_sizing", False)))
        self.history.configure(yscrollcommand=rail_scrolled)
        self.history.bind("<Configure>", rail_sized)
        self.history.pack(side="left", fill="both", expand=True)
        self.body.add(self.main, stretch="always", minsize=300)
        self.body.add(self.rail, width=260, minsize=160)

        # The question box and its buttons.
        self.foot = themed(tk.Frame(r, padx=8, pady=6), bg="rail")
        column = themed(tk.Frame(self.foot), bg="rail")  # The files in the question above the box, the box below.
        self.chips = themed(tk.Frame(column, height=1), bg="rail")
        self.chips.bind("<Configure>", lambda e: e.width != getattr(self, "chips_width", 0) and (
            setattr(self, "chips_width", e.width), self.flow_files()))
        self.ask_box = themed(tk.Text(column, height=2, wrap="word", undo=True, relief="flat", bd=0, padx=8, pady=6,
                                      font=self.fonts["ui"], highlightthickness=1),
                              bg="entry", fg="ink", insertbackground="ink", highlightbackground="edge",
                              highlightcolor="on")
        buttons = themed(tk.Frame(self.foot), bg="rail")
        buttons.pack(side="right", padx=(8, 0), anchor="n")  # Packed first: the box gives way, never the buttons.
        column.pack(side="left", fill="both", expand=True)
        self.ask_box.pack(side="bottom", fill="both", expand=True)
        self.ask_box.bind("<Return>", self.enter)
        self.ask_box.bind("<<Paste>>", self.paste)
        self.ask_box.bind("<<Modified>>", self.grow)
        # What the box is for, while it is empty, as the web panel's placeholder.
        self.ask_hint = themed(tk.Label(self.ask_box, text="Type a question… (Enter asks, Shift+Enter: new line)",
                                        font=self.fonts["ui"], anchor="w", cursor="xterm"), bg="entry", fg="muted")
        self.ask_hint.bind("<Button-1>", lambda _: self.ask_box.focus_set())
        self.ask_hint.place(x=12, y=6)
        answers, files = (themed(tk.Frame(buttons), bg="rail") for _ in range(2))
        answers.pack(anchor="e")
        files.pack(anchor="e")
        self.ask_button = button(answers, "Ask", self.ask)
        self.typing_button = button(answers, "Typing", self.type_now)
        self.insert_button = button(answers, "Insert", self.insert)
        self.generate_button = button(answers, "Generate Answer", self.generate)
        for b in (self.ask_button, self.typing_button, self.insert_button, self.generate_button):
            b.pack(side="left", padx=2, pady=1)
        # Files in the question: one from this computer, or a capture of this computer's screen or sound.
        self.add_button = button(files, "Add file", self.add_file)
        self.capture_buttons = {kind: button(files, "Capture-" + kind.capitalize(), lambda k=kind: self.capture_file(k))
                                for kind in ("image", "audio", "video")}
        for b in (self.add_button, *self.capture_buttons.values()):
            b.pack(side="left", padx=2, pady=1)
        self.msg = themed(tk.Label(r, text="", anchor="w", padx=10, font=self.fonts["ui"], wraplength=860, justify="left"),
                          bg="rail", fg="muted")

        # Sign in.
        self.login = themed(tk.Frame(r, padx=24, pady=20), bg="bg")
        themed(tk.Label(self.login, text="Sign in to the service device", font=self.fonts["question"], anchor="w"),
               bg="bg", fg="ink").grid(row=0, column=0, columnspan=2, sticky="w", pady=(0, 10))
        self.login_vars = {"server": tk.StringVar(value=self.settings["server"]),
                           "username": tk.StringVar(value=self.settings["username"]), "password": tk.StringVar()}
        for row, (key, text) in enumerate((("server", "Service device URL"), ("username", "Name"), ("password", "Password")), 1):
            themed(tk.Label(self.login, text=text, font=self.fonts["ui"]), bg="bg", fg="muted").grid(
                row=row, column=0, sticky="w", pady=3, padx=(0, 10))
            entry = themed(tk.Entry(self.login, textvariable=self.login_vars[key], width=42, relief="flat",
                                    font=self.fonts["ui"], show="•" if key == "password" else ""),
                           bg="entry", fg="ink", insertbackground="ink")
            entry.grid(row=row, column=1, sticky="w", pady=3, ipady=3)
            entry.bind("<Return>", lambda _: self.sign_in())
        self.sign_in_button = button(self.login, "Sign in", self.sign_in)
        self.sign_in_button.grid(row=4, column=1, sticky="w", pady=(10, 0))
        self.login_msg = themed(tk.Label(self.login, text="", font=self.fonts["ui"], wraplength=440, justify="left"),
                                bg="bg", fg="muted")
        self.login_msg.grid(row=5, column=0, columnspan=2, sticky="w", pady=(10, 0))
        themed(tk.Label(self.login, font=self.fonts["ui"], wraplength=440, justify="left", text=(
            "The same account as the browser extension. Both can be open at once. The password is not saved; "
            "the session lasts 7 days. A computer the account has not used before may wait for the administrator.")),
            bg="bg", fg="muted").grid(row=6, column=0, columnspan=2, sticky="w", pady=(14, 0))

        self.history.tag_bind("q", "<Button-1>", self.pick)
        self.history.tag_configure("q", underline=False)
        self.history.tag_bind("q", "<Enter>", lambda _: self.history.configure(cursor="hand2"))
        self.history.tag_bind("q", "<Leave>", lambda _: self.history.configure(cursor=""))

    def scroll_bar(self, box, trough, hide=False):
        """A scroll bar for box, on its right, in the theme's colours. hide: shown only while box has more than it shows.
        Its parts come from Tk's own "clam" theme: Windows draws a classic scroll bar itself, in its own colours."""
        style = ttk.Style(self.root)
        name = f"QA{trough}.Vertical.TScrollbar"
        if name not in self.scroll_styles:
            if not self.scroll_styles:
                for part in ("trough", "thumb"):
                    style.element_create(f"QA.Vertical.Scrollbar.{part}", "from", "clam", f"Vertical.Scrollbar.{part}")
            style.layout(name, [("QA.Vertical.Scrollbar.trough", {"sticky": "ns", "children": [
                ("QA.Vertical.Scrollbar.thumb", {"expand": "1", "sticky": "nswe"})]})])
            self.scroll_styles[name] = trough
        bar = ttk.Scrollbar(box.master, orient="vertical", command=box.yview, style=name)
        if not hide:
            box.configure(yscrollcommand=bar.set)
            return bar

        def scrolled(first, last):
            bar.set(first, last)
            needed = float(first) > 0 or float(last) < 1
            if needed and not bar.winfo_ismapped():
                bar.pack(side="right", fill="y", before=box)
            elif not needed and bar.winfo_ismapped():
                bar.pack_forget()
        box.configure(yscrollcommand=scrolled)
        return bar

    def text_box(self, parent, height, roles):
        box = tk.Text(parent, height=height, wrap="word", relief="flat", bd=0, highlightthickness=0,
                      font=self.fonts["text"], cursor="arrow", spacing1=1, spacing3=1)
        self.themed.append((box, dict(roles, selectbackground="on", insertbackground="ink")))
        box.configure(state="disabled")
        return box

    def apply_look(self):
        t = self.theme
        for widget, roles in self.themed:
            try:
                widget.configure(**{option: t[key] for option, key in roles.items()})
            except tk.TclError:
                pass
        self.root.configure(bg=t["rail"])
        style = ttk.Style(self.root)
        for name, trough in self.scroll_styles.items():
            style.configure(name, troughcolor=t[trough], background=t["thumb"], bordercolor=t[trough],
                            lightcolor=t["thumb"], darkcolor=t["thumb"], gripcount=0, arrowsize=12, width=12)
            style.map(name, background=[("active", t["muted"]), ("pressed", t["muted"])],
                      lightcolor=[("active", t["muted"])], darkcolor=[("active", t["muted"])])
        self.question.tag_configure("speech", font=self.fonts["speech"])  # Their words, as they are recognized.
        for box in (self.answer, self.history, self.question):
            box.tag_configure("strong", font=self.fonts["strong"] if box is self.answer else self.fonts["small_bold"],
                              foreground=t["accent"])
            box.tag_configure("em", font=self.fonts["em"])
            box.tag_configure("code", font=self.fonts["mono"] if box is self.answer else self.fonts["small_mono"],
                              background=t["code"])
            box.tag_configure("codeblock", font=self.fonts["mono"] if box is self.answer else self.fonts["small_mono"],
                              background=t["code"], lmargin1=8, lmargin2=8, rmargin=8, wrap="none",
                              spacing1=0, spacing3=0)
            box.tag_configure("h", font=self.fonts["strong"], foreground=t["accent"])
            box.tag_configure("li", lmargin1=6, lmargin2=24)
            box.tag_configure("err", foreground=t["err"])
            box.tag_configure("gap", font=tkfont.Font(family=FONT, size=4))
            box.tag_configure("q", foreground=t["question"])
            box.tag_configure("a", foreground=t["ink"], lmargin1=10, lmargin2=10)
            box.tag_configure("picked", background=t["code"])
            box.tag_configure("muted", foreground=t["muted"])
            for tag in ("strong", "em", "code", "codeblock", "h", "err", "muted", "picked"):
                box.tag_raise(tag)   # Over "q" and "a", which are configured after them.
            box.tag_raise("sel")
        self.apply_spacing()
        self.draw_files()
        self.show_captures()
        self.history_button.configure(text="Show conversation" if self.settings["hide_conversation"] else "Hide conversation")
        self.dirty.add("all")

    # -- views --
    def show_sign_in(self, message=""):
        self.signed_in = False
        for widget in (self.body, self.foot, self.msg, self.more, self.cases_bar):
            widget.pack_forget()
        self.start.configure(state="disabled")
        self.history_button.pack_forget()
        self.more_button.pack_forget()
        self.place_look()
        self.login.pack(fill="both", expand=True)
        self.login_msg.configure(text=message, fg=self.theme["err"] if message else self.theme["muted"])
        self.status("Signed out")
        self.show()

    def show_qa(self):
        self.login.pack_forget()
        self.start.configure(state="normal")
        if not packed(self.more_button):
            self.more_button.pack(side="right", padx=(0, 6), after=self.hide_button)
            self.history_button.pack(side="right", padx=(0, 6), after=self.more_button)
        self.place_look()
        self.cases_bar.pack(fill="x", after=self.bar)
        self.foot.pack(fill="x", side="bottom")
        self.msg.pack(fill="x", side="bottom")
        self.body.pack(fill="both", expand=True)
        self.place_history()
        self.update_keys()

    def show(self):
        self.root.deiconify()
        self.root.lift()
        self.root.focus_force()

    def hide(self):
        self.remember_geometry()
        if not self.tray.icon:  # Without the tray, the taskbar.
            self.root.iconify()
            return
        self.root.withdraw()
        if not self.hidden_told:
            self.hidden_told = True
            self.tray.notify("Still running in the notification area. Click the icon to show Questions & answers.")

    def remember_geometry(self):
        if self.root.state() == "normal":
            self.settings["geometry"] = self.root.geometry()
            self.save()

    def toggle_settings(self):
        if packed(self.more):
            self.more.pack_forget()
        elif self.signed_in:
            self.more.pack(fill="x", after=self.look if packed(self.look) else self.cases_bar)
            self.load_speakers()
        self.place_look()

    def resized(self, event):
        """Under 560 x 420, as the web panel: Transparency, Text size and Spacing move under Settings."""
        if event.widget is not self.root:
            return
        compact = event.width < 560 or event.height < 420
        if compact != self.compact:
            self.compact = compact
            self.place_look()

    def place_look(self):
        """The look row: always under the case bar, or only with Settings in a small window."""
        show = not self.signed_in or not self.compact or packed(self.more)
        if show and not packed(self.look):
            if packed(self.more):
                self.look.pack(fill="x", before=self.more)
            elif packed(self.cases_bar):
                self.look.pack(fill="x", after=self.cases_bar)
            else:
                self.look.pack(fill="x", after=self.bar)
        elif not show and packed(self.look):
            self.look.pack_forget()

    def fit_case_label(self):
        """The picker shows as much of the case's label as fits beside Save as text, New and Delete case."""
        bar = self.cases_bar
        if not bar.winfo_ismapped():
            return
        others = sum(w.winfo_reqwidth() + 16 for w in bar.winfo_children() if w is not self.case_menu)
        room = max(80, bar.winfo_width() - others - 40)
        font, text = self.fonts["bold"], self.case_label
        if font.measure(text) > room:
            while text and font.measure(text + "…") > room:
                text = text[:-1]
            text = text.rstrip(" ·") + "…"
        if self.case_var.get() != text:
            self.case_var.set(text)

    def toggle_history(self):
        self.settings["hide_conversation"] = not self.settings["hide_conversation"]
        self.save()
        self.place_history()

    def place_history(self):
        hidden = self.settings["hide_conversation"]
        panes = [str(p) for p in self.body.panes()]
        if hidden and str(self.rail) in panes:
            self.body.forget(self.rail)
        elif not hidden and str(self.rail) not in panes:
            self.body.add(self.rail, width=260, minsize=160)
        self.history_button.configure(text="Show conversation" if hidden else "Hide conversation")

    def make_solid(self):
        self.alpha.set(0)
        self.show()

    # -- settings of this window --
    def save(self):
        try:
            core.save_settings(self.settings)
        except OSError as err:
            self.message(f"Cannot save the settings: {err}", True)

    def set_opacity(self, value):
        opacity = max(MIN_OPACITY, 1 - int(float(value)) / 100)
        self.root.attributes("-alpha", opacity)
        self.settings["opacity"] = round(opacity, 2)
        self.alpha_label.configure(text=f"{int(float(value))} %")
        if getattr(self, "_save_timer", None):
            self.root.after_cancel(self._save_timer)
        self._save_timer = self.root.after(600, self.save)

    def set_text_size(self, value):
        size = int(float(value))
        if size == self.settings["text_size"] and self.fonts["text"].cget("size") == size:
            return
        self.settings["text_size"] = size
        self.size_label.configure(text=f"{size} pt")
        for name, delta in (("text", 0), ("strong", 0), ("em", 0), ("question", 2), ("speech", 2), ("mono", -2), ("small", -3),
                            ("small_bold", -3), ("small_mono", -5)):
            self.fonts[name].configure(size=max(7, size + delta))
        if hasattr(self, "qa"):
            self.fit_qa()
        self.save()

    def set_spacing(self, value):
        spacing = int(float(value))
        self.spacing_label.configure(text=f"{spacing} px")
        if spacing == self.settings["spacing"]:
            return self.apply_spacing()
        self.settings["spacing"] = spacing
        self.apply_spacing()
        if getattr(self, "_spacing_timer", None):
            self.root.after_cancel(self._spacing_timer)
        self._spacing_timer = self.root.after(600, self.save)

    def apply_spacing(self):
        """Spacing, in pixels: below the question, above each question of the conversation, and between each of those
        questions and its answer (half)."""
        if not hasattr(self, "history"):
            return
        spacing = self.settings["spacing"]
        self.question_frame.pack_configure(pady=(0, spacing))
        self.history.tag_configure("q", spacing1=spacing, spacing3=spacing // 2)
        self.fit_qa()  # One line of question includes the space under it.

    def set_theme(self, value):
        self.settings["theme"] = value
        self.theme_var.set(value)
        self.theme = THEMES[value]
        self.save()
        self.apply_look()

    def set_topmost(self):
        self.settings["topmost"] = bool(self.top_var.get())
        self.root.attributes("-topmost", self.settings["topmost"])
        self.save()

    def set_capture_area(self, label):
        self.settings["capture_area"] = next(k for k, v in core.CAPTURE_AREAS.items() if v == label)
        self.save()

    def capture_target(self):
        """What Capture-Image and Capture-Video take: (grab, what, problem). One program: the window last used in another
        program (the one Typing types into), never this window; or every screen."""
        if self.settings["capture_area"] == "screen":
            return core.grab_screen, "the screen", ""
        window = self.last_window
        problem = core.window_problem(window)
        title = core.window_title(window) if not problem else ""
        return (lambda: core.grab_window(window)), (f"“{title}”" if title else "the program last used"), problem

    def set_speaker(self, value):
        self.settings["speaker"] = "" if value == "Default speakers" else value
        self.save()
        if self.support:
            self.message("The new speakers are used from the next Start support.")

    def load_speakers(self):
        def done(names):
            menu = self.speaker_menu["menu"]
            menu.delete(0, "end")
            for name in ["Default speakers"] + names:
                menu.add_command(label=name, command=lambda n=name: (self.speaker_var.set(n), self.set_speaker(n)))
        self.work(core.speaker_names, done)

    def set_key(self, which, label):
        self.settings[which] = next((k for k, v in KEY_LABEL.items() if v == label), "none")
        self.save()
        self.update_keys()

    def update_keys(self):
        problems = []
        for slot, which, action, label in ((1, "typing_hotkey", self.type_now, "Typing"),
                                           (2, "generate_hotkey", self.generate, "Generate Answer")):
            combo = KEYS.get(self.settings[which])
            error = self.keys.set(slot, combo if self.signed_in else None, action)
            if error:
                problems.append(f"{KEY_LABEL[self.settings[which]]} for {label} is {error}. Choose another key in Settings.")
        self.typing_button.configure(text=self.with_key("Typing", "typing_hotkey"))
        self.generate_button.configure(text=self.with_key("Generate Answer", "generate_hotkey"))
        if problems:
            self.message(" ".join(problems), True)

    def with_key(self, text, which):
        key = self.settings[which]
        return text if key == "none" else f"{text} ({KEY_LABEL[key]})"

    def bind_keys(self):
        """In this window F8 and F9 do as in the extension's Q&A window."""
        self.root.bind("<F8>", lambda _: self.type_now() or "break")
        self.root.bind("<F9>", lambda _: self.generate() or "break")
        self.root.bind("<Escape>", lambda _: self.stop_typing())

    # -- signing in --
    def sign_in(self):
        server, name = self.login_vars["server"].get().strip(), self.login_vars["username"].get().strip()
        password = self.login_vars["password"].get()
        self.login_vars["password"].set("")
        if not (server and name and password):
            self.login_msg.configure(text="Enter the URL, your name and your password.", fg=self.theme["err"])
            return
        self.client = ServiceClient(server, "")
        self.sign_in_button.configure(state="disabled")
        self.login_msg.configure(text="Signing in…", fg=self.theme["muted"])

        def waiting(text):
            self.post(lambda: self.login_msg.configure(text=text, fg=self.theme["muted"]))

        def done(user):
            self.sign_in_button.configure(state="normal")
            self.settings.update(server=self.client.url, username=name, token=self.client.token)
            self.save()
            self.resumed(user)

        def fail(err):
            self.sign_in_button.configure(state="normal")
            self.login_msg.configure(text=str(err), fg=self.theme["err"])
        self.work(lambda: self.client.login(name, password, waiting), done, fail)

    def resumed(self, user):
        """Signed in: follow the account's questions and answers."""
        self.signed_in = True
        self.account_label.configure(text=f"Signed in as {user.get('label') or user.get('username') or self.settings['username']}")
        self.conv.mode = user.get("mode") or self.conv.mode
        self.show_qa()
        self.status("Connecting…")
        if self.events:
            self.events.stop()
        self.events = core.EventStream(self.client, lambda ev: self.post(self.event, ev),
                                       lambda ok, text: self.post(self.connection, ok, text),
                                       lambda: self.post(self.session_ended))
        if self.root.state() == "withdrawn" or not self.root.winfo_viewable():
            self.tray.notify("Signed in. Click the icon to show Questions & answers.")

    def resume_failed(self, err):
        """The saved session could not be checked. Refused: sign in again. Unreachable (the service device is not up
        yet): keep the session, and connect when it is."""
        if isinstance(err, ServiceError) and err.status == 401:
            self.end_session()
            return self.show_sign_in("Your session ended. Sign in again.")
        self.resumed({"username": self.settings["username"]})
        self.message(str(err))

    def session_ended(self):
        self.stop_support()
        self.end_session()
        self.show_sign_in("Your session ended. Sign in again.")

    def end_session(self):
        self.drop_recording()
        self.files.clear()
        self.draw_files()
        if self.events:
            self.events.stop()
            self.events = None
        self.settings["token"] = ""
        self.client.token = ""
        self.save()
        self.conv.clear()
        self.signed_in = False
        self.update_keys()
        self.tray.live(False)

    def sign_out(self):
        self.stop_support()
        client = ServiceClient(self.client.url, self.client.token)
        self.end_session()
        self.work(client.logout, fail=lambda _: None)
        self.show_sign_in()

    def quit(self):
        self.remember_geometry()
        self.drop_recording()
        self.stop_support()
        if self.events:
            self.events.stop()
        self.stop_typing()
        self.tray.stop()
        self.root.after(300, self.root.destroy)

    # -- the service device's events --
    def connection(self, ok, text):
        if ok:
            self.message("")
        elif text:
            self.message(text)
        self.status()

    def event(self, ev):
        kind = ev.get("type")
        if kind in ("state", "question", "recording", "case_deleted"):
            self.refresh_cases()
        if (kind == "recording" and not ev.get("listening") and ev.get("case_id") != self.conv.case_id
                and self.msg.cget("text").endswith(SHOWN_HERE)):
            self.message("")   # Support stopped: the case shown here is no longer beside it.
        if kind == "case_deleted":
            if ev.get("case_id") == self.conv.case_id:
                self.reload_latest()
            return
        view = self.conv.view
        changed = self.conv.apply(ev)
        if ev.get("type") == "question":
            self.reviewed = None
        if self.conv.view != view or ev.get("type") in ("question", "state"):
            self.held = False  # Fit automatically takes the line again.
            changed = changed or "live"
        if ev.get("type") == "state" and self.reviewed and not self.conv.item(self.reviewed):
            self.reviewed = None
        if changed:
            self.dirty.add(changed)

    def reload_latest(self):
        """The case shown here was deleted: show the account's open case."""
        self.work(lambda: core.open_case_state(self.client), lambda state: self.event({**state, "type": "state"}))

    # -- Video chat case: the picker --
    def refresh_cases(self):
        if self.cases_timer:
            self.root.after_cancel(self.cases_timer)
        self.cases_timer = self.root.after(250, self.fetch_cases)

    def fetch_cases(self):
        self.cases_timer = None
        if self.signed_in:
            self.work(lambda: self.client.json("GET", "/api/cases"), self.got_cases, lambda _: None)

    def got_cases(self, result):
        self.case_list = result if isinstance(result, dict) else {"cases": []}
        self.dirty.add("cases")

    def pick_case(self, case_id):
        """Picked: opened for the whole account, unless it is open already. While support runs it is only shown here,
        and the live case's questions wait until it is picked again."""
        live = bool(self.support) or self.conv.listening
        if case_id == self.conv.case_id and (live or self.case_list.get("continues") == case_id):
            return
        self.message("")
        if live:
            def shown(state):
                self.event({**state, "type": "state", "listening": True})
                self.message(f"Case {case_id} is shown here. {SHOWN_HERE}")
            self.work(lambda: self.client.json("GET", f"/api/cases/{case_id}"), shown)
        else:
            self.work(lambda: core.open_case(self.client, case_id), lambda _: self.message(
                f"Case {case_id} is open. Start support continues it."))
        self.drawn_cases = None   # Until the case comes, the picker shows the one on screen.
        self.dirty.add("cases")

    def redraw(self):
        dirty, self.dirty = self.dirty, set()
        if dirty & {"settings", "all"}:
            self.mode_var.set(MODES.get(self.conv.mode, MODES["current"]))
            self.sentences_var.set(sentences_label(self.conv.sentences))
            self.effort_var.set(EFFORTS.get(self.conv.effort, EFFORTS["low"]))
        if dirty & {"all", "item", "live", "listening"}:
            self.draw_main()
        if dirty & {"all", "item"}:
            self.draw_history()
        self.draw_case()
        self.status()

    def draw_case(self):
        case_id = self.conv.case_id
        cases, recording = self.case_list.get("cases") or [], self.case_list.get("recording")
        live = bool(self.support) or self.conv.listening
        # Start support here continues the case on screen (toggle_support names it), so that is the one marked.
        continues = None if live else case_id
        key = (case_id, recording, live, tuple((c["id"], c.get("turns")) for c in cases))
        if key != self.drawn_cases:
            self.drawn_cases = key
            menu = self.case_menu["menu"]
            menu.delete(0, "end")
            for case in cases:
                menu.add_command(label=core.case_choice(case, recording, continues),
                                 command=lambda cid=case["id"]: self.pick_case(cid))
            shown = next((c for c in cases if c["id"] == case_id), None)
            self.case_label = (core.case_choice(shown, recording, continues) if shown
                               else f"Case {case_id}" if case_id is not None else "New case")
            self.fit_case_label()
        self.save_button.configure(state="normal" if self.conv.items else "disabled")
        self.delete_button.configure(state="normal" if case_id is not None else "disabled")

    def shown_item(self):
        return self.conv.item(self.reviewed) if self.reviewed else (self.conv.items[-1] if self.conv.items else None)

    def draw_main(self):
        item = self.shown_item()
        # The other person's words, as they are recognized, fill the question view until they become the question.
        speech = self.conv.said if self.conv.view == "said" and not self.reviewed else ""
        self.head_label.configure(text="Earlier question" if self.reviewed else "Question" if item or speech else "")
        if self.reviewed:
            self.latest_button.pack(side="right")
        else:
            self.latest_button.pack_forget()
        self.fit_qa()
        if speech:
            self.fill(self.question, [(speech, "speech"), (" ▍", "muted")])
            self.question.see("end")  # The newest words in view.
        elif item:
            self.fill(self.question, [(item["question"], None)])
        else:
            self.fill(self.question, [("Waiting for the other person to talk…", "muted")])
        if item:
            self.render_answer(self.answer, item)
        else:
            self.fill(self.answer, [])

    def fit_state(self):
        """What has the room: "question" (their words as they speak, or their question while it waits for its
        answer), "answer", or "line" where the line was put (Fit automatically off, or the line dragged since the
        view last changed). As fitState in the web panel."""
        if not self.settings["auto_fit"] or self.held:
            return "line"
        if self.reviewed:
            return "answer"
        return "question" if self.conv.view == "said" else self.conv.view

    def fit_qa(self):
        """Put the line between the question and its answer where fit_state says."""
        total = self.qa.winfo_height()
        if total <= 1 or getattr(self, "dragging", False):
            return
        state = self.fit_state()
        if state == "question":
            y = total
        elif state == "answer":  # One line of question, and the space under it.
            y = self.fonts["question"].metrics("linespace") + 4 + self.settings["spacing"]
        else:
            y = round(total * self.settings["question_size"] / 100)
        if abs(self.qa.sash_coord(0)[1] - y) > 1:
            self.qa.sash_place(0, 0, max(0, min(total, y)))

    def grab_line(self, _event):
        self.dragging = True
        if self.settings["auto_fit"]:
            self.held = True  # Until the next question: the line stays where it is put.

    def drop_line(self, _event):
        self.dragging = False
        total = self.qa.winfo_height()
        if total > 1:
            share = round(self.qa.sash_coord(0)[1] / total * 100)
            self.settings["question_size"] = max(core.QUESTION_SIZE[0], min(core.QUESTION_SIZE[1], share))
            self.save()
        self.draw_main()

    def set_auto_fit(self):
        self.settings["auto_fit"] = bool(self.auto_fit_var.get())
        self.held = False
        self.save()
        self.draw_main()

    def fill(self, box, spans):
        box.configure(state="normal")
        box.delete("1.0", "end")
        for text, tag in spans:
            box.insert("end", text, tag or ())
        box.configure(state="disabled")

    def render_answer(self, box, item):
        """Write an answer with its formatting: bold, lists, headings, and code as code."""
        box.configure(state="normal")
        at_bottom = box.yview()[1] > 0.98
        box.delete("1.0", "end")
        self.answer_into(box, item.get("answer") or "")
        if item.get("error"):
            box.insert("end", ("\n" if item.get("answer") else "") + item["error"], ("err",))
        elif not item.get("done"):
            box.insert("end", " ▍", ("muted",))
        box.configure(state="disabled")
        if at_bottom and not item.get("done"):
            box.see("end")

    def answer_into(self, box, text, extra=()):
        first = True
        for block in core.answer_blocks(text):
            if not first:
                box.insert("end", "\n", ("gap",) + tuple(extra))
            first = False
            kind = block["kind"]
            if kind == "code":
                box.insert("end", block["text"] + "\n", ("codeblock",) + tuple(extra))
                continue
            if kind == "h":
                box.insert("end", block["text"] + "\n", ("h",) + tuple(extra))
                continue
            rows = block["lines"] if kind == "p" else block["items"]
            for index, row in enumerate(rows):
                tags = tuple(extra) + (("li",) if kind != "p" else ())
                if kind == "ul":
                    box.insert("end", "•  ", ("strong",) + tags)
                elif kind == "ol":
                    box.insert("end", f"{block['start'] + index}.  ", ("strong",) + tags)
                for span, style in core.inline_spans(row):
                    box.insert("end", span, ((style,) if style else ()) + tags)
                box.insert("end", "\n", tags)

    def draw_history(self):
        box = self.history
        top = box.yview()
        at_bottom = self.rail_at_end or top[1] > 0.98
        box.configure(state="normal")
        box.delete("1.0", "end")
        if not self.conv.items:
            box.insert("end", "No questions yet.", ("muted",))
        for item in self.conv.items:
            picked = ("picked",) if item["id"] == self.reviewed else ()
            box.insert("end", item["question"] + "\n", ("q", f"q{item['id']}") + picked)
            if item["answer"]:
                self.answer_into(box, item["answer"], ("a",))
            if item["error"]:
                box.insert("end", item["error"] + "\n", ("a", "err"))
            elif not item["done"]:
                box.insert("end", "…\n", ("a", "muted"))
        box.configure(state="disabled")
        if at_bottom:
            self.rail_to_end()
        else:
            box.yview_moveto(top[0])

    def rail_to_end(self):
        """The conversation scrolled to its latest question. Tk measures wrapped lines later, so they are measured first
        (sync), or the end would be missed."""
        try:
            self.history.tk.call(self.history._w, "sync")
        except tk.TclError:
            pass
        self.history.yview_moveto(1.0)

    def pick(self, event):
        index = self.history.index(f"@{event.x},{event.y}")
        tag = next((t for t in self.history.tag_names(index) if t.startswith("q") and t[1:].isdigit()), None)
        if tag:
            tid = int(tag[1:])
            self.reviewed = None if self.conv.items and self.conv.items[-1]["id"] == tid else tid
            self.dirty.update({"all"})

    def show_latest(self):
        self.reviewed = None
        self.dirty.add("all")

    def status(self, text=None):
        if text is None:
            if not self.signed_in:
                text = "Signed out"
            elif self.support and not self.support.ready.is_set():
                text = "Starting support…"
            elif self.support:
                text = "Support running · listening to the call"
            elif self.conv.listening:
                text = "Support is running elsewhere (the browser extension)"
            elif self.events and self.events.ws:
                text = "Connected"
            else:
                text = "Connecting…"
        self.state_label.configure(text=text)
        live = bool(self.support) or self.conv.listening
        color = self.theme["live"] if live else self.theme["ok"] if self.signed_in and self.events and self.events.ws else "#888"
        self.dot.itemconfigure("dot", fill=color)
        self.start.configure(text="Stop support" if self.support else "Start support",
                             bg=self.theme["live"] if self.support else self.theme["button"],
                             fg="#ffffff" if self.support else self.theme["ink"])
        manual = self.conv.mode == "manual" or bool(self.conv.said)
        self.generate_button.configure(state="normal" if manual and self.signed_in else "disabled")
        self.typing_button.configure(text="Stop typing" if self.typing else self.with_key("Typing", "typing_hotkey"))

    def message(self, text, error=False):
        self.msg.configure(text=text, fg=self.theme["err"] if error else self.theme["muted"])

    def meter(self):
        width = int(60 * (self.audio_level if self.support and self.support.ready.is_set() else 0))
        self.level_bar.coords("level", 0, 0, width, 8)

    # -- the question box --
    def enter(self, event):
        if event.state & 0x0001:  # Shift: a new line.
            return None
        self.ask()
        return "break"

    def grow(self, _=None):
        self.ask_box.edit_modified(False)
        if self.box_text():
            self.ask_hint.place_forget()
        elif not self.ask_hint.winfo_ismapped():
            self.ask_hint.place(x=12, y=6)
        lines = display_lines(self.ask_box)
        self.ask_box.configure(height=max(2, min(8, lines)))

    def box_text(self):
        return self.ask_box.get("1.0", "end-1c")

    def clear_box(self):
        self.ask_box.delete("1.0", "end")
        self.grow()

    def ask(self):
        text = self.box_text().strip()
        if any(f["uploading"] for f in self.files):
            return self.message("Wait until the files are in the question.", True)
        if not text and not self.files:
            return self.message("Type a question first.", True)
        sent = list(self.files)
        data = {"text": text, **({"case_id": self.conv.case_id} if self.conv.case_id is not None else {}),
                **({"attachments": [f["id"] for f in sent]} if sent else {})}
        self.ask_button.configure(state="disabled")

        def done(_):
            self.ask_button.configure(state="normal")
            self.clear_box()
            self.files = [f for f in self.files if f not in sent]  # Asked: they went with the question.
            self.draw_files()
            self.message("")

        def fail(err):
            self.ask_button.configure(state="normal")
            self.message(str(err), True)
        self.work(lambda: self.client.json("POST", "/api/ask", data), done, fail)

    def insert(self):
        """The question box's text becomes the answer of the latest question, in place of the model's answer."""
        text = self.box_text()
        if not text.strip():
            return self.message("Type the answer to insert first.", True)
        data = {"text": text, **({"case_id": self.conv.case_id} if self.conv.case_id is not None else {})}

        def done(_):
            self.clear_box()
            self.reviewed = None
            self.message("Inserted as the answer.")
        self.work(lambda: self.client.json("POST", "/api/insert", data), done)

    def generate(self):
        if not self.signed_in:
            return
        if self.conv.case_id is None:
            return self.message("Start support or ask a question first.", True)
        case_id = self.conv.case_id
        self.message("")
        self.work(lambda: self.client.json("POST", "/api/generate", {"case_id": case_id}))

    def set_mode(self, label):
        mode = next((k for k, v in MODES.items() if v == label), "current")
        if self.support:
            self.mode_var.set(MODES[self.conv.mode])
            return self.message("Stop support to change how answers are made.", True)
        def done(_):
            self.conv.apply({"type": "mode", "mode": mode})
            self.dirty.add("settings")
        self.work(lambda: self.client.json("PUT", "/api/mode", {"mode": mode}), done)

    def set_sentences(self, value):
        self.work(lambda: self.client.json("PUT", "/api/sentences", {"sentences": int(value.split()[0])}))

    def set_effort(self, label):
        effort = next((k for k, v in EFFORTS.items() if v == label), "low")

        def back(err):
            self.effort_var.set(EFFORTS.get(self.conv.effort, EFFORTS["low"]))
            self.message(str(err), True)
        self.work(lambda: self.client.json("PUT", "/api/effort", {"effort": effort}), fail=back)

    def save_text(self):
        turns = self.conv.items
        if not turns:
            return self.message("There is nothing to save yet.", True)
        when = turns[0].get("t") or time.time()
        path = filedialog.asksaveasfilename(parent=self.root, defaultextension=".txt",
                                            initialfile=core.conversation_file(self.conv.case_id, when),
                                            filetypes=[("Text", "*.txt")])
        if path:
            with open(path, "w", encoding="utf-8") as out:
                out.write(core.conversation_text(self.conv.case_id, when, turns))
            self.message("Saved " + path)

    def new_case(self):
        self.work(lambda: self.client.json("POST", "/api/cases", {}), lambda _: self.message("A new conversation."))

    def delete_case(self):
        case_id = self.conv.case_id
        if case_id is None:
            return
        if messagebox.askyesno("Delete case", "Delete this case and its questions and answers?", parent=self.root):
            self.work(lambda: self.client.json("DELETE", f"/api/cases/{case_id}"), lambda _: self.message("Deleted."))

    # -- files in the question box: added, pasted or captured; × takes one out --
    def draw_files(self):
        """The files in the question, above the box: a small picture or a sign, the name, and ×."""
        if not hasattr(self, "chips"):
            return
        for widget in self.chips.winfo_children():
            widget.destroy()
        t = self.theme
        for item in self.files:
            chip = tk.Frame(self.chips, bg=t["code"], padx=4, pady=2)
            if item.get("thumb") is not None:
                tk.Label(chip, image=item["thumb"], bg=t["code"], bd=0).pack(side="left", padx=(0, 4))
            else:
                tk.Label(chip, text=SIGN[item["kind"]], bg=t["code"], fg=t["accent"], font=self.fonts["bold"]).pack(side="left")
            name = item["name"] if len(item["name"]) <= 28 else item["name"][:12] + "…" + item["name"][-14:]
            tk.Label(chip, text=name + (" · uploading…" if item["uploading"] else ""), bg=t["code"],
                     fg=t["muted"] if item["uploading"] else t["ink"], font=self.fonts["ui"]).pack(side="left")
            tk.Button(chip, text="×", command=lambda i=item: self.drop_file(i), relief="flat", bd=0, padx=4, pady=0,
                      highlightthickness=0, cursor="hand2", font=self.fonts["bold"], bg=t["code"], fg=t["muted"],
                      activebackground=t["active"], activeforeground=t["ink"]).pack(side="left", padx=(4, 0))
        if self.files and not self.chips.winfo_ismapped():
            self.chips.pack(side="top", fill="x")
        elif not self.files and self.chips.winfo_ismapped():
            self.chips.pack_forget()
        self.flow_files()

    def flow_files(self, _event=None):
        """The files in rows as wide as the box: a file that does not fit on a row starts the next."""
        chips = self.chips.winfo_children()
        if not chips:
            return
        self.chips.update_idletasks()
        width = self.chips.winfo_width() if self.chips.winfo_width() > 1 else self.ask_box.winfo_width()
        x = y = row = 0
        for chip in chips:
            w, h = chip.winfo_reqwidth(), chip.winfo_reqheight()
            if x and x + w > width:
                x, y, row = 0, y + row + 4, 0
            chip.place(x=x, y=y)
            x, row = x + w + 6, max(row, h)
        if self.chips.winfo_reqheight() != y + row + 4:
            self.chips.configure(height=y + row + 4)

    def drop_file(self, item):
        """× on a file: out of the question, and the service device lets it go."""
        if item in self.files:
            self.files.remove(item)
            self.draw_files()
        if item.get("id"):
            attachment = item["id"]
            self.work(lambda: core.detach(self.client, attachment), fail=lambda _: None)

    def room_for_files(self, count=1):
        if len(self.files) + count > MAX_FILES:
            self.message(f"A question carries at most {MAX_FILES} files.", True)
            return False
        return True

    def thumbnail(self, image):
        if ImageTk is None or image is None:
            return None
        try:
            image = image.convert("RGB")
            image.thumbnail((48, 32))
            return ImageTk.PhotoImage(image, master=self.root)
        except Exception:
            return None

    def add_data(self, name, data, mime, kind, image=None):
        """Put a file in the question: it shows at once, and Ask waits until the service device has it."""
        if not self.room_for_files():
            return
        item = {"id": None, "kind": kind, "name": name, "uploading": True, "thumb": self.thumbnail(image)}
        self.files.append(item)
        self.draw_files()
        client = self.client

        def done(found):
            if item not in self.files:  # Taken out while it uploaded.
                return self.work(lambda: core.detach(client, found["id"]), fail=lambda _: None)
            item.update(id=found["id"], kind=found.get("kind") or kind, uploading=False)
            self.draw_files()

        def fail(err):
            if item in self.files:
                self.files.remove(item)
                self.draw_files()
            self.message(f"{name}: {err}", True)
        self.work(lambda: core.upload(client, name, data, mime), done, fail)

    def add_paths(self, paths):
        for path in paths:
            name = os.path.basename(path)
            found = core.file_type(name)
            if not found:
                self.message(f"{name}: only pictures (PNG, JPEG, GIF, WebP), recordings and videos.", True)
                continue
            if not self.room_for_files():
                break
            try:
                if os.path.getsize(path) > 100 * 1024 * 1024:
                    self.message(f"{name} is larger than 100 MB.", True)
                    continue
                with open(path, "rb") as f:
                    data = f.read()
            except OSError as err:
                self.message(f"{name}: {err.strerror or err}", True)
                continue
            image = None
            if found[0] == "image" and Image is not None:
                try:
                    import io
                    image = Image.open(io.BytesIO(data))
                except Exception:
                    image = None
            self.add_data(name, data, found[1], found[0], image)

    def add_file(self):
        if not self.signed_in or not self.room_for_files():
            return
        kinds = " ".join(f"*{ext}" for ext in (*core.IMAGE_TYPES, *core.AUDIO_TYPES, *core.VIDEO_TYPES))
        paths = filedialog.askopenfilenames(parent=self.root, title="Add pictures, recordings or videos to the question",
                                            filetypes=[("Pictures, recordings and videos", kinds), ("All files", "*.*")])
        self.add_paths(list(paths or []))

    def paste(self, _event):
        """Ctrl+V with a picture or files copied: they go in the question. Text pastes as text."""
        if Image is None or not self.signed_in:
            return None
        try:
            from PIL import ImageGrab
            copied = ImageGrab.grabclipboard()
        except Exception:
            return None
        if isinstance(copied, list) and copied:
            self.add_paths([p for p in copied if isinstance(p, str)])
            return "break"
        if copied is not None and hasattr(copied, "save"):
            import io
            out = io.BytesIO()
            copied.save(out, "PNG")
            data, name, mime = out.getvalue(), f"pasted-{core.stamp()}.png", "image/png"
            if len(data) > 4 * 1024 * 1024:  # A big screenshot: a JPEG keeps it under the 5 MB a picture may have.
                data, name, mime = core.jpeg(copied), name[:-4] + ".jpg", "image/jpeg"
            self.add_data(name, data, mime, "image", copied)
            return "break"
        return None

    # Capture: a picture of this computer's screen at once; a recording of its sound or its screen from the first
    # press to the second (CAPTURE_LONGEST seconds at most). The button shows Stop and the time while it records.
    def capture_file(self, kind):
        if not self.signed_in:
            return
        if self.recording:
            if self.recording["kind"] == kind:
                self.stop_recording()
            return
        if not self.room_for_files():
            return
        if kind == "image":
            return self.capture_image()
        problem = self.capture_problem(kind)
        if problem:
            return self.message(problem, True)
        grab, what = core.grab_screen, "the screen"
        if kind == "video":
            grab, what, problem = self.capture_target()
            if problem:
                return self.message(problem, True)
        holder = {}
        try:
            holder["rec"] = core.Recording(kind, self.settings["speaker"], grab=grab,
                                           on_end=lambda error: self.post(self.recording_ended, holder["rec"], error))
        except Exception as err:
            return self.message(f"Cannot start the recording: {err}", True)
        self.recording = {"kind": kind, "rec": holder["rec"], "timer": None}
        self.tick_recording()
        self.message(f"Recording {'the sound' if kind == 'audio' else what + ' and the sound'}… "
                     "Press Stop to put it in the question (2 minutes at most).")

    @staticmethod
    def capture_problem(kind):
        """Why a recording cannot run on this computer, or ""."""
        import importlib.util
        if not IS_WINDOWS:
            return "Capture-Audio and Capture-Video record this computer's speakers, which works on Windows only."
        missing = [name for module, name in (("soundcard", "soundcard"), ("av", "PyAV"), ("PIL", "Pillow"))
                   if (kind == "video" or module == "soundcard") and not importlib.util.find_spec(module)]
        return f"Capture-{kind.capitalize()} needs {' and '.join(missing)}. Run install-qa.bat again." if missing else ""

    def capture_image(self):
        """A picture of the program last used, or of every screen (Settings > Capture). This window steps out of the
        picture for a moment, then comes back."""
        if Image is None:
            return self.message("Capture-Image needs Pillow. Run install-qa.bat again.", True)
        take, what, problem = self.capture_target()
        if problem:
            return self.message(problem, True)
        button = self.capture_buttons["image"]
        button.configure(state="disabled")
        self.message(f"Capturing {what}…")
        shown = self.root.winfo_viewable()
        if shown:
            self.root.attributes("-alpha", 0.0)

        def back():
            button.configure(state="normal")
            self.root.attributes("-alpha", self.settings["opacity"])

        def grab():
            image = take()
            return image, core.jpeg(image)

        def done(result):
            back()
            self.message("")
            image, data = result
            self.add_data(f"screen-{core.stamp()}.jpg", data, "image/jpeg", "image", image)

        def fail(err):
            back()
            self.message(f"Cannot capture {what}: {err}", True)
        self.root.after(250 if shown else 0, lambda: self.work(grab, done, fail))  # Windows redraws without it first.

    def tick_recording(self):
        recording = self.recording
        if not recording:
            return
        self.show_captures()
        recording["timer"] = self.root.after(500, self.tick_recording)

    def show_captures(self):
        if not hasattr(self, "capture_buttons"):
            return
        t = self.theme
        for kind, b in self.capture_buttons.items():
            on = bool(self.recording) and self.recording["kind"] == kind
            if on:
                s = int(self.recording["rec"].seconds())
                b.configure(text=f"Stop · {s // 60}:{s % 60:02d}", bg=t["live"], fg="#ffffff", activebackground=t["live"])
            else:
                b.configure(text="Capture-" + kind.capitalize(), bg=t["button"], fg=t["ink"], activebackground=t["active"],
                            state="disabled" if self.recording else "normal")

    def stop_recording(self, error=""):
        """Stop: the recording goes in the question. error: why it stopped by itself, told once it is saved."""
        recording, self.recording = self.recording, None
        if not recording:
            return
        if recording["timer"]:
            self.root.after_cancel(recording["timer"])
        self.show_captures()
        rec = recording["rec"]
        self.message("Saving the recording…")

        def done(result):
            name, data, mime = result
            self.message(error, bool(error))
            self.add_data(name, data, mime, recording["kind"])

        def fail(err):
            self.message(str(err), True)
        self.work(rec.finish, done, fail)

    def recording_ended(self, rec, error):
        """The recording stopped by itself: the time was up, or the sound or the screen failed."""
        if self.recording and self.recording["rec"] is rec:
            self.stop_recording(error)

    def drop_recording(self):
        """Signing out or quitting: a recording in progress stops and is let go."""
        recording, self.recording = self.recording, None
        if recording:
            if recording["timer"]:
                self.root.after_cancel(recording["timer"])
            recording["rec"].stop()
            self.show_captures()

    # -- Typing: the question box's text, typed like a person into the app last used --
    def watch_focus(self):
        """Remember the last app window used, for Typing pressed here. The taskbar, the tray and the desktop are not
        where text goes, so clicking the tray icon does not count."""
        if self.keyboard:
            window = self.keyboard.foreground()
            if window and not self.keyboard.is_own(window) and window_class(window) not in SHELL:
                self.last_window = window
        self.root.after(250, self.watch_focus)

    def type_now(self):
        if self.typing:
            return self.stop_typing()
        if not self.keyboard:
            return self.message("Typing into other apps works on Windows only.", True)
        text = self.box_text().strip()
        if not text:
            return self.message("Type a question first.", True)
        foreground = self.keyboard.foreground()
        if foreground and self.keyboard.is_own(foreground):  # Pressed here: type into the app used before.
            if not self.last_window:
                return self.message("Click into the box where the text should go, then press Typing.", True)
            ctypes.windll.user32.SetForegroundWindow(ctypes.c_void_p(self.last_window))
        stop = self.typing = threading.Event()
        self.keys.set(3, ESCAPE, self.stop_typing)
        self.status()
        self.message("Typing… (Esc stops it)")
        cps = self.conv.cps

        def run():
            time.sleep(0.15)  # The other app takes the focus.
            return self.keyboard.type_like_person(text, cps, stop.is_set)

        def done(left):
            self.typing_finished(stop)
            if left:
                self.message(f"Typing stopped, {left} characters left.")
            else:
                self.clear_box()
                self.message("Typed.")

        def fail(err):
            self.typing_finished(stop)
            self.message(str(err), True)
        self.work(run, done, fail)

    def typing_finished(self, stop):
        if self.typing is stop:
            self.typing = None
            self.keys.set(3, None, None)
            self.status()

    def stop_typing(self):
        if self.typing:
            self.typing.set()

    # -- Start support: the call's audio to the service device --
    def toggle_support(self):
        if self.support:
            return self.stop_support()
        if not self.signed_in:
            return self.show()
        if self.conv.listening:
            return self.message("Support is already running for this account, in the browser extension. "
                                "Stop it there first.", True)
        self.show()
        self.message("Starting…")
        self.audio_level = 0.0
        this = {}  # The callbacks name their own run, so a late one never touches the next Start support.
        # It goes on in the case on screen, which opens in every window; a new case only when there is none.
        this["support"] = self.support = core.Support(
            self.client, on_waiting=lambda text: self.post(self.support_waiting, this, text),
            on_ready=lambda case_id: self.post(self.support_ready, this),
            on_end=lambda error: self.post(self.support_ended, this, error), case_id=self.conv.case_id)
        self.tray.live(True)
        self.status()

    def support_waiting(self, this, text):
        if self.support is this["support"]:
            self.message(text)

    def support_ready(self, this):
        support = self.support
        if not support or support is not this["support"]:
            return
        self.message("")

        def block(pcm):
            support.send(pcm)
            self.audio_level = core.level(pcm)
        self.capture = core.SpeakerCapture(self.settings["speaker"], block,
                                           lambda error: self.post(self.capture_failed, support, error))
        self.status()

    def capture_failed(self, support, error):
        if self.support is support:
            self.stop_support()
            self.message(error, True)

    def stop_support(self):
        if self.capture:
            self.capture.stop()
            self.capture = None
        if self.support:
            support, self.support = self.support, None
            support.stop()
        self.tray.live(False)
        self.status()

    def support_ended(self, this, error):
        if self.support is not this["support"]:
            if error and self.support is None:
                self.message(error, True)
            return
        if self.capture:
            self.capture.stop()
            self.capture = None
        self.support = None
        self.tray.live(False)
        self.status()
        if error:
            self.message(error, True)
            self.show()


def main():
    own_windows_dpi()
    if not single_instance():
        root = tk.Tk()
        root.withdraw()
        messagebox.showinfo("Video Chat Assistant", "Questions & answers is already running. Look for its icon in the "
                            "notification area, next to the clock.")
        return
    root = tk.Tk()
    root.withdraw()  # Starts in the notification area; the window shows when it is needed or asked for.
    try:
        App(root)
    except Exception:
        APP_DIR.mkdir(parents=True, exist_ok=True)
        (APP_DIR / "qa_error.txt").write_text(traceback.format_exc(), "utf-8")
        raise
    root.mainloop()
    # Quit: the tray's own threads may still wait on Windows' shell. Nothing is left to save, so end at once.
    sys.stdout.flush()
    os._exit(0)


if __name__ == "__main__":
    main()
