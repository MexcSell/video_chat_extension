"""Run from windows with: python -m unittest test_voice_core. Needs numpy, and websockets for ServiceLive. Not part of
the download."""
import ctypes
import json
import queue
import random
import tempfile
import threading
import unittest
from pathlib import Path

import numpy as np

import voice_core
from voice_core import (RATE, Level, LiveText, LocalLive, Pipeline, ServiceClient, ServiceError, ServiceLive, clean_text,
                        load_settings, microphone_problem, read_wav, resample, save_settings, typing_delays, typing_label,
                        wav_bytes)
from win_input import INPUT, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, key_events, utf16_units


def tone(seconds, level=0.2):
    t = np.arange(int(seconds * RATE)) / RATE
    return (np.sin(2 * np.pi * 220 * t) * level * 32767).astype(np.int16)


def quiet(seconds):
    return (np.random.default_rng(1).normal(0, 0.001, int(seconds * RATE)) * 32767).astype(np.int16)


class Win32Layout(unittest.TestCase):
    def test_input_matches_windows(self):
        # SendInput rejects a wrong cbSize. Windows' INPUT is 40 bytes on 64-bit and 28 on 32-bit.
        self.assertEqual(ctypes.sizeof(INPUT), 40 if ctypes.sizeof(ctypes.c_void_p) == 8 else 28)

    def test_unicode_and_surrogate_pairs(self):
        self.assertEqual(utf16_units("aé😀"), [0x61, 0xE9, 0xD83D, 0xDE00])
        events = key_events("a😀")
        self.assertEqual([e.union.ki.wScan for e in events], [0x61, 0x61, 0xD83D, 0xD83D, 0xDE00, 0xDE00])
        self.assertEqual([e.union.ki.dwFlags for e in events][:2], [KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP])
        self.assertTrue(all(e.type == 1 and e.union.ki.wVk == 0 for e in events))


class Typing(unittest.TestCase):
    def test_pace_matches_keys_per_second(self):
        text = "Hello there how are you doing today my friend " * 20
        total = sum(d for _, d in typing_delays(text, 12, random.Random(4)))
        expected = len(text) / 12  # 12 keys a second.
        self.assertGreater(total, expected * 0.95)
        self.assertLess(total, expected * 1.4)  # Pauses to think add a little.
        fast = sum(d for _, d in typing_delays(text, 24, random.Random(4)))
        self.assertAlmostEqual(fast, total / 2, delta=total * 0.01)

    def test_pause_after_sentence(self):
        delays = list(typing_delays("Hi. Yo", 5, random.Random(0)))
        self.assertEqual("".join(c for c, _ in delays), "Hi. Yo")
        self.assertGreater(delays[3][1], 4 / 5)  # The space after the full stop waits longer.

    def test_text_is_one_line(self):
        self.assertEqual(clean_text(" Hello\nworld \r\n again\t"), "Hello world again")
        self.assertEqual(clean_text("Thank you."), "Thank you.")  # ありがとうございます is a whole sentence.


SPOKEN = [(0.0, 0.4, " Hello"), (0.5, 0.9, " there."), (1.0, 1.3, " How"), (1.3, 1.6, " are"), (1.6, 2.0, " you?")]


class FakeEngine:
    """Whisper on this computer: the words of SPOKEN heard by the end of the audio."""
    def __init__(self):
        self.calls = []

    def segments(self, audio, language, model):
        self.calls.append((len(audio), language, model))
        return [(2.0, [w for w in SPOKEN if w[1] <= len(audio) / RATE])]


def collect():
    """Callbacks for a Live, and what they received."""
    got = {"text": [], "partial": [], "end": queue.Queue()}
    return got, (got["text"].append, got["partial"].append, got["end"].put)


class Live(unittest.TestCase):
    def test_level_decides_nothing(self):
        level = Level()
        level.feed(np.zeros(3 * RATE, np.int16))  # What Windows sends when desktop apps may not use the microphone.
        self.assertIsNone(microphone_problem(level, 2))
        self.assertIn("only silence", microphone_problem(level, 3))
        level.feed(quiet(0.1) + 300)  # Faint, with a DC offset.
        self.assertAlmostEqual(level.level, 0.001, delta=0.0003)
        self.assertIsNone(microphone_problem(level, 20))

    def test_text_is_final_without_a_pause(self):
        engine = FakeEngine()
        live = LiveText(lambda audio: engine.segments(audio, "ja", "small"))
        live.add(quiet(1))  # No silence and no speech detection: the time heard is all that counts.
        self.assertEqual(live.step(), ("", "Hello there."))
        live.add(quiet(0.6))
        self.assertEqual(live.step(), ("Hello there.", "How are"))
        live.add(quiet(0.6))
        self.assertEqual(live.step(), ("How are", "you?"))
        self.assertEqual(live.step(last=True), ("you?", ""))

    def test_hallucinations_of_silence_are_dropped(self):
        live = LiveText(lambda audio: [(2.0, [(0.0, 1.0, " Thank"), (1.0, 1.5, " you"), (1.5, 2.0, " for watching!")])])
        live.add(np.zeros(2 * RATE, np.int16))
        self.assertEqual(live.step(), ("", ""))
        self.assertEqual(live.step(last=True), ("", ""))

    def test_local_live(self):
        engine, (got, callbacks) = FakeEngine(), collect()
        live = LocalLive(engine, "ja", "small", *callbacks)
        for _ in range(20):
            live.send(quiet(0.1))
        live.finish()
        self.assertEqual(got["end"].get(timeout=5), "")
        self.assertEqual(" ".join(got["text"]), "Hello there. How are you?")
        self.assertEqual({c[1:] for c in engine.calls}, {("ja", "small")})

    def test_service_live(self):
        try:
            from websockets.sync.server import serve
        except ImportError:
            self.skipTest("websockets is not installed")
        received = []

        def handler(ws):
            received.append(ws.request.headers.get("Authorization"))
            ws.send(json.dumps({"type": "ready", "model": "small"}))
            for message in ws:
                if isinstance(message, bytes):
                    received.append(len(message))
                    ws.send(json.dumps({"type": "partial", "text": "Hello"}))
                elif json.loads(message)["type"] == "stop":
                    ws.send(json.dumps({"type": "text", "text": "Hello\nthere."}))
                    ws.send(json.dumps({"type": "done"}))
                    return

        with serve(handler, "127.0.0.1", 0) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            client = ServiceClient("127.0.0.1:%d" % server.socket.getsockname()[1], "secret")
            got, callbacks = collect()
            live = ServiceLive(client, "ja", *callbacks)
            self.assertTrue(live.url().startswith("ws://127.0.0.1:"))
            self.assertTrue(live.url().endswith("/ws/voice?language=ja"))
            for _ in range(3):
                live.send(quiet(0.1))
            live.finish()
            self.assertEqual(got["end"].get(timeout=5), "")
            server.shutdown()
        self.assertEqual(received, ["Bearer secret", 3200, 3200, 3200])
        self.assertEqual(got["text"], ["Hello there."])
        self.assertIn("Hello", got["partial"])

    def test_sign_in_waits_for_the_administrator(self):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        asked = []

        class Service(BaseHTTPRequestHandler):
            def do_POST(self):
                data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                asked.append((self.path, data.get("ticket") or data.get("client")))
                allowed = len(asked) >= 3
                status, reply = (200, {"token": "t0k", "user": {"username": "lee"}}) if allowed else \
                    (202, dict({"waiting": True, "message": "Waiting for the administrator to allow this sign-in…"},
                               **({"ticket": "abc"} if self.path == "/api/login" else {})))
                body = json.dumps(reply).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Service)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            told = []
            client = ServiceClient("127.0.0.1:%d" % server.server_address[1])
            user = client.login("lee", "pw", waiting=told.append, every=0.01)
        finally:
            server.shutdown()
        self.assertEqual((user["username"], client.token), ("lee", "t0k"))
        self.assertEqual(asked, [("/api/login", "desktop"), ("/api/login/wait", "abc"), ("/api/login/wait", "abc")])
        self.assertEqual(told, ["Waiting for the administrator to allow this sign-in…"] * 2)

    def test_device_id_is_made_once_and_kept(self):
        with tempfile.TemporaryDirectory() as one, tempfile.TemporaryDirectory() as two:
            first = voice_core.device_id(Path(one) / "device.json")
            self.assertRegex(first, r"^[A-Za-z0-9_-]{16,128}$")
            self.assertEqual(voice_core.device_id(Path(one) / "device.json"), first)   # Kept across starts.
            self.assertNotEqual(voice_core.device_id(Path(two) / "device.json"), first)
            (Path(one) / "device.json").write_text("not json")                       # A broken file is replaced.
            self.assertRegex(voice_core.device_id(Path(one) / "device.json"), r"^[A-Za-z0-9_-]{16,128}$")

    def test_sign_in_sends_this_computers_device_and_shows_the_servers_reason(self):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        from unittest.mock import patch
        seen = []

        class Service(BaseHTTPRequestHandler):
            def do_POST(self):
                data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                seen.append((data.get("device"), self.headers["User-Agent"]))
                status, reply = (400, {"error": "This app is out of date — download it again."}) if not data.get("device") \
                    else (200, {"token": "t0k", "user": {"username": "lee"}})
                body = json.dumps(reply).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Service)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as home, patch.object(voice_core, "APP_DIR", Path(home)):
                client = ServiceClient("127.0.0.1:%d" % server.server_address[1])
                client.login("lee", "pw")
                mine = voice_core.device_id()
                with patch.object(voice_core, "device_id", return_value=""):
                    with self.assertRaises(ServiceError) as caught:
                        client.login("lee", "pw")
        finally:
            server.shutdown()
        self.assertEqual(seen[0][0], mine)
        self.assertTrue(seen[0][1].startswith("VideoChatAssistant-Windows/"))
        self.assertEqual(str(caught.exception), "This app is out of date — download it again.")

    def test_service_live_reports_an_unreachable_service(self):
        try:
            import websockets  # noqa: F401
        except ImportError:
            self.skipTest("websockets is not installed")
        got, callbacks = collect()
        ServiceLive(ServiceClient("127.0.0.1:9", "secret"), "ja", *callbacks)
        error = got["end"].get(timeout=20)
        self.assertIsInstance(error, ServiceError)
        self.assertIn("Cannot reach", str(error))


class Settings(unittest.TestCase):
    def test_round_trip_without_password(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "settings.json"
            settings = load_settings(path)
            settings.update(token="abc", username="admin", cps=20, mode="speech", speed=1.2, password="secret")
            save_settings(settings, path)
            saved = json.loads(path.read_text())
            self.assertNotIn("password", saved)
            again = load_settings(path)
            self.assertEqual((again["token"], again["cps"], again["mode"], again["speed"]), ("abc", 20, "speech", 1.2))
            path.write_text(json.dumps({"cps": "fast", "mode": 3}))
            self.assertEqual((load_settings(path)["cps"], load_settings(path)["mode"]), (12, "typing"))

    def test_url(self):
        self.assertEqual(ServiceClient.normalize(" 10.0.0.5:8790/ "), "http://10.0.0.5:8790")
        self.assertEqual(ServiceClient.normalize("https://a.example"), "https://a.example")


class Audio(unittest.TestCase):
    def test_wav_and_resample(self):
        audio, rate = read_wav(wav_bytes(np.full(2400, 0.5, np.float32), 24000))
        self.assertEqual((len(audio), rate), (2400, 24000))
        self.assertAlmostEqual(float(audio[0]), 0.5, places=3)
        self.assertEqual(len(resample(audio, 24000, 48000)), 4800)
        self.assertEqual(len(resample(np.zeros(4410, np.float32), 44100, RATE)), 1600)


class FakeService:
    def __init__(self):
        self.calls = []

    def speak(self, text, voice, speed):
        self.calls.append(("speak", text, voice, speed))
        return np.zeros(240, np.float32), 24000


class Recorder:
    def __init__(self):
        self.typed, self.played = [], []

    def type_text(self, text, cps, stopped):
        self.typed.append((text, cps))

    def play(self, audio, rate, device):
        self.played.append((len(audio), rate, device))


class Flow(unittest.TestCase):
    def test_typing_and_speech(self):
        settings = dict(voice_core.DEFAULTS, language="ja", cps=8, output="CABLE Input")
        service, out = FakeService(), Recorder()
        pipeline = Pipeline(settings, lambda: service, None, out, out, print)
        pipeline.deliver("Please wait.")
        self.assertEqual(out.typed, [("Please wait. ", 8)])
        settings.update(mode="speech", voice="bf_emma", speed=1.3)
        pipeline.deliver("Please wait.")
        self.assertEqual(service.calls[-1], ("speak", "Please wait.", "bf_emma", 1.3))
        self.assertEqual(out.played, [(240, 24000, "CABLE Input")])
        self.assertEqual(len(out.typed), 1)
        settings.update(where="local")
        self.assertIsInstance(pipeline.live(print, print, print), LocalLive)

    def test_typing_label(self):
        self.assertEqual(typing_label({"cps": 0}), "All at once")
        self.assertEqual(typing_label({"cps": 12}), "Like a person typing, at 12 keys per second")


if __name__ == "__main__":
    unittest.main()
