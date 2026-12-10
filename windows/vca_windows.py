"""Video Chat Assistant for Windows. Speak in your language. The app types it in English, or says it in English.

Start with start.bat, or: python vca_windows.py
"""
import queue
import sys
import threading
import time
import tkinter as tk
import traceback
from tkinter import messagebox, ttk

from voice_core import (APP_DIR, LANGUAGES, LOCAL_MODELS, RATE, VOICES, Level, LocalEngine, Pipeline, ServiceClient,
                        ServiceError, load_settings, microphone_problem, resample, save_settings, to_pcm16, typing_label)
from win_input import HOTKEYS, IS_WINDOWS, Hotkey, Typer, TypingError

try:
    import sounddevice as sd
except (ImportError, OSError) as err:  # OSError: PortAudio is missing.
    sd, SOUND_ERROR = None, f"Audio is not available: {err}. Run install.bat again."
else:
    SOUND_ERROR = ""

DEFAULT_DEVICE = "System default"
TEST_SENTENCE = "Hello. This is how your English voice sounds."
CHECK_EVERY = 10  # Seconds between checks that the service device is reachable and the session is valid.
MAX_SENTENCES = 30  # The most sentences an answer can have. The service device checks the same (SENTENCES).
GREEN, AMBER, RED, GREY = "#206349", "#9a6200", "#a6372a", "#5b6b62"


def device_names(kind):
    """Names of the input or output devices of the default host API, so each device is listed once."""
    if not sd:
        return []
    try:
        api = sd.query_devices(kind=kind)["hostapi"]
        channels = "max_input_channels" if kind == "input" else "max_output_channels"
        return [d["name"] for d in sd.query_devices() if d["hostapi"] == api and d[channels] > 0]
    except Exception:
        return []


def device_index(name, kind):
    if not name or name == DEFAULT_DEVICE:
        return None
    channels = "max_input_channels" if kind == "input" else "max_output_channels"
    for index, d in enumerate(sd.query_devices()):
        if d["name"] == name and d[channels] > 0:
            return index
    return None


class Player:
    """Play the voice on an output device. A virtual cable as the output lets the call hear it."""
    def __init__(self):
        self.busy = threading.Event()

    def play(self, audio, rate, device):
        if not sd:
            raise RuntimeError(SOUND_ERROR)
        index = device_index(device, "output")
        target = int(sd.query_devices(index if index is not None else sd.default.device[1])["default_samplerate"])
        self.busy.set()
        try:
            sd.play(resample(audio, rate, target), target, device=index, blocking=True)
        finally:
            self.busy.clear()


class App:
    def __init__(self, root):
        self.root, self.settings = root, load_settings()
        self.client = ServiceClient(self.settings["server"], self.settings["token"])
        self.events = queue.Queue()
        self.local = LocalEngine(progress=lambda text: self.notify("info", text))
        self.typer, self.player = Typer(), Player()
        self.pipeline = Pipeline(self.settings, lambda: self.client, self.local, self.typer, self.player, self.notify)
        self.stream, self.live, self.hotkey, self.session = None, None, None, 0
        self.level, self.listening_since, self.mic_warned = Level(), 0.0, False
        self.writing = False  # The log's last line is English text that the next piece continues.
        self.username, self.wake, self.closing = "", threading.Event(), threading.Event()
        self._sentences = 3  # Answer length for this account, kept on the service device. Shared with the extension.
        self.vars = {}
        self.build()
        self.bind_hotkey()
        self.root.after(100, self.poll)
        self.background(self.watch)
        if SOUND_ERROR:
            self.log(SOUND_ERROR, "error")

    # Layout
    def var(self, key, kind=tk.StringVar):
        v = self.vars[key] = kind(value=self.settings[key])
        v.trace_add("write", lambda *_: self.changed(key))
        return v

    def build(self):
        root = self.root
        root.title("Video Chat Assistant")
        root.minsize(560, 640)
        frame = ttk.Frame(root, padding=12)
        frame.pack(fill="both", expand=True)
        frame.columnconfigure(0, weight=1)

        box = ttk.LabelFrame(frame, text="Service device", padding=8)
        box.grid(sticky="ew")
        box.columnconfigure(1, weight=1)
        ttk.Label(box, text="URL").grid(row=0, column=0, sticky="w")
        ttk.Entry(box, textvariable=self.var("server")).grid(row=0, column=1, columnspan=2, sticky="ew", pady=2)
        ttk.Label(box, text="Name").grid(row=1, column=0, sticky="w")
        ttk.Entry(box, textvariable=self.var("username")).grid(row=1, column=1, columnspan=2, sticky="ew", pady=2)
        ttk.Label(box, text="Password").grid(row=2, column=0, sticky="w")
        self.password = ttk.Entry(box, show="•")
        self.password.grid(row=2, column=1, sticky="ew", pady=2)
        self.password.bind("<Return>", lambda _: self.connect())
        self.connect_button = ttk.Button(box, text="Connect", command=self.connect)
        self.connect_button.grid(row=2, column=2, padx=(6, 0))
        self.status = ttk.Label(box, text="● Not connected", foreground=GREY, wraplength=500)
        self.status.grid(row=3, column=0, columnspan=3, sticky="w", pady=(4, 0))

        box = ttk.LabelFrame(frame, text="Translation", padding=8)
        box.grid(sticky="ew", pady=(8, 0))
        box.columnconfigure(1, weight=1)
        ttk.Label(box, text="Mode").grid(row=0, column=0, sticky="w")
        modes = ttk.Frame(box)
        modes.grid(row=0, column=1, sticky="w")
        mode = self.var("mode")
        ttk.Radiobutton(modes, text="Typing", value="typing", variable=mode).pack(side="left")
        ttk.Radiobutton(modes, text="Speech", value="speech", variable=mode).pack(side="left", padx=8)
        ttk.Label(box, text="I speak").grid(row=1, column=0, sticky="w")
        self.language = ttk.Combobox(box, state="readonly", values=[name for _, name in LANGUAGES])
        self.language.grid(row=1, column=1, sticky="ew", pady=2)
        self.language.set(dict(LANGUAGES).get(self.settings["language"], "Japanese"))
        self.language.bind("<<ComboboxSelected>>", lambda _: self.set("language", LANGUAGES[self.language.current()][0]))
        ttk.Label(box, text="Text and voice in English. Choosing your language is faster than detecting it.",
                  foreground="#5b6b62").grid(row=2, column=1, sticky="w")
        ttk.Label(box, text="Process on").grid(row=3, column=0, sticky="w")
        where = ttk.Frame(box)
        where.grid(row=3, column=1, sticky="w")
        self.var("where")
        ttk.Radiobutton(where, text="Service device", value="server", variable=self.vars["where"]).pack(side="left")
        ttk.Radiobutton(where, text="This computer", value="local", variable=self.vars["where"]).pack(side="left", padx=8)
        ttk.Label(box, text="Local model").grid(row=4, column=0, sticky="w")
        self.local_model = ttk.Combobox(box, state="readonly", values=[label for _, label in LOCAL_MODELS])
        self.local_model.grid(row=4, column=1, sticky="ew", pady=2)
        self.local_model.set(dict(LOCAL_MODELS).get(self.settings["local_model"], LOCAL_MODELS[0][1]))
        self.local_model.bind("<<ComboboxSelected>>", lambda _: self.set("local_model", LOCAL_MODELS[self.local_model.current()][0]))
        ttk.Label(box, text="Microphone").grid(row=5, column=0, sticky="w")
        self.microphone = ttk.Combobox(box, state="readonly", values=[DEFAULT_DEVICE, *device_names("input")])
        self.microphone.grid(row=5, column=1, sticky="ew", pady=2)
        self.microphone.set(self.settings["microphone"] or DEFAULT_DEVICE)
        self.microphone.bind("<<ComboboxSelected>>", lambda _: self.set("microphone", self.device(self.microphone)))

        box = ttk.LabelFrame(frame, text="Answers", padding=8)
        box.grid(sticky="ew", pady=(8, 0))
        box.columnconfigure(1, weight=1)
        ttk.Label(box, text="Answer length").grid(row=0, column=0, sticky="w")
        self.sentences = ttk.Combobox(box, state="readonly", width=14,
                                      values=[f"{n} sentence" + ("" if n == 1 else "s") for n in range(1, MAX_SENTENCES + 1)])
        self.sentences.grid(row=0, column=1, sticky="w", pady=2)
        self.sentences.bind("<<ComboboxSelected>>", lambda _: self.set_sentences(self.sentences.current() + 1))
        self.show_sentences(self._sentences)
        ttk.Label(box, text="How many sentences an answer has. The same setting as the extension popup and the web console.",
                  foreground=GREY).grid(row=1, column=1, sticky="w")

        box = self.typing_box = ttk.LabelFrame(frame, text="Typing", padding=8)
        box.grid(sticky="ew", pady=(8, 0))
        ttk.Label(box, text="Enter text").grid(row=0, column=0, sticky="w")
        self.typing_label = ttk.Label(box, text=typing_label(self.settings))
        self.typing_label.grid(row=0, column=1, sticky="w", padx=(8, 0))
        ttk.Label(box, text="Set on the service device, in the console's Windows app settings.",
                  foreground=GREY).grid(row=1, column=1, sticky="w", padx=(8, 0))

        box = self.speech_box = ttk.LabelFrame(frame, text="Speech", padding=8)
        box.grid(sticky="ew", pady=(8, 0))
        box.columnconfigure(1, weight=1)
        ttk.Label(box, text="Voice").grid(row=0, column=0, sticky="w")
        self.voice = ttk.Combobox(box, state="readonly", values=list(VOICES.values()))
        self.voice.grid(row=0, column=1, sticky="ew", pady=2)
        self.voice.set(VOICES.get(self.settings["voice"], VOICES["af_heart"]))
        self.voice.bind("<<ComboboxSelected>>", lambda _: self.set("voice", list(VOICES)[self.voice.current()]))
        ttk.Label(box, text="Voice speed").grid(row=1, column=0, sticky="w")
        ttk.Spinbox(box, from_=0.5, to=2.0, increment=0.1, width=6, format="%.1f",
                    textvariable=self.var("speed", tk.DoubleVar)).grid(row=1, column=1, sticky="w", pady=2)
        ttk.Label(box, text="Play on").grid(row=2, column=0, sticky="w")
        self.output = ttk.Combobox(box, state="readonly", values=[DEFAULT_DEVICE, *device_names("output")])
        self.output.grid(row=2, column=1, sticky="ew", pady=2)
        self.output.set(self.settings["output"] or DEFAULT_DEVICE)
        self.output.bind("<<ComboboxSelected>>", lambda _: self.set("output", self.device(self.output)))
        ttk.Label(box, text="For the call to hear it, choose a virtual cable here and as the call's microphone.",
                  foreground="#5b6b62").grid(row=3, column=1, sticky="w")
        ttk.Checkbutton(box, text="Ignore the microphone while the voice plays",
                        variable=self.var("mute_while_speaking", tk.BooleanVar)).grid(row=4, column=1, sticky="w")
        ttk.Button(box, text="Test voice", command=self.test_voice).grid(row=0, column=2, padx=(6, 0))

        bar = ttk.Frame(frame)
        bar.grid(sticky="ew", pady=(10, 0))
        self.start_button = ttk.Button(bar, text="Start listening", command=self.toggle)
        self.start_button.pack(side="left")
        ttk.Label(bar, text="Hotkey").pack(side="left", padx=(12, 4))
        hotkey = ttk.Combobox(bar, state="readonly", width=16, values=list(HOTKEYS), textvariable=self.var("hotkey"))
        hotkey.pack(side="left")
        self.meter = ttk.Progressbar(bar, length=120, maximum=0.2)
        self.meter.pack(side="right")
        ttk.Label(bar, text="Microphone").pack(side="right", padx=(12, 4))

        self.hearing = ttk.Label(frame, text="", foreground=GREY, wraplength=520)  # Words that may still change.
        self.hearing.grid(row=5, sticky="ew", pady=(6, 0))

        frame.rowconfigure(6, weight=1)
        self.text = tk.Text(frame, height=8, wrap="word", state="disabled", relief="solid", borderwidth=1)
        self.text.grid(row=6, sticky="nsew", pady=(10, 0))
        self.text.tag_configure("error", foreground="#a6372a")
        self.text.tag_configure("english", font=("Segoe UI", 10, "bold"))
        self.show_mode()

    def device(self, box):
        return "" if box.get() == DEFAULT_DEVICE else box.get()

    def set(self, key, value):
        self.settings[key] = value
        self.save()

    def show_sentences(self, n):
        """Reflect the account's answer length (kept on the service device) in the selector. UI thread only."""
        if isinstance(n, int) and 1 <= n <= MAX_SENTENCES:
            self._sentences = n
        self.sentences.set(f"{self._sentences} sentence" + ("" if self._sentences == 1 else "s"))

    def set_sentences(self, n):
        """The user picked an answer length: save it to the account so every window matches. UI thread only."""
        if n == self._sentences:
            return
        if not self.client.token:
            self.log("Connect to the service device to change the answer length.", "error")
            self.show_sentences(self._sentences)
            return
        def work():
            try:
                self.client.json("PUT", "/api/sentences", {"sentences": n})
                self.notify("sentences", n)
                self.notify("log", f"Answer length set to {n} sentence" + ("" if n == 1 else "s") + ".")
            except ServiceError as err:
                self.notify("status", f"Could not set the answer length: {err}", RED)
                self.notify("sentences", self._sentences)  # Put the selector back to the saved value.
        self.background(work)

    def changed(self, key):
        try:
            value = self.vars[key].get()
        except (tk.TclError, ValueError):
            return  # A number being edited.
        if key == "speed":
            value = round(max(0.5, min(2.0, float(value))), 1)
        self.settings[key] = value
        if key == "server":
            self.client.url = ServiceClient.normalize(value)
        if key in ("mode", "where"):
            self.show_mode()
            self.wake.set()  # The status says whether the service device has the models this mode needs.
        if key == "hotkey":
            self.bind_hotkey()
        self.save()

    def save(self):
        try:
            save_settings(self.settings)
        except OSError as err:
            self.log(f"Could not save settings: {err}", "error")

    def show_mode(self):
        """Enable the settings of the chosen mode only."""
        def enable(widget, on):
            for child in widget.winfo_children():
                try:
                    child.configure(state=("readonly" if isinstance(child, ttk.Combobox) else "normal") if on else "disabled")
                except tk.TclError:
                    pass  # A frame has no state.
                enable(child, on)
        typing = self.settings["mode"] == "typing"
        enable(self.typing_box, typing)
        enable(self.speech_box, not typing)
        self.local_model.configure(state="readonly" if self.settings["where"] == "local" else "disabled")

    # Messages from other threads arrive here
    def notify(self, kind, *args):
        self.events.put((kind, args))

    def poll(self):
        try:
            while True:
                kind, args = self.events.get_nowait()
                if kind == "text":
                    self.write(args[0])
                elif kind == "partial":
                    if args[1] == self.session:
                        self.hearing.configure(text=args[0])
                elif kind == "status":
                    self.show_status(*args)
                elif kind == "service":
                    self.service_checked(*args)
                elif kind == "sentences":
                    self.show_sentences(args[0])
                elif kind == "signed_in":
                    self.password.delete(0, "end")
                elif kind == "toggle":
                    self.toggle()
                elif kind == "stopped":
                    self.stop(args[0] if args else "")
                elif kind == "ended":
                    self.ended(*args)
                else:
                    self.log(args[0], "error" if kind == "error" else None)
        except queue.Empty:
            pass
        self.meter["value"] = min(0.2, self.level.level) if self.stream else 0
        if self.stream and not self.mic_warned:  # Once per Start.
            if problem := microphone_problem(self.level, time.monotonic() - self.listening_since):
                self.mic_warned = True
                self.log(problem, "error")
        self.root.after(100, self.poll)

    def write(self, text):
        """Show final English text as it comes, continuing the line of the text before it."""
        self.text.configure(state="normal")
        self.text.insert("end", (" " if self.writing else "") + text, "english")
        self.text.see("end")
        self.text.configure(state="disabled")
        self.writing = True

    def log(self, text, tag=None, suffix=""):
        self.text.configure(state="normal")
        if self.writing:
            self.text.insert("end", "\n")
            self.writing = False
        self.text.insert("end", text, tag)
        self.text.insert("end", suffix + "\n")
        self.text.see("end")
        self.text.configure(state="disabled")

    def background(self, work, *args):
        threading.Thread(target=work, args=args, daemon=True).start()

    def show_status(self, text, color=GREY):
        self.status.configure(text="● " + text, foreground=color)
        self.connect_button.configure(text="Disconnect" if self.client.token else "Connect")

    def service_checked(self, user, options):
        """The service device answered. Show it, and take the typing settings it sets for this app."""
        self.username = user["username"]
        if isinstance(user.get("sentences"), int):
            self.show_sentences(user["sentences"])  # Keep in step with changes made in the extension or console.
        problems = []
        if self.settings["where"] == "server":
            if not options.get("translate"):
                problems.append("translation is turned off there")
            if self.settings["mode"] == "speech" and not options.get("voice"):
                problems.append("the voice is turned off there")
        text = f"Connected as {self.username} to {self.client.url}"
        if problems:
            self.show_status(text + ", but " + " and ".join(problems) + ". Ask the administrator to load it.", AMBER)
        else:
            model = options.get("translate")
            self.show_status(text + (f" · translation model {model}" if model else ""), GREEN)
        changed = False
        cps = options.get("cps")
        if type(cps) is int and 0 <= cps <= 30 and cps != self.settings["cps"]:
            self.settings["cps"], changed = cps, True
        if changed:
            self.typing_label.configure(text=typing_label(self.settings))
            self.save()
            self.log("Typing set on the service device: " + typing_label(self.settings) + ".")

    # Service device
    def connect(self):
        if self.client.token:
            self.background(self.disconnect)
            return
        username, password = self.settings["username"].strip(), self.password.get()
        if not username or not password:
            self.log("Enter the name and password of your account on the service device.", "error")
            return
        self.show_status("Connecting…")
        self.background(self.sign_in, username, password)

    def sign_in(self, username, password):
        try:
            self.client.login(username, password, waiting=lambda text: self.notify("status", text, AMBER))
        except ServiceError as err:
            self.notify("status", f"Not connected: {err}", RED)
            return
        self.settings["token"] = self.client.token
        self.save()
        self.notify("signed_in")  # Tk may be used from its own thread only.
        self.wake.set()  # Check the service device now.

    def watch(self):
        """Check the service device every few seconds, so the status shows whether it is still connected."""
        while not self.closing.is_set():
            if self.client.token:
                try:
                    self.notify("service", self.client.me(), self.client.options())
                except ServiceError as err:
                    if err.status == 401:
                        self.forget_session()
                        self.notify("status", "Not connected: the session ended. Sign in again.", RED)
                    else:
                        self.notify("status", f"Lost the service device, trying again: {err}", RED)
            self.wake.wait(CHECK_EVERY)
            self.wake.clear()

    def disconnect(self):
        try:
            self.client.logout()
        except ServiceError:
            pass
        self.forget_session()
        self.notify("status", "Not connected")
        self.wake.set()

    def forget_session(self):
        self.client.token = self.settings["token"] = ""
        self.save()

    # Listening
    def bind_hotkey(self):
        if self.hotkey:
            self.hotkey.close()
            self.hotkey = None
        if IS_WINDOWS:
            self.hotkey = Hotkey(self.settings["hotkey"], lambda: self.notify("toggle"))
            if self.hotkey.error:
                self.log(self.hotkey.error, "error")

    def toggle(self):
        if self.stream:
            self.stop()
        else:
            self.start()

    def start(self):
        s = self.settings
        if not sd:
            return self.log(SOUND_ERROR, "error")
        if s["where"] == "server" and not self.client.token:
            return self.log("Connect to the service device first, or choose This computer.", "error")
        if s["where"] == "local" and (missing := LocalEngine.missing()):
            return self.log("To process on this computer, run install-local.bat. Missing: " + ", ".join(missing), "error")
        try:
            index = device_index(s["microphone"], "input")
            rate = int(sd.query_devices(index if index is not None else sd.default.device[0])["default_samplerate"])
            self.level, self.listening_since, self.mic_warned = Level(), time.monotonic(), False
            self.stream = sd.InputStream(device=index, channels=1, samplerate=rate, blocksize=rate // 10,
                                         dtype="float32", callback=self.heard(rate))
            self.stream.start()
        except Exception as err:
            self.stream = None
            return self.log(f"Could not open the microphone: {err}", "error")
        self.pipeline.stopping.clear()
        texts, self.session = queue.Queue(), self.session + 1
        session = self.session  # The last words of an earlier Start may still arrive. They are typed, but stop nothing.
        self.live = self.pipeline.live(lambda text: (texts.put(text), self.notify("text", text)),
                                       lambda text: self.notify("partial", text, session),
                                       lambda error: (texts.put(None), self.notify("ended", error, session)))
        threading.Thread(target=self.work, args=(texts,), daemon=True).start()
        self.start_button.configure(text="Stop listening")
        where = "this computer" if s["where"] == "local" else "the service device"
        self.log(f"Listening. {'Typing' if s['mode'] == 'typing' else 'Speaking'} in English, processed on {where}."
                 + (" Click into the box where the text should go." if s["mode"] == "typing" else ""))

    def heard(self, rate):
        def callback(indata, frames, time_info, status):
            try:
                pcm = to_pcm16(resample(indata[:, 0], rate, RATE))
                self.level.feed(pcm)
                if self.settings["mute_while_speaking"] and self.player.busy.is_set():
                    return  # The app's own voice is not translated again.
                self.live.send(pcm)  # Every block goes on at once. Nothing waits for a pause or for speech.
            except Exception as err:  # An error here would otherwise stop the microphone without a word.
                self.notify("stopped", f"Stopped: the microphone failed: {err}")
                raise sd.CallbackAbort from err
        return callback

    def stop(self, reason=""):
        if not self.stream:
            return
        stream, self.stream = self.stream, None
        stream.stop()
        stream.close()
        self.live.finish()  # The last words are still translated and typed or spoken.
        self.start_button.configure(text="Start listening")
        self.log(reason or "Stopped listening.", "error" if reason else None)

    def work(self, texts):
        """Type or speak final text as it arrives. Text that arrived while the last piece was typed or spoken
        goes out together."""
        while (text := texts.get()) is not None:
            last = False
            while not texts.empty():
                more = texts.get()
                if more is None:
                    last = True
                    break
                text += " " + more
            try:
                self.pipeline.deliver(text)
            except ServiceError as err:
                self.notify("error", str(err))
            except TypingError as err:
                self.notify("error", str(err))
            except Exception as err:
                self.notify("error", f"Failed: {err}")
            if last:
                break

    def ended(self, error, session):
        """A live translation ended: after Stop, or because of an error."""
        if session != self.session:
            return self.log(str(error), "error") if error else None
        self.hearing.configure(text="")
        if not error:
            return
        if isinstance(error, ServiceError) and error.status == 401:
            self.forget_session()
            self.show_status("Not connected: the session ended. Sign in again.", RED)
        if self.stream:
            self.stop(f"Stopped: {error}")
        else:
            self.log(str(error), "error")

    def test_voice(self):
        def run():
            try:
                audio, rate = self.pipeline.speak(TEST_SENTENCE)
                self.player.play(audio, rate, self.settings["output"])
            except Exception as err:
                self.notify("error", f"Voice test failed: {err}")
        if self.settings["where"] == "server" and not self.client.token:
            return self.log("Connect to the service device first, or choose This computer.", "error")
        self.background(run)

    def close(self):
        self.closing.set()
        self.wake.set()
        self.pipeline.stopping.set()  # Typing like a person stops at the next character.
        self.stop()
        if self.hotkey:
            self.hotkey.close()
        self.root.destroy()


def main():
    if sys.stdout is None or sys.stderr is None:  # pythonw.exe has no console. Keep messages and errors in a file.
        APP_DIR.mkdir(parents=True, exist_ok=True)
        sys.stdout = sys.stderr = open(APP_DIR / "app.log", "a", encoding="utf-8", buffering=1)
    if IS_WINDOWS:
        try:  # Sharp text on high-DPI screens.
            import ctypes
            ctypes.windll.shcore.SetProcessDpiAwareness(1)
        except Exception:
            pass
    root = tk.Tk()
    try:
        app = App(root)
    except Exception:
        traceback.print_exc()
        messagebox.showerror("Video Chat Assistant", "The app could not start. Details are in " + str(APP_DIR / "app.log"))
        raise
    root.protocol("WM_DELETE_WINDOW", app.close)
    try:
        root.mainloop()
    except KeyboardInterrupt:
        app.close()


if __name__ == "__main__":
    main()
