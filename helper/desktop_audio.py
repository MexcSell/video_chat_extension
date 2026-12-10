#!/usr/bin/env python3
"""Optional helper for meetings in desktop apps (Zoom, Teams, Discord outside Chrome).

Chrome can only capture its own tabs. This program copies what the computer's
speakers play and hands it to the extension on this computer, which then
transcribes it exactly as it would a tab. It changes no audio setting, plays
nothing, and never opens the microphone. It only listens on 127.0.0.1.

    python desktop_audio.py                 # capture the default speakers
    python desktop_audio.py --list          # show the devices
    python desktop_audio.py --device NAME   # capture another device, e.g. "BlackHole 2ch" on macOS
    python desktop_audio.py --file talk.wav # send a recording instead, to test the setup

Paste the token it prints into the extension, under Call audio > Desktop app.
"""
import argparse
import asyncio
import hmac
import json
import re
import secrets
import sys
import threading
import time
import wave
from pathlib import Path

import numpy as np
from aiohttp import WSMsgType, web

RATE, BLOCK = 16000, 1600  # 100 ms of mono 16 kHz, the format the extension recognizes.
TOKEN_FILE = Path.home() / ".video-chat-helper-token"
CLIENTS = web.AppKey("clients", set)


def token():
    if not TOKEN_FILE.exists():
        TOKEN_FILE.touch(mode=0o600)
        TOKEN_FILE.write_text(secrets.token_urlsafe(18))
    return TOKEN_FILE.read_text().strip()


def to_pcm(samples):
    return (np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes()


def speakers(name=None):
    import soundcard
    devices = soundcard.all_microphones(include_loopback=True)
    if name:
        match = [d for d in devices if name.lower() in d.name.lower()]
        if not match:
            sys.exit(f"No device matches {name!r}. Use --list to see the devices.")
        return match[0]
    # The loopback device of the default speakers carries what they play.
    wanted = soundcard.default_speaker()
    for device in devices:
        if device.isloopback and (device.name == wanted.name or wanted.name in device.name):
            return device
    loopback = [d for d in devices if d.isloopback]
    if not loopback:
        sys.exit("This system offers no loopback device. On macOS, install BlackHole, route the "
                 "meeting's output through it, and pass --device \"BlackHole 2ch\".")
    return loopback[0]


def from_speakers(device, running):
    with device.recorder(samplerate=RATE, channels=1, blocksize=BLOCK) as recorder:
        while running.is_set():
            yield to_pcm(recorder.record(numframes=BLOCK)[:, 0])


def from_file(path, loop, running):
    """Yield a WAV file at the speed of speech, so the extension sees a live call."""
    with wave.open(str(path)) as source:
        if source.getsampwidth() != 2:
            sys.exit("Use a 16-bit WAV file.")
        rate, channels = source.getframerate(), source.getnchannels()
        samples = np.frombuffer(source.readframes(source.getnframes()), "<i2").astype(np.float32) / 32768
    samples = samples.reshape(-1, channels).mean(axis=1)
    if rate != RATE:
        positions = np.arange(0, len(samples), rate / RATE)
        samples = np.interp(positions, np.arange(len(samples)), samples)
    quiet = np.zeros(BLOCK, np.float32)
    start, sent = time.monotonic(), 0
    while running.is_set():
        at = sent * BLOCK
        block = samples[at:at + BLOCK] if at < len(samples) else quiet
        if at >= len(samples) + 3 * RATE and loop:
            start, sent = time.monotonic(), 0
            continue
        yield to_pcm(np.pad(block, (0, BLOCK - len(block))))
        sent += 1
        time.sleep(max(0, start + sent * BLOCK / RATE - time.monotonic()))


def capture(blocks, running, loop, clients):
    """Read audio on a thread while an extension is connected, and pass it to each one."""
    def deliver(block):
        for queue in clients:
            if queue.full():
                queue.get_nowait()  # A stalled client loses the oldest audio, never the call.
            queue.put_nowait(block)

    try:
        for block in blocks:
            loop.call_soon_threadsafe(deliver, block)
    except Exception as exc:  # Report a device failure instead of dying silently on the thread.
        print(f"Audio capture stopped: {exc}", file=sys.stderr, flush=True)
        loop.call_soon_threadsafe(deliver, None)


def make_app(args, secret):
    app = web.Application()
    app[CLIENTS] = set()
    state = {"running": None}

    async def connect(request):
        # Web pages are refused: only an extension that knows the token may listen.
        origin = request.headers.get("Origin", "")
        offered = [p.strip() for p in request.headers.get("Sec-WebSocket-Protocol", "").split(",")]
        given = next((p[6:] for p in offered if p.startswith("token.")), "")
        if (origin and not re.fullmatch(r"chrome-extension://[a-p]{32}", origin)) or \
                not hmac.compare_digest(given.encode(), secret.encode()):
            raise web.HTTPForbidden(text="Use the token printed by the helper")
        ws = web.WebSocketResponse(protocols=["vca-helper"], heartbeat=20)
        await ws.prepare(request)
        queue = asyncio.Queue(maxsize=50)
        clients = request.app[CLIENTS]
        clients.add(queue)
        if len(clients) == 1:  # Capture only while someone is listening.
            running = state["running"] = threading.Event()
            running.set()
            blocks = from_file(args.file, args.loop, running) if args.file else from_speakers(speakers(args.device), running)
            threading.Thread(target=capture, args=(blocks, running, asyncio.get_running_loop(), clients), daemon=True).start()
        print("Extension connected. Sending audio.", flush=True)
        await ws.send_json({"type": "ready", "rate": RATE, "source": str(args.file or args.device or "default speakers")})

        async def forward():
            while (block := await queue.get()) is not None:
                await ws.send_bytes(block)
            await ws.close()

        sender = asyncio.create_task(forward())
        try:
            async for message in ws:
                if message.type in (WSMsgType.ERROR, WSMsgType.CLOSE):
                    break
        finally:
            sender.cancel()
            clients.discard(queue)
            if not clients and state["running"]:
                state["running"].clear()
            print("Extension disconnected. Capture paused.", flush=True)
        return ws

    app.add_routes([web.get("/", connect)])
    return app


def main():
    parser = argparse.ArgumentParser(description="Send this computer's meeting audio to the Video Chat Assistant extension.")
    parser.add_argument("--port", type=int, default=8791, help="Port on 127.0.0.1 (default 8791)")
    parser.add_argument("--device", help="Name, or part of the name, of the device to capture")
    parser.add_argument("--list", action="store_true", help="List the capture devices and exit")
    parser.add_argument("--file", type=Path, help="Send a 16-bit WAV file instead of live audio")
    parser.add_argument("--loop", action="store_true", help="Repeat --file until stopped")
    parser.add_argument("--new-token", action="store_true", help="Replace the pairing token")
    args = parser.parse_args()
    if args.list:
        import soundcard
        for device in soundcard.all_microphones(include_loopback=True):
            print(("speakers   " if device.isloopback else "input      ") + device.name)
        return
    if args.new_token:
        TOKEN_FILE.unlink(missing_ok=True)
    if args.file and not args.file.is_file():
        sys.exit(f"{args.file} does not exist.")
    if not args.file:
        print("Capturing: " + speakers(args.device).name)
    secret = token()
    print(f"Helper token: {secret}\nListening on ws://127.0.0.1:{args.port}. Press Ctrl+C to stop.", flush=True)
    web.run_app(make_app(args, secret), host="127.0.0.1", port=args.port, print=None)


if __name__ == "__main__":
    main()
