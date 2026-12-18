"""Questions & answers for Windows, without its window: what the browser extension does, for meeting apps on the
desktop. It signs in to the service device, follows the account's questions and answers as they happen, sends the
call audio that the computer's speakers play to the service device while support runs, and keeps the conversation.

The service device is used as it is, exactly as the extension uses it:
    POST /api/login (client "desktop")   the session token, after the administrator allows a new computer if asked
    GET  /ws/events                      every question, answer and setting as it happens
    GET  /ws/audio                       Start support: {"type": "confirm"} first, then 16 kHz mono 16-bit audio
    POST /api/ask, /api/generate, /api/insert, PUT /api/mode, /api/sentences, DELETE /api/cases/{id}

Nothing here needs Windows or a display, so it is tested on any system. vca_qa.py is the window.
"""
import json
import os
import queue
import re
import threading
import time
from pathlib import Path

from voice_core import APP_DIR, HERE, ServiceClient, ServiceError

RATE, BLOCK = 16000, 1600  # The call goes to the service device as 100 ms blocks of 16 kHz mono 16-bit PCM.
BACKLOG = 300  # Blocks (30 s). Past this the oldest audio waiting to be sent is let go, as the extension does.
RECONNECT = 1.5  # Seconds before the event stream connects again after it was lost.
MAX_SENTENCES = 30  # The most sentences an answer can have. The service device checks the same.
MODES = {"current": "Current method · short pause", "paragraph": "Sentence / paragraph · longer pause",
         "manual": "Manual · Generate Answer button"}
SETTINGS_FILE = "qa_settings.json"  # Its own file: the translator's settings.json keeps only its own keys.
DEFAULTS = {
    "server": "", "username": "", "token": "",   # The password is never saved, only the session it starts.
    "opacity": 0.9,            # The Questions & answers window: 1 is solid, 0.2 the most transparent.
    "theme": "dark", "text_size": 15, "spacing": 12, "topmost": True, "hide_conversation": False,
    "auto_fit": True,          # The question and its answer share the room on their own (Conversation.view).
    "question_size": 40,       # Without auto_fit, or once the line is dragged: the question's share, in %.
    "speaker": "",             # The speakers whose sound is the call. Empty: the default speakers.
    "typing_hotkey": "ctrl+f8", "generate_hotkey": "ctrl+f9",
    "geometry": "",
}
SPACING = (0, 40)  # Spacing between the question, its answer and the conversation's entries, in pixels.
QUESTION_SIZE = (10, 90)  # The question's share of the room above and below the line, in %.
MIN_OPACITY = 0.2  # The window never goes fully transparent: it could not be found to make it solid again.


def load_settings(path=None):
    path = Path(path or APP_DIR / SETTINGS_FILE)
    settings = dict(DEFAULTS)
    try:
        saved = json.loads(path.read_text("utf-8"))
        settings.update({k: v for k, v in saved.items() if k in DEFAULTS and (type(v) is type(DEFAULTS[k])
                         or isinstance(DEFAULTS[k], float) and type(v) is int)})
    except (OSError, ValueError, AttributeError):
        pass
    settings["opacity"] = min(1.0, max(MIN_OPACITY, float(settings["opacity"])))
    settings["spacing"] = min(SPACING[1], max(SPACING[0], settings["spacing"]))
    settings["question_size"] = min(QUESTION_SIZE[1], max(QUESTION_SIZE[0], settings["question_size"]))
    if not settings["server"]:  # The console's Windows download names the service device it came from.
        try:
            settings["server"] = json.loads((HERE / "config.json").read_text("utf-8")).get("serverUrl", "")
        except (OSError, ValueError, AttributeError):
            pass
    return settings


def save_settings(settings, path=None):
    path = Path(path or APP_DIR / SETTINGS_FILE)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps({k: settings[k] for k in DEFAULTS}, indent=1), "utf-8")
    os.replace(temporary, path)


# ---- answers: the small Markdown subset the model writes, and fenced code that Insert stores ----
INLINE = re.compile(r"`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*")


def inline_spans(text):
    """[(text, style)] with style None, "code", "strong" or "em". Nothing else is markup."""
    spans, end = [], 0
    for match in INLINE.finditer(text):
        if match.start() > end:
            spans.append((text[end:match.start()], None))
        style = "code" if match.group(1) is not None else "strong" if match.group(2) is not None else "em"
        spans.append((match.group(1) or match.group(2) or match.group(3), style))
        end = match.end()
    if end < len(text):
        spans.append((text[end:], None))
    return spans


def answer_blocks(text):
    """The blocks of an answer, in order, as the extension's panel builds them:
    {"kind": "h", "text"}, {"kind": "p", "lines": [...]}, {"kind": "ul"|"ol", "items": [...], "start": n},
    {"kind": "code", "text", "language"} for a fenced block (one left open runs to the end)."""
    blocks, block, code = [], None, None
    for line in re.split(r"\r?\n", text or ""):
        if re.match(r"^\s*```", line):
            if code is not None:
                code = block = None
                continue
            code = {"kind": "code", "lines": [], "language": line.strip()[3:].strip()}
            blocks.append(code)
            continue
        if code is not None:
            code["lines"].append(line)
            continue
        if not line.strip():
            block = None
            continue
        heading = re.match(r"^#{1,6}\s+(.+)$", line)
        if heading:
            blocks.append({"kind": "h", "text": heading.group(1)})
            block = None
            continue
        marker = re.match(r"^\s*(?:[-*•]|(\d{1,4})[.)])\s+(.+)$", line)
        kind = ("ol" if marker.group(1) else "ul") if marker else "p"
        if not block or block["kind"] != kind:
            block = {"kind": kind, "items": []} if marker else {"kind": "p", "lines": []}
            if kind == "ol":
                block["start"] = int(marker.group(1))
            blocks.append(block)
        if marker:
            block["items"].append(marker.group(2))
        else:
            block["lines"].append(line)
    for b in blocks:
        if b["kind"] == "code":
            b["text"] = "\n".join(b.pop("lines"))
    return blocks


def iso_day(when):
    return time.strftime("%Y-%m-%d", time.localtime(when))


def conversation_text(case_id, when, turns):
    """The conversation as plain text, as the extension's Save as text writes it."""
    lines = [f"Case {case_id if case_id is not None else '—'} — {iso_day(when)}", ""]
    for t in turns:
        answer = (t.get("answer") or "").strip() or (f"(no answer: {t['error']})" if t.get("error") else "(no answer yet)")
        lines += ["Q: " + (t.get("question") or "").strip(), "A: " + answer, ""]
    return "\n".join(lines[:-1]) + "\n"


def conversation_file(case_id, when):
    return f"conversation-{case_id if case_id is not None else 'new'}-{iso_day(when)}.txt"


# ---- the conversation on screen ----
class Conversation:
    """The account's latest case and settings, kept up to date from the service device's events, as the
    extension keeps them. apply() says what changed: "all", "item", "live", "listening", "settings" or None.

    view is what has the room when the question and answer are fitted automatically: "question" while a
    question is said or waits for its answer, "answer" once its answer comes (the question is then one line).
    New words from the other person take the room back once the answer is finished, not while it is written."""
    def __init__(self):
        self.mode, self.sentences, self.effort, self.cps = "current", 3, "low", 12
        self.clear()

    def clear(self):
        self.case_id, self.items, self.draft, self.partial, self.listening = None, [], "", "", False
        self.view = "question"

    def answered(self, it):
        return bool(it and (it["answer"] or it["error"] or it["done"]))

    def new_words(self, before):
        """The other person says something new, not the question already asked."""
        now, latest = self.said, self.items[-1] if self.items else None
        if not now or now == before or (latest and now in latest["question"]):
            return
        if not latest or latest["done"]:
            self.view = "question"

    @property
    def said(self):
        """What the other person is saying that has not become a question yet."""
        return " ".join(t for t in (self.draft, self.partial) if t)

    def item(self, tid):
        return next((it for it in self.items if it["id"] == tid), None)

    def apply(self, ev):
        kind = ev.get("type")
        changed = None
        if ev.get("mode") in MODES and ev["mode"] != self.mode:
            self.mode, changed = ev["mode"], "settings"
        if isinstance(ev.get("sentences"), int) and ev["sentences"] != self.sentences:
            self.sentences, changed = ev["sentences"], "settings"
        if isinstance(ev.get("effort"), str) and ev["effort"] != self.effort:
            self.effort, changed = ev["effort"], "settings"
        if isinstance(ev.get("cps"), (int, float)) and not isinstance(ev.get("cps"), bool):
            self.cps = ev["cps"]
        if kind == "state":
            self.case_id = ev.get("case_id")
            self.items = [{"id": it["id"], "question": it.get("question") or "", "answer": it.get("answer") or "",
                           "done": bool(it.get("done")), "error": it.get("error") or "", "t": it.get("t")}
                          for it in ev.get("items") or []]
            self.draft, self.partial = ev.get("draft") or "", ev.get("partial") or ""
            self.listening = bool(ev.get("listening"))
            latest = self.items[-1] if self.items else None
            self.view = "answer" if self.answered(latest) and not (self.said and latest["done"]) else "question"
            return "all"
        if kind in ("mode", "sentences", "effort", "typing_speed"):
            return changed or "settings"
        if ev.get("case_id") is not None and ev["case_id"] != self.case_id:
            return changed
        if kind == "question":
            self.items.append({"id": ev["id"], "question": ev.get("text") or "", "answer": "", "done": False,
                               "error": "", "t": time.time()})
            if not ev.get("keep_draft"):
                self.draft = self.partial = ""
            self.view = "question"
            return "all"
        if kind in ("partial", "draft"):
            before = self.said
            if kind == "partial":
                self.partial = ev.get("text") or ""
            else:
                self.draft, self.partial = ev.get("text") or "", ""
            self.new_words(before)
            return "live"
        if kind == "recording":
            self.listening = bool(ev.get("listening"))
            return "listening"
        it = self.item(ev.get("id"))
        latest = bool(it) and it is self.items[-1]
        if it and kind == "answer_delta":
            if latest and not it["answer"]:
                self.view = "answer"   # The answer comes: the question gives it the room.
            it["answer"] += ev.get("delta") or ""
            return "item"
        if it and kind in ("answer_done", "answer_error"):
            it["done"], it["error"] = True, ev.get("error") or ""
            if latest:
                self.view = "answer"
            return "item"
        return changed


# ---- the service device ----
def ws_url(client, path):
    return re.sub(r"^http", "ws", client.url) + path


def connect(client, path, open_timeout=15):
    """A WebSocket to the service device, signed in with the session token."""
    from websockets.sync.client import connect as ws_connect
    return ws_connect(ws_url(client, path), additional_headers={"Authorization": "Bearer " + client.token},
                      subprotocols=["vca"], user_agent_header="VideoChatAssistant-Windows/QA",
                      open_timeout=open_timeout, max_size=4 * 2 ** 20)


def refused_status(err):
    """The HTTP status of a refused WebSocket, or 0."""
    response = getattr(err, "response", None)
    return getattr(response, "status_code", 0) or 0


class EventStream:
    """Follow the account's questions and answers. on_event(ev) gets each event, on_status(connected, message)
    each change of the connection, and on_signed_out() once the session is no longer valid. It connects as a
    console does, so the browser extension keeps the website's Typing and Open window for itself."""
    def __init__(self, client, on_event, on_status, on_signed_out):
        self.client, self.on_event, self.on_status, self.on_signed_out = client, on_event, on_status, on_signed_out
        self.stopped = threading.Event()
        self.ws = None
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def stop(self):
        self.stopped.set()
        ws = self.ws
        if ws:
            try:
                ws.close()
            except Exception:
                pass

    def run(self):
        while not self.stopped.is_set():
            try:
                self.ws = connect(self.client, "/ws/events")
            except Exception as err:
                if refused_status(err) == 401:
                    self.on_signed_out()
                    return
                self.on_status(False, f"Cannot reach the service device. Trying again… ({err})")
                self.stopped.wait(RECONNECT * 2)
                continue
            try:
                with self.ws:
                    for message in self.ws:
                        if not isinstance(message, str):
                            continue
                        received = json.loads(message)
                        for ev in received.get("events", []) if received.get("type") == "batch" else [received]:
                            if ev.get("type") == "state":
                                self.on_status(True, "")
                            self.on_event(ev)
            except Exception:
                pass
            self.ws = None
            if self.stopped.is_set():
                return
            # Closed: an ended session (Sign out elsewhere, an expired session) cannot be told from a lost network
            # by the close alone, so ask once.
            try:
                self.client.me()
            except ServiceError as err:
                if err.status == 401:
                    self.on_signed_out()
                    return
            except Exception:
                pass
            self.on_status(False, "Reconnecting to the service device…")
            self.stopped.wait(RECONNECT)


OLD_SIGN_IN = ("The service device asked for a password. Sign out and sign in again once; if it still asks, the "
               "service device needs restarting with the latest version.")


class Support:
    """Start support: the call audio goes to the service device, which turns it into questions and answers.

    No password: the program's session comes from a sign-in with the password, so the service device does not ask
    again (the extension's Start support does). The socket's first message is {"type": "confirm"} alone. Then
    on_waiting(message) while the administrator is asked (the account's Admin approval setting),
    on_ready(case_id) once audio is taken, and on_end(error) once, with "" after Stop support."""
    def __init__(self, client, on_waiting, on_ready, on_end, case_id=None):
        self.client, self.on_waiting, self.on_ready, self.on_end = client, on_waiting, on_ready, on_end
        self.outbox = queue.Queue()
        self.ready = threading.Event()
        self.stopping = threading.Event()
        self.ended = threading.Event()
        self.dropped = 0
        self.ws = None
        path = "/ws/audio" + (f"?case_id={case_id}" if case_id is not None else "")
        threading.Thread(target=self.run, args=(path,), daemon=True).start()

    def send(self, pcm):
        """One block of 16-bit PCM. Only queued: the socket's own thread sends it."""
        if not self.ready.is_set() or self.stopping.is_set():
            return
        if self.outbox.qsize() >= BACKLOG:
            try:
                self.outbox.get_nowait()
                self.dropped += 1
            except queue.Empty:
                pass
        self.outbox.put(bytes(pcm))

    def stop(self):
        """Stop support. The service device hears it at once; the audio already sent is still turned into text."""
        self.stopping.set()
        self.outbox.put(None)
        if not self.ready.is_set():
            ws = self.ws
            if ws:
                try:
                    ws.close()
                except Exception:
                    pass

    def end(self, error=""):
        if not self.ended.is_set():
            self.ended.set()
            self.on_end(error)

    def run(self, path):
        try:
            self.ws = connect(self.client, path)
        except Exception as err:
            status = refused_status(err)
            return self.end("Sign in again." if status == 401 else f"The service device refused: {status}" if status
                            else f"Cannot reach the service device: {err}")
        error = ""
        try:
            with self.ws:
                self.ws.send(json.dumps({"type": "confirm"}))
                while not self.ready.is_set():
                    if self.stopping.is_set():
                        return
                    message = self.ws.recv()
                    result = json.loads(message) if isinstance(message, str) else {}
                    if result.get("error"):
                        error = result["error"]
                        return
                    if result.get("type") == "waiting":
                        self.on_waiting(result.get("message") or "Waiting for the administrator…")
                    elif result.get("type") == "ready":
                        self.ready.set()
                        self.on_ready(result.get("case_id"))
                receiver = threading.Thread(target=self.receive, daemon=True)
                receiver.start()
                while (data := self.outbox.get()) is not None:
                    self.ws.send(data)
                self.ws.send(json.dumps({"type": "stop"}))
                # Send what was said up to Stop, then close: the service device finishes the last sentence itself.
        except Exception as err:
            if self.stopping.is_set() and not error:
                return
            error = self.close_reason(err) or "The connection to the service device was lost. Start support again."
        finally:
            self.ws = None
            self.end("" if self.stopping.is_set() and not error else error or
                     ("" if self.ready.is_set() else "Could not start support"))

    def receive(self):
        """After ready the service device only writes to say why it stopped; the socket closes then."""
        try:
            for message in self.ws:
                result = json.loads(message) if isinstance(message, str) else {}
                if result.get("error"):
                    self.end(result["error"])
                    break
        except Exception as err:
            if not self.stopping.is_set():
                self.end(self.close_reason(err) or "The connection to the service device was lost. Start support again.")
        finally:
            self.outbox.put(None)

    @staticmethod
    def close_reason(err):
        """The reason the service device gave when it closed the socket, such as "Support is already running"."""
        for frame in (getattr(err, "rcvd", None), getattr(err, "sent", None)):
            if frame is not None and getattr(frame, "reason", ""):
                # A session from before the service device knew the Windows program by its sign-in still asks.
                return OLD_SIGN_IN if frame.reason == "Confirm your password to start support" else frame.reason
        return ""


# ---- the call's audio: what the speakers play ----
def to_pcm16(samples):
    import numpy as np
    return (np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes()


def level(pcm):
    """How loud a block is, 0 to 1, for the meter. Only shown: every block is sent, loud or quiet."""
    import numpy as np
    samples = np.frombuffer(pcm, "<i2").astype(np.float32) / 32768
    return float(min(1.0, (np.sqrt(np.mean(samples ** 2)) if len(samples) else 0.0) * 4))


def speaker_names():
    """The speakers this computer has, for "Call audio from"."""
    try:
        soundcard = soundcard_ready()  # Asked on a new thread each time.
        return [s.name for s in soundcard.all_speakers()]
    except Exception:
        return []


def com_ready():
    """Windows audio needs COM on each thread that uses it."""
    if os.name == "nt":
        import ctypes
        ctypes.windll.ole32.CoInitializeEx(None, 0)  # An error for a thread already set up is harmless.


def soundcard_ready():
    """The soundcard module, with COM set up on this thread. The import comes first: soundcard's first import sets up
    COM on the importing thread itself and fails ("Error 0x100000001", S_FALSE) when that thread already has it."""
    import soundcard
    com_ready()
    return soundcard


class SpeakerCapture:
    """Copy what the speakers play (WASAPI loopback) as 100 ms blocks of 16 kHz mono PCM. It changes no audio
    setting and never opens the microphone. Meeting apps play the other person through the speakers, so that is
    the call, as a browser tab's audio is for the extension.

    Windows hands loopback audio over only while something plays. A silent stream plays on the same speakers
    while capturing, so the call keeps its real timing and its pauses reach the service device as they happened."""
    def __init__(self, speaker, on_block, on_error):
        self.speaker, self.on_block, self.on_error = speaker, on_block, on_error
        self.running = threading.Event()
        self.running.set()
        self.threads = [threading.Thread(target=self.record, daemon=True),
                        threading.Thread(target=self.keep_alive, daemon=True)]
        for thread in self.threads:
            thread.start()

    def stop(self):
        self.running.clear()

    def device(self, soundcard):
        speaker = next((s for s in soundcard.all_speakers() if s.name == self.speaker), None) if self.speaker else None
        return speaker or soundcard.default_speaker()

    def loopback(self, soundcard):
        """The loopback of the chosen speakers: a capture device that carries what they play, never a microphone."""
        speaker = self.device(soundcard)
        devices = [d for d in soundcard.all_microphones(include_loopback=True) if getattr(d, "isloopback", False)]
        match = next((d for d in devices if d.name == speaker.name), None) or \
            next((d for d in devices if speaker.name in d.name), None)
        if not match:
            raise RuntimeError(f"Windows offers no loopback for {speaker.name}")
        return match

    def record(self):
        try:
            import warnings
            soundcard = soundcard_ready()
            warnings.filterwarnings("ignore", category=getattr(soundcard, "SoundcardRuntimeWarning", RuntimeWarning))
            loopback = self.loopback(soundcard)
            with loopback.recorder(samplerate=RATE, channels=1, blocksize=BLOCK) as recorder:
                while self.running.is_set():
                    samples = recorder.record(numframes=BLOCK)
                    if self.running.is_set():
                        self.on_block(to_pcm16(samples[:, 0] if samples.ndim > 1 else samples))
        except Exception as err:
            if self.running.is_set():
                self.running.clear()
                self.on_error(f"Cannot capture the speakers' sound: {err}")

    def keep_alive(self):
        try:
            import numpy as np
            soundcard = soundcard_ready()
            quiet = np.zeros((4800, 1), np.float32)  # 100 ms at 48 kHz.
            with self.device(soundcard).player(samplerate=48000, channels=1, blocksize=4800) as player:
                while self.running.is_set():
                    player.play(quiet)
        except Exception:
            pass  # Capture still works while the call plays sound; only its silences arrive late.
