"""The Windows app without its window: settings, the service device, local models, live translation and typing pace.

Nothing here needs Windows, so it is tested on any system.
"""
import hashlib
import io
import json
import os
import platform
import queue
import random
import re
import secrets
import sys
import threading
import time
import urllib.error
import urllib.request
import wave
from pathlib import Path

import numpy as np

RATE = 16000  # Microphone audio is sent as 16 kHz 16-bit mono PCM.
BLOCK = RATE // 10
# Beside the .exe when built with PyInstaller, so the console's config.json (the service address) is found there;
# beside this file when run from source.
HERE = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent
APP_DIR = Path(os.getenv("VCA_HOME") or Path(os.getenv("APPDATA") or Path.home() / ".config") / "VideoChatAssistant")
SILENT_LEVEL = 0.0001  # Below this the microphone sends silence: blocked by Windows, muted, or the wrong device.
LIVE_TRIM = 10  # Seconds. Live translation lets go of the audio of finished sentences once it holds this much.
LIVE_LIMIT = 20  # Seconds. At this much audio every word heard is made final, which keeps inside Whisper's 30 s window.
LIVE_HELD = 30  # Seconds. The most audio held while translating on this computer falls behind.
# What Whisper writes by itself for silence and room noise. Live translation drops these as whole sentences.
HALLUCINATIONS = {"you", "thankyouforwatching", "thanksforwatching", "pleasesubscribe", "thankyouforwatchingseeyounexttime",
                  "subtitlesbytheamaraorgcommunity"}

# Spoken languages. The text and the voice are English: Whisper translates into English only.
LANGUAGES = [
    ("ja", "Japanese"), ("auto", "Detect automatically (slower)"), ("en", "English"), ("zh", "Chinese"),
    ("ko", "Korean"), ("es", "Spanish"), ("fr", "French"), ("de", "German"), ("pt", "Portuguese"),
    ("it", "Italian"), ("ru", "Russian"), ("vi", "Vietnamese"), ("th", "Thai"), ("id", "Indonesian"),
    ("hi", "Hindi"), ("ar", "Arabic"), ("tr", "Turkish"), ("nl", "Dutch"), ("pl", "Polish"),
    ("uk", "Ukrainian"), ("tl", "Tagalog"),
]
VOICES = {
    "af_heart": "Heart · US female", "af_bella": "Bella · US female", "af_nicole": "Nicole · US female",
    "af_sarah": "Sarah · US female", "af_sky": "Sky · US female", "am_michael": "Michael · US male",
    "am_adam": "Adam · US male", "am_eric": "Eric · US male", "am_liam": "Liam · US male",
    "am_onyx": "Onyx · US male", "bf_emma": "Emma · UK female", "bf_isabella": "Isabella · UK female",
    "bf_alice": "Alice · UK female", "bm_george": "George · UK male", "bm_lewis": "Lewis · UK male",
    "bm_daniel": "Daniel · UK male",
}
# Whisper models that translate. Large V3 is the most accurate and the slowest.
LOCAL_MODELS = [("large-v3", "Whisper Large V3 · 3.1 GB"), ("medium", "Whisper Medium · 1.5 GB"),
                ("small", "Whisper Small · 0.5 GB")]
KOKORO_URL = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"
KOKORO_FILES = {
    "kokoro-v1.0.onnx": "7d5df8ecf7d4b1878015a32686053fd0eebe2bc377234608764cc0ef3636a6c5",
    "voices-v1.0.bin": "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d",
}
DEFAULTS = {
    "server": "", "username": "", "token": "",
    "mode": "typing",          # typing: type the English text. speech: speak it with an English voice.
    "language": "ja",          # Spoken language, or "auto".
    "where": "server",         # server: the service device translates and speaks. local: this computer does.
    "cps": 12,                 # Typing speed in keys per second, 0 to 30, as the service device sets it. 0: all at once.
    "voice": "af_heart", "speed": 1.0,
    "microphone": "", "output": "",  # Device names. Empty uses the system default.
    "mute_while_speaking": True,     # Ignore the microphone while the voice plays, so it is not translated again.
    "local_model": "large-v3", "hotkey": "ctrl+alt+space",
}


def load_settings(path=None):
    path = Path(path or APP_DIR / "settings.json")
    settings = dict(DEFAULTS)
    try:
        saved = json.loads(path.read_text("utf-8"))
        settings.update({k: v for k, v in saved.items() if k in DEFAULTS and type(v) is type(DEFAULTS[k])
                         or (k == "speed" and type(v) in (int, float))})
    except (OSError, ValueError, AttributeError):
        pass
    if not settings["server"]:  # The console's download names the service device it came from.
        try:
            settings["server"] = json.loads((HERE / "config.json").read_text("utf-8")).get("serverUrl", "")
        except (OSError, ValueError, AttributeError):
            pass
    return settings


def save_settings(settings, path=None):
    """Save settings. The password is never saved, only the session token that signing in returns."""
    path = Path(path or APP_DIR / "settings.json")
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps({k: settings[k] for k in DEFAULTS}, indent=1), "utf-8")
    os.replace(temporary, path)


def wav_bytes(audio, rate):
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes((np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes())
    return out.getvalue()


def read_wav(data):
    """Float samples and rate of a 16-bit WAV, mixed down to mono."""
    with wave.open(io.BytesIO(data)) as w:
        if w.getsampwidth() != 2:
            raise ValueError("Expected 16-bit audio")
        audio = np.frombuffer(w.readframes(w.getnframes()), "<i2").astype(np.float32) / 32768
        return audio.reshape(-1, w.getnchannels()).mean(axis=1), w.getframerate()


def resample(audio, source, target):
    if source == target or not len(audio):
        return audio.astype(np.float32)
    n = int(round(len(audio) * target / source))
    return np.interp(np.arange(n) * (source / target), np.arange(len(audio)), audio).astype(np.float32)


def to_pcm16(audio):
    return (np.clip(audio, -1, 1) * 32767).astype("<i2")


def clean_text(text):
    """One line of text. A newline would press Enter, which sends many chat boxes."""
    return " ".join(text.split())


class ServiceError(Exception):
    def __init__(self, message, status=0):
        super().__init__(message)
        self.status = status


def device_id(path=None):
    """This computer's device ID for signing in, made once and kept in device.json next to the settings (never in the
    download, so unzipping an update keeps it). The service lets a known device straight in and asks the
    administrator about a new one. Nothing about the computer is in it."""
    path = Path(path or APP_DIR / "device.json")
    try:
        value = json.loads(path.read_text("utf-8")).get("device", "")
        if re.fullmatch(r"[A-Za-z0-9_-]{16,128}", value or ""):
            return value
    except (OSError, ValueError, AttributeError):
        pass
    value = secrets.token_urlsafe(16)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"device": value}), "utf-8")
    return value


class ServiceClient:
    """The service device's API, with only the standard library."""
    def __init__(self, url, token=""):
        self.url, self.token = self.normalize(url), token

    @staticmethod
    def normalize(url):
        url = url.strip().rstrip("/")
        if url and "://" not in url:
            url = "http://" + url
        return url

    def request(self, method, path, data=None, content_type="application/json", timeout=120):
        if not self.url:
            raise ServiceError("Enter the service device URL")
        if isinstance(data, dict):
            data = json.dumps(data).encode()
        headers = {"User-Agent": "VideoChatAssistant-Windows/" + platform.release()}
        if data is not None:
            headers["Content-Type"] = content_type
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        request = urllib.request.Request(self.url + path, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.read(), response.headers.get("Content-Type", "")
        except urllib.error.HTTPError as err:
            try:
                message = json.loads(err.read()).get("error") or err.reason
            except (ValueError, AttributeError):
                message = str(err.reason)
            raise ServiceError(message, err.code) from None
        except (urllib.error.URLError, OSError) as err:
            reason = getattr(err, "reason", err)
            raise ServiceError(f"Cannot reach the service device: {reason}") from None

    def json(self, method, path, data=None, timeout=30):
        body, _ = self.request(method, path, data, timeout=timeout)
        return json.loads(body)

    def login(self, username, password, waiting=None, every=2.0):
        """Sign in from this computer. A computer the account has not used before waits for the administrator here:
        waiting(message) is told, and the service device is asked again every `every` seconds."""
        result = self.json("POST", "/api/login", {"username": username, "password": password, "client": "desktop",
                                                  "device": device_id()})
        ticket = result.get("ticket")  # Only the first answer has it.
        while result.get("waiting"):
            if waiting:
                waiting(result.get("message") or "Waiting for the administrator to allow this sign-in…")
            time.sleep(every)
            result = self.json("POST", "/api/login/wait", {"ticket": ticket})
        self.token = result["token"]
        return result["user"]

    def logout(self):
        try:
            self.json("POST", "/api/logout", {})
        finally:
            self.token = ""

    def me(self):
        return self.json("GET", "/api/me")

    def options(self):
        """The service device's models and typing settings for this app."""
        return self.json("GET", "/api/voice")

    def speak(self, text, voice, speed):
        body, _ = self.request("POST", "/api/voice/speak", {"text": text, "voice": voice, "speed": speed})
        return read_wav(body)


def fetch_kokoro(directory, progress=print):
    """Download the Kokoro files that are missing, and check each against its pinned checksum."""
    directory.mkdir(parents=True, exist_ok=True)
    for name, expected in KOKORO_FILES.items():
        target = directory / name
        if target.is_file():
            continue
        progress(f"Downloading {name} for the voice…")
        part, sha = target.with_suffix(target.suffix + ".part"), hashlib.sha256()
        with urllib.request.urlopen(KOKORO_URL + name, timeout=60) as response, open(part, "wb") as out:
            while chunk := response.read(1 << 20):
                sha.update(chunk)
                out.write(chunk)
        if sha.hexdigest() != expected:
            part.unlink()
            raise ValueError(f"{name} does not match its checksum. Try again.")
        os.replace(part, target)


class LocalEngine:
    """Translation and voice on this computer: faster-whisper and Kokoro 82M through kokoro-onnx."""
    def __init__(self, directory=None, progress=print):
        self.directory = Path(directory or APP_DIR / "models")
        self.progress = progress
        self.whisper = self.whisper_name = self.kokoro = None
        self.lock = threading.Lock()

    @staticmethod
    def missing():
        """Names of the packages that install-local.bat adds, if they are not installed."""
        found = []
        for module, package in (("faster_whisper", "faster-whisper"), ("kokoro_onnx", "kokoro-onnx")):
            try:
                __import__(module)
            except ImportError:
                found.append(package)
        return found

    def load(self, model):
        with self.lock:
            if self.whisper_name != model:
                from faster_whisper import WhisperModel
                self.progress(f"Loading {model} on this computer. The first time downloads it…")
                self.whisper = WhisperModel(model, device="cpu", compute_type="int8",
                                            cpu_threads=max(1, (os.cpu_count() or 2) // 2),
                                            download_root=str(self.directory / "whisper"))
                self.whisper_name = model
                self.progress(f"{model} is ready.")

    def segments(self, audio, language, model):
        """English segments of float audio as [(end, [(start, end, word)])], for LiveText. No voice detection, and
        one greedy decode per pass."""
        self.load(model)
        with self.lock:
            segments, _ = self.whisper.transcribe(audio, language=None if language == "auto" else language,
                                                  task="translate", beam_size=1, vad_filter=False,
                                                  condition_on_previous_text=False, word_timestamps=True, no_speech_threshold=None,
                                                  temperature=0.0)
            return [(s.end, [(w.start, w.end, w.word) for w in s.words or ()]) for s in segments]

    def speak(self, text, voice, speed):
        with self.lock:
            if self.kokoro is None:
                fetch_kokoro(self.directory / "kokoro", self.progress)
                from kokoro_onnx import Kokoro
                self.kokoro = Kokoro(str(self.directory / "kokoro" / "kokoro-v1.0.onnx"),
                                     str(self.directory / "kokoro" / "voices-v1.0.bin"))
            audio, rate = self.kokoro.create(text, voice=voice, speed=speed, lang="en-gb" if voice[0] == "b" else "en-us")
            return np.asarray(audio, dtype=np.float32), rate


class Level:
    """How loud the microphone is, for the meter and to notice a microphone that sends only silence.
    It decides nothing: every sound is sent for translation."""
    def __init__(self):
        self.level = self.peak = 0.0

    def feed(self, pcm):
        if len(pcm):
            self.level = float(np.std(np.asarray(pcm, np.float32) / 32768))  # Without the DC offset some microphones add.
            self.peak = max(self.peak, self.level)


def microphone_problem(level, seconds):
    """A message once the microphone has sent only silence for 3 seconds, or None."""
    if seconds >= 3 and level.peak < SILENT_LEVEL:
        return ("The microphone sends only silence. In Windows Settings > Privacy & security > Microphone, "
                "turn on microphone access and \"Let desktop apps access your microphone\". Check the "
                "Microphone chosen here, and that it is not muted.")
    return None


def plain(text):
    """Text to compare by: lower case letters and digits only."""
    return re.sub(r"[\W_]", "", text.lower())


def whole(words):
    """Join the pieces of a word that Whisper times separately, such as " I" and "'m"."""
    joined = []
    for start, end, word in words:
        if joined and not word.startswith(" "):
            joined[-1] = (joined[-1][0], end, joined[-1][2] + word)
        else:
            joined.append((start, end, word))
    return joined


class LiveText:
    """Translate audio into English text while it is still arriving, without waiting for a pause.

    Each pass translates all the audio held. A word is final once two passes in a row agree on it, so it appears
    about one pass after it is spoken. Words that may still change come back separately, for display only.
    A copy of the service device's class of the same name (server/speech.py), for translating on this computer.
    """
    def __init__(self, transcribe, trim=LIVE_TRIM, limit=LIVE_LIMIT):
        self.transcribe = transcribe  # float audio -> [(end, [(start, end, word)])], in seconds of that audio
        self.trim, self.limit = trim, limit
        self.lock = threading.Lock()  # Audio is added while a pass runs on another thread.
        self.audio, self.offset = np.empty(0, np.float32), 0.0  # Audio held, and where it starts in the stream.
        self.final, self.end = [], 0.0  # Final words, and where the last one ends.
        self.tentative = []  # Words of the last pass after the final ones.

    @property
    def seconds(self):
        return len(self.audio) / RATE

    def add(self, pcm):
        with self.lock:
            self.audio = np.concatenate([self.audio, np.asarray(pcm, np.int16).astype(np.float32) / 32768])

    def step(self, last=False):
        """Translate the audio held. Returns (text that just became final, text that may still change).
        last makes every word final: the stream ended."""
        with self.lock:
            audio, offset = self.audio, self.offset
        if not len(audio):
            words = []
        else:
            # No prompt of the text before: on quiet audio Whisper repeats a prompt instead of translating.
            segments = [(offset + end, [(offset + a, offset + b, w) for a, b, w in whole(words)])
                        for end, words in self.transcribe(audio)]
            segments = [s for s in segments if plain("".join(w for *_, w in s[1])) not in HALLUCINATIONS]
            words = [w for _, ws in segments for w in ws if w[0] > self.end - 0.1]
            # A word already final can come back at the start, its time a little early.
            tail = [plain(w) for *_, w in self.final[-5:]]
            for n in range(min(len(tail), len(words)), 0, -1):
                if tail[-n:] == [plain(w) for *_, w in words[:n]]:
                    words = words[n:]
                    break
        agreed, full = [], len(audio) / RATE >= self.limit  # The audio of this pass, though more may have arrived.
        if last or full:
            agreed, words = words, []
        else:
            while words and self.tentative and plain(words[0][2]) == plain(self.tentative[0][2]):
                agreed.append(words.pop(0))
                self.tentative.pop(0)
        self.tentative = words
        if agreed:
            self.final += agreed
            self.end = agreed[-1][1]
        if len(audio) and (last or full):
            self.cut(offset + len(audio) / RATE)
        elif len(audio) / RATE >= self.trim:
            done = [end for end, ws in segments if ws and ws[-1][1] <= self.end]
            if done:
                self.cut(done[-1])  # Let go of whole sentences that are final.
        text = "".join(re.sub(r"(\.\.\.|…)$", "", w) for *_, w in agreed).strip()
        return text, "".join(w for *_, w in self.tentative).strip()

    def cut(self, at):
        with self.lock:
            drop = min(len(self.audio), max(0, int(round((at - self.offset) * RATE))))
            self.audio, self.offset = self.audio[drop:], self.offset + drop / RATE
        self.end = max(self.end, self.offset)
        self.tentative = [w for w in self.tentative if w[0] >= self.offset]
        del self.final[:-5]  # Only the last words are needed, to recognize them when they come back.

class Live:
    """A live translation: the microphone goes in as it records, final English text comes out as it is ready.

    on_text(text) gets each piece of final text, on_partial(text) the words that may still change, and
    on_end(error) is called once, with "" when everything said was translated.
    """
    def __init__(self, on_text, on_partial, on_end):
        self.on_text, self.on_partial, self.on_end = on_text, on_partial, on_end
        self.ended = threading.Event()

    def end(self, error=""):
        if not self.ended.is_set():
            self.ended.set()
            self.on_end(error)


class ServiceLive(Live):
    """Stream the microphone to the service device over a WebSocket, and receive its text as it is translated."""
    def __init__(self, client, language, on_text, on_partial, on_end):
        super().__init__(on_text, on_partial, on_end)
        self.client, self.language = client, language
        self.outbox = queue.Queue()
        self.ws = None
        threading.Thread(target=self.run, daemon=True).start()

    def url(self):
        return re.sub(r"^http", "ws", self.client.url) + "/ws/voice?language=" + self.language

    def send(self, pcm):
        """Called from the microphone. Only queues the audio: sending happens on this stream's own thread."""
        self.outbox.put(np.asarray(pcm, "<i2").tobytes())

    def finish(self):
        """Stop sending. The text of what was already sent still comes."""
        self.outbox.put(None)

    def run(self):
        try:
            from websockets.sync.client import connect
            from websockets.exceptions import InvalidStatus
        except ImportError:
            return self.end("Live translation needs the websockets package. Run install.bat again.")
        try:
            connection = connect(self.url(), additional_headers={"Authorization": "Bearer " + self.client.token},
                                 user_agent_header="VideoChatAssistant-Windows/1", open_timeout=15, max_size=2 ** 20)
        except InvalidStatus as err:
            status = err.response.status_code
            if status == 404:
                return self.end(ServiceError("The service device does not translate live yet. Update it and restart "
                                             "its service.", 404))
            return self.end(ServiceError("Sign in again." if status == 401 else f"The service device refused: {status}",
                                         status))
        except Exception as err:
            return self.end(ServiceError(f"Cannot reach the service device: {err}"))
        with connection as self.ws:
            receiver = threading.Thread(target=self.receive, daemon=True)
            receiver.start()
            try:
                while (data := self.outbox.get()) is not None:
                    self.ws.send(data)
                self.ws.send(json.dumps({"type": "stop"}))
            except Exception:
                pass  # The receiver reports the closed connection.
            receiver.join()

    def receive(self):
        error = ""
        try:
            for message in self.ws:
                event = json.loads(message) if isinstance(message, str) else {}
                kind = event.get("type")
                if kind == "text":
                    self.on_text(clean_text(event["text"]))
                elif kind == "partial":
                    self.on_partial(clean_text(event["text"]))
                elif kind == "error":
                    error = ServiceError(event["error"], 409)
                    break
                elif kind == "done":
                    break
            else:
                error = ServiceError("The service device closed the connection.")
        except Exception as err:
            error = ServiceError(f"Lost the service device: {err}")
        finally:
            self.outbox.put(None)  # Let the sender finish, which closes the connection.
            self.end(error)


class LocalLive(Live):
    """Live translation on this computer, on its own thread."""
    def __init__(self, engine, language, model, on_text, on_partial, on_end):
        super().__init__(on_text, on_partial, on_end)
        self.live = LiveText(lambda audio: engine.segments(audio, language, model))
        self.heard, self.stopping = threading.Event(), threading.Event()
        threading.Thread(target=self.run, daemon=True).start()

    def send(self, pcm):
        if self.live.seconds < LIVE_HELD:  # More arrives only if translating falls this far behind.
            self.live.add(pcm)
        self.heard.set()

    def finish(self):
        self.stopping.set()
        self.heard.set()

    def run(self):
        try:
            while True:  # One pass at a time, each over all the audio that has arrived.
                self.heard.wait()
                self.heard.clear()
                last = self.stopping.is_set()
                text, partial = self.live.step(last)
                if text:
                    self.on_text(clean_text(text))
                self.on_partial(clean_text(partial))
                if last:
                    return self.end()
        except Exception as err:
            self.end(f"Translation failed on this computer: {err}")


def typing_label(settings):
    cps = settings["cps"]
    return f"Like a person typing, at {cps} keys per second" if cps else "All at once"


def typing_delays(text, cps, rng=random):
    """(character, seconds to wait before it) for typing like a person at about cps keys per second."""
    base = 1 / max(1, cps)
    previous = ""
    for char in text:
        delay = base * rng.uniform(0.5, 1.5)
        if previous in ".!?":
            delay += base * 4
        elif previous in ",;:":
            delay += base * 2
        elif previous == " " and rng.random() < 0.08:
            delay += base * 3  # Now and then, a moment to think of the next word.
        yield char, delay
        previous = char


class Pipeline:
    """Type or speak the English text as it comes. Runs on its own thread."""
    def __init__(self, settings, client, local, typer, player, notify):
        self.settings, self.client, self.local = settings, client, local
        self.typer, self.player, self.notify = typer, player, notify
        self.stopping = threading.Event()

    def live(self, on_text, on_partial, on_end):
        """Start translating the microphone. Send it audio with send(pcm), and end it with finish()."""
        s = self.settings
        if s["where"] == "local":
            return LocalLive(self.local, s["language"], s["local_model"], on_text, on_partial, on_end)
        return ServiceLive(self.client(), s["language"], on_text, on_partial, on_end)

    def speak(self, text):
        s = self.settings
        if s["where"] == "local":
            return self.local.speak(text, s["voice"], float(s["speed"]))
        return self.client().speak(text, s["voice"], float(s["speed"]))

    def deliver(self, text):
        """Type or speak final text. Typing it ends with a space, so the next piece follows as its own word."""
        if self.settings["mode"] == "typing":
            self.typer.type_text(text + " ", self.settings["cps"], self.stopping.is_set)
        else:
            audio, rate = self.speak(text)
            self.player.play(audio, rate, self.settings["output"])


if __name__ == "__main__":
    sys.exit("Start the app with start.bat, or: python vca_windows.py")
