import asyncio
import fnmatch
import hashlib
import io
import os
import re
import threading
import time
import urllib.request
import wave

import av
import numpy as np
from faster_whisper import WhisperModel, available_models
from faster_whisper.utils import _MODELS, download_model
from faster_whisper.tokenizer import _LANGUAGE_CODES
from huggingface_hub import HfApi
from pathlib import Path

SR = 16000
SILENCE_END = float(os.getenv("SILENCE_END", "0.7"))
PARAGRAPH_PAUSE = max(SILENCE_END + 0.5, 1.8)
MAX_UTTER = float(os.getenv("MAX_UTTER", "15"))
PARTIAL_EVERY = float(os.getenv("PARTIAL_EVERY", "1.2"))
JUNK = {"you", "thank you.", "thanks for watching!", "bye.", ".", "uh", "um"}
FILES = ("config.json", "preprocessor_config.json", "model.bin", "tokenizer.json", "vocabulary.*")  # What a model download fetches.
SIZE_RETRY = 600  # Seconds before asking Hugging Face again for download sizes after a failure.
LANGUAGES = set(_LANGUAGE_CODES)  # Spoken languages that Whisper can translate into English.
LIVE_TRIM = 10  # Seconds. Live translation lets go of the audio of finished sentences once it holds this much.
LIVE_LIMIT = 20  # Seconds. At this much audio every word heard is made final, which keeps inside Whisper's 30 s window.
# What Whisper writes by itself for silence and room noise. Live translation drops these as whole sentences.
HALLUCINATIONS = {"you", "thankyouforwatching", "thanksforwatching", "pleasesubscribe", "thankyouforwatchingseeyounexttime",
                  "subtitlesbytheamaraorgcommunity"}

# Kokoro 82M, as ONNX for kokoro-onnx. Pinned files of release model-files-v1.0, checked on download.
KOKORO = "kokoro-82m"
KOKORO_URL = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"
KOKORO_FILES = {
    "kokoro-v1.0.onnx": "7d5df8ecf7d4b1878015a32686053fd0eebe2bc377234608764cc0ef3636a6c5",
    "voices-v1.0.bin": "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d",
}
KOKORO_RATE = 24000
# English voices, since Whisper translates into English. a = American, b = British.
VOICES = {
    "af_heart": "Heart · US female", "af_bella": "Bella · US female", "af_nicole": "Nicole · US female",
    "af_sarah": "Sarah · US female", "af_sky": "Sky · US female", "am_michael": "Michael · US male",
    "am_adam": "Adam · US male", "am_eric": "Eric · US male", "am_liam": "Liam · US male",
    "am_onyx": "Onyx · US male", "bf_emma": "Emma · UK female", "bf_isabella": "Isabella · UK female",
    "bf_alice": "Alice · UK female", "bm_george": "George · UK male", "bm_lewis": "Lewis · UK male",
    "bm_daniel": "Daniel · UK male",
}


def translation_models(names):
    """Whisper models that can translate: multilingual ones. Turbo and Distil-Whisper were not trained to translate."""
    return [n for n in names if not n.endswith(".en") and "turbo" not in n and "distil" not in n]


def model_files(names):
    return [n for n in names if any(fnmatch.fnmatch(n, p) for p in FILES)]


def local_size(name):
    """Bytes on disk of a downloaded model, or None if it is not downloaded or cannot be read.
    An unreadable cache entry, such as files a root-run download left behind, must not hide the list of models."""
    try:
        path = Path(name) if Path(name).is_dir() else Path(download_model(name, local_files_only=True))
        if not (path / "model.bin").is_file():
            return None
        return sum((path / f).stat().st_size for f in model_files(os.listdir(path)))
    except Exception:
        return None


def download_sizes(names):
    """Bytes that each model's download fetches, from Hugging Face. Aliases share a repository."""
    api, by_repo = HfApi(), {}
    for repo in sorted({_MODELS[n] for n in names if n in _MODELS}):
        files = {s.rfilename: s.size or 0 for s in api.model_info(repo, files_metadata=True, timeout=10).siblings}
        by_repo[repo] = sum(files[f] for f in model_files(files))
    return {n: by_repo[_MODELS[n]] for n in names if _MODELS.get(n) in by_repo}


class SpeechModels:
    """Serialize inference and model changes so an in-use model stays valid."""
    def __init__(self, default):
        self.choices = list(dict.fromkeys([*available_models(), default]))
        self.name = ""
        self.model = None
        self.lock = asyncio.Lock()
        self.remote, self.remote_task, self.remote_failed = {}, None, 0.0

    async def sizes(self, wait=6):
        """{name: {"bytes", "downloaded"}}. Downloaded models count their files on disk. The others
        count their download, which Hugging Face reports. That is asked once, waiting up to `wait` seconds."""
        if not self.remote and not self.remote_task and time.time() - self.remote_failed > SIZE_RETRY:
            async def fetch():
                try:
                    self.remote = await asyncio.to_thread(download_sizes, self.choices)
                except Exception:
                    self.remote_failed = time.time()  # Offline, or Hugging Face is unreachable. Sizes of downloaded models still show.
                finally:
                    self.remote_task = None
            self.remote_task = asyncio.create_task(fetch())
        if self.remote_task:
            await asyncio.wait([asyncio.shield(self.remote_task)], timeout=wait)
        local = await asyncio.to_thread(lambda: {n: local_size(n) for n in self.choices})
        return {n: {"bytes": local[n] if local[n] is not None else self.remote.get(n), "downloaded": local[n] is not None}
                for n in self.choices}

    def _load(self, name):
        if name != self.name:
            device = os.getenv("STT_DEVICE", "cpu")
            default_compute = "float16" if device == "cuda" else "int8"
            options = dict(device=device, compute_type=os.getenv("STT_COMPUTE", default_compute),
                           cpu_threads=int(os.getenv("STT_THREADS", "8")))
            path = name
            if not Path(name).is_dir():
                try:
                    cached = Path(download_model(name, local_files_only=True))
                    if all((cached / f).is_file() for f in ("model.bin", "tokenizer.json", "config.json")):
                        path = str(cached)
                except FileNotFoundError:
                    pass
            self.model = WhisperModel(path, **options)
            self.name = name

    async def load(self, name):
        async with self.lock:
            await asyncio.to_thread(self._load, name)

    async def unload(self, name):
        async with self.lock:
            if self.name == name:
                self.model = None
                self.name = ""

    def _transcribe(self, name, audio, language, task):
        self._load(name)
        segs, _ = self.model.transcribe(audio, language=language, task=task,
                                       beam_size=1, vad_filter=True, condition_on_previous_text=False,
                                       without_timestamps=True)
        text = " ".join(s.text.strip() for s in segs).strip()
        # A call's background noise often comes out as "Thank you." When someone translates on purpose, it is meant.
        return "" if task == "transcribe" and text.lower() in JUNK else text

    def segments(self, name, audio, language):
        """English segments of float audio as [(end, [(start, end, word)])]. The caller owns lock. Nothing is
        filtered: no voice detection, so every sound reaches the model. One greedy decode per pass, without
        retrying at higher temperatures, keeps each pass about as long as the last."""
        self._load(name)
        segs, _ = self.model.transcribe(audio, language=language, task="translate", beam_size=1, vad_filter=False,
                                        condition_on_previous_text=False, word_timestamps=True, no_speech_threshold=None,
                                        temperature=0.0)
        return [(s.end, [(w.start, w.end, w.word) for w in s.words or ()]) for s in segs]

    async def live(self, step):
        """Run one pass of a LiveText, whose transcribe calls segments, while no other inference runs."""
        async with self.lock:
            return await asyncio.to_thread(step)

    async def transcribe(self, name, pcm, partial=False, language="", task="transcribe"):
        """language "" uses STT_LANGUAGE, and None detects it. task "translate" writes English."""
        if partial and self.lock.locked():
            return ""
        if language == "":
            language = os.getenv("STT_LANGUAGE", "en") or None
        async with self.lock:
            return await asyncio.to_thread(self._transcribe, name, np.concatenate(pcm).astype(np.float32) / 32768,
                                           language, task)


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
    The Windows app has a copy of this class for translating on the computer itself.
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
        return len(self.audio) / SR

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
        agreed, full = [], len(audio) / SR >= self.limit  # The audio of this pass, though more may have arrived.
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
            self.cut(offset + len(audio) / SR)
        elif len(audio) / SR >= self.trim:
            done = [end for end, ws in segments if ws and ws[-1][1] <= self.end]
            if done:
                self.cut(done[-1])  # Let go of whole sentences that are final.
        text = "".join(re.sub(r"(\.\.\.|…)$", "", w) for *_, w in agreed).strip()
        return text, "".join(w for *_, w in self.tentative).strip()

    def cut(self, at):
        with self.lock:
            drop = min(len(self.audio), max(0, int(round((at - self.offset) * SR))))
            self.audio, self.offset = self.audio[drop:], self.offset + drop / SR
        self.end = max(self.end, self.offset)
        self.tentative = [w for w in self.tentative if w[0] >= self.offset]
        del self.final[:-5]  # Only the last words are needed, to recognize them when they come back.


def kokoro_ready(directory):
    return all((directory / f).is_file() for f in KOKORO_FILES)


def fetch_kokoro(directory):
    """Download the Kokoro files that are missing, and check each against its pinned checksum."""
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    for name, expected in KOKORO_FILES.items():
        target = directory / name
        if target.is_file():
            continue
        part, sha = target.with_suffix(target.suffix + ".part"), hashlib.sha256()
        with urllib.request.urlopen(KOKORO_URL + name, timeout=60) as response, open(part, "wb") as out:
            while chunk := response.read(1 << 20):
                sha.update(chunk)
                out.write(chunk)
        if sha.hexdigest() != expected:
            part.unlink()
            raise ValueError(f"{name} does not match its checksum")
        part.rename(target)


def wav_bytes(audio, rate=KOKORO_RATE):
    """16-bit mono WAV of float samples."""
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes((np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes())
    return out.getvalue()


class Voice:
    """Kokoro 82M, which reads English text aloud. Loaded on first use or from the console."""
    def __init__(self, directory):
        self.directory = Path(directory)
        self.name = ""
        self.model = None
        self.lock = asyncio.Lock()

    @property
    def downloaded(self):
        return kokoro_ready(self.directory)

    def _load(self):
        if self.model is None:
            fetch_kokoro(self.directory)
            from kokoro_onnx import Kokoro  # Imported here: the rest of the server runs without it.
            self.model = Kokoro(str(self.directory / "kokoro-v1.0.onnx"), str(self.directory / "voices-v1.0.bin"))
            self.name = KOKORO

    async def load(self, name=KOKORO):
        async with self.lock:
            await asyncio.to_thread(self._load)

    async def unload(self, name=KOKORO):
        async with self.lock:
            self.model, self.name = None, ""

    def _speak(self, text, voice, speed):
        self._load()
        audio, rate = self.model.create(text, voice=voice, speed=speed, lang="en-gb" if voice[0] == "b" else "en-us")
        return wav_bytes(audio, rate)

    async def speak(self, text, voice, speed=1.0):
        """WAV of the text read by one of VOICES."""
        async with self.lock:
            return await asyncio.to_thread(self._speak, text, voice, speed)


class OpusDecoder:
    """Turn the extension's compressed chunks back into 100 ms blocks of 16 kHz PCM.

    A chunk is a run of Opus packets, each after its length as two big-endian bytes.
    """
    BLOCK = SR // 10 * 2

    def __init__(self):
        self.codec = av.CodecContext.create("opus", "r")
        self.resampler = av.AudioResampler(format="s16", layout="mono", rate=SR)
        self.rest = b""

    def decode(self, data):
        pcm, at = [self.rest], 0
        while at + 2 <= len(data):
            size = int.from_bytes(data[at:at + 2], "big")
            packet, at = data[at + 2:at + 2 + size], at + 2 + size
            if not packet or len(packet) != size:
                break
            try:
                for frame in self.codec.decode(av.Packet(packet)):
                    pcm.extend(out.to_ndarray().tobytes() for out in self.resampler.resample(frame))
            except av.FFmpegError:
                continue  # Skip a damaged packet. The rest of the chunk is still speech.
        joined = b"".join(pcm)
        whole = len(joined) - len(joined) % self.BLOCK
        self.rest = joined[whole:]
        return [joined[i:i + self.BLOCK] for i in range(0, whole, self.BLOCK)]


class Recording:
    def __init__(self, models, name, mode, on_text, on_partial):
        self.models, self.name, self.mode = models, name, mode
        self.on_text, self.on_partial = on_text, on_partial
        self.lock = asyncio.Lock()
        self.noise = 0.004
        self.preroll = []
        self.partial_task = None
        self.reset()

    def reset(self):
        self.chunks = []
        self.samples = 0
        self.silent = self.last_partial = 0.0

    async def partial(self, chunks):
        text = await self.models.transcribe(self.name, chunks, partial=True)
        if text:
            await self.on_partial(text)

    async def flush(self, boundary=True):
        # The caller owns lock. Join any old partial before publishing a final.
        if self.partial_task:
            await self.partial_task
            self.partial_task = None
        chunks, n = self.chunks, self.samples
        self.reset()
        self.preroll.clear()
        text = await self.models.transcribe(self.name, chunks) if n > SR * 0.25 else ""
        await self.on_text(text, boundary)

    async def feed(self, data):
        if not data or len(data) % 2:
            return
        pcm = np.frombuffer(data, dtype="<i2")
        dur = len(pcm) / SR
        rms = float(np.sqrt(np.mean((pcm.astype(np.float32) / 32768) ** 2)))
        async with self.lock:
            loud = rms > max(0.008, self.noise * 3)
            if loud:
                if not self.chunks:
                    self.chunks = self.preroll
                    self.preroll = []
                    self.samples = sum(map(len, self.chunks))
                self.silent = 0
            else:
                self.noise = 0.98 * self.noise + 0.02 * rms
                if not self.chunks:
                    self.preroll.append(pcm)
                    del self.preroll[:-3]
                    return
                self.silent += dur
            self.chunks.append(pcm)
            self.samples += len(pcm)
            elapsed = self.samples / SR
            pause = PARAGRAPH_PAUSE if self.mode == "paragraph" else SILENCE_END
            if self.silent >= pause or elapsed >= MAX_UTTER:
                # Keep a paragraph open across inference-sized chunks. Preserve
                # the silence timer so a pause just after a chunk still commits it.
                carry = self.mode == "paragraph" and self.silent < pause
                silence = self.silent
                await self.flush(boundary=not carry)
                if carry:
                    self.chunks = [np.empty(0, dtype=np.int16)]
                    self.silent = silence
            elif elapsed - self.last_partial >= PARTIAL_EVERY and (not self.partial_task or self.partial_task.done()):
                if self.partial_task:
                    await self.partial_task
                self.last_partial = elapsed
                self.partial_task = asyncio.create_task(self.partial(list(self.chunks)))
