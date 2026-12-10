"""Run from server with .venv/bin/python -m unittest test_server."""
import asyncio
import io
import json
import os
import sys
import tempfile
import time
import unittest
import wave
import zipfile
from pathlib import Path
from unittest.mock import patch

import av
import numpy as np
from aiohttp import WSServerHandshakeError, web
from aiohttp.test_utils import TestClient, TestServer

import aiohttp
import learning
import speech
from server import APP, make_app
from storage import Store


class FakeSpeech:
    choices = ["small.en", "base"]
    name = ""

    async def load(self, name):
        self.name = name

    async def unload(self, name):
        if self.name == name:
            self.name = ""

    async def transcribe(self, name, pcm, partial=False, language="", task="transcribe"):
        return "A test question" if not partial else "A test"

    async def sizes(self):
        return {"small.en": {"bytes": 487_000_000, "downloaded": True}, "base": {"bytes": None, "downloaded": False}}


class FakeTranslator:
    choices = ["large-v3", "medium"]
    name = ""

    def __init__(self):
        self.calls = []

    async def load(self, name):
        self.name = name

    async def unload(self, name):
        if self.name == name:
            self.name = ""

    async def transcribe(self, name, pcm, partial=False, language="", task="transcribe"):
        self.calls.append((name, sum(map(len, pcm)), language, task))
        return "Please wait."

    def segments(self, name, audio, language):
        """The words of SPOKEN heard by the end of the audio, as Whisper's live pass returns them."""
        self.calls.append((name, len(audio), language, "live"))
        return [(1.6, [w for w in SPOKEN if w[1] <= len(audio) / 16000])]

    async def live(self, step):
        return step()


SPOKEN = [(0.0, 0.4, " Hello"), (0.5, 0.9, " there."), (1.0, 1.3, " How"), (1.3, 1.6, " are"), (1.6, 2.0, " you?")]


def scripted(passes):
    """A transcribe for LiveText that returns one pass of [(start, end, word)] per call, ignoring the audio."""
    calls = iter(passes)

    def transcribe(audio):
        words = next(calls)
        return [(words[-1][1], words)] if words else []
    return transcribe


class FakeVoice:
    name, downloaded = "", True

    def __init__(self):
        self.calls = []

    async def load(self, name="kokoro-82m"):
        self.name = name

    async def unload(self, name="kokoro-82m"):
        self.name = ""

    async def speak(self, text, voice, speed=1.0):
        self.calls.append((text, voice, speed))
        return speech.wav_bytes(np.zeros(2400, np.float32))


class AssistantTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        path = Path(self.dir.name)
        (path / "profile.txt").write_text("legacy profile")
        self.requests = []

        async def complete(request):
            data = await request.json()
            self.requests.append(data)
            reply = "An answer."
            if data["messages"][0]["content"].startswith("You study material"):  # Learning asks for notes.
                material = data["messages"][1]["content"]
                said = material if isinstance(material, str) else "a picture"
                reply = f"TITLE: Notes {len(self.requests)}\nSUMMARY: About {said[:40]!r}.\nNOTES:\n- Fact from {said[-60:]!r}"
            packet = json.dumps({"choices": [{"delta": {"content": reply}}]})
            return web.Response(text=f"data: {packet}\n\ndata: [DONE]\n\n")

        async def model_list(request):
            return web.json_response({"data": [{"id": "sample"}]})

        llm = web.Application()
        llm.add_routes([web.get("/models", model_list),
                        web.post("/chat/completions", complete)])
        mock = TestServer(llm)
        await mock.start_server()
        self.addAsyncCleanup(mock.close)
        with patch.dict(os.environ, ADMIN_PASSWORD="test-admin"):
            self.service = make_app(path)
        self.service[APP].speech = FakeSpeech()
        self.service[APP].translator, self.service[APP].voice = FakeTranslator(), FakeVoice()
        self.client = TestClient(TestServer(self.service))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)
        auth = await self.call("POST", "/api/login", data={"username": "admin", "password": "test-admin", "client": "extension"})
        self.admin = auth["token"]
        await self.call("PUT", "/api/models", self.admin, {"endpoint": str(mock.make_url("")).rstrip("/")})

    async def call(self, method, path, key=None, data=None, status=200):
        headers = {"Authorization": "Bearer " + key} if key else {}
        async with self.client.request(method, path, json=data, headers=headers) as response:
            result = await response.json()
            self.assertEqual(response.status, status, result)
            return result

    async def member(self):
        credentials = {"username": "member", "password": "private", "client": "extension"}
        await self.call("POST", "/api/signup", data=credentials, status=201)
        await self.call("POST", "/api/login", data=credentials, status=403)
        users = (await self.call("GET", "/api/admin/users", self.admin))["users"]
        uid = next(u["id"] for u in users if u["username"] == "member")
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"status": "approved"})
        return (await self.call("POST", "/api/login", data=credentials))["token"]

    async def socket(self, path, token):
        return await self.client.ws_connect(path, protocols=["vca", "session." + token])

    async def test_open_window_asks_the_extension_of_the_same_account(self):
        member = await self.member()
        self.assertEqual(await self.call("POST", "/api/window", member), {"ok": True, "opened": False})
        old = await self.socket("/ws/events?client=extension&typing=1", member)   # Before Open window: not asked.
        self.assertEqual((await self.call("POST", "/api/window", member))["opened"], False)
        new = await self.socket("/ws/events?client=extension&typing=1&window=1", member)
        theirs = await self.socket("/ws/events?client=extension&typing=1&window=1", self.admin)
        for ws in (old, new, theirs):
            await ws.receive_json(timeout=5)   # The state.
        self.assertEqual(await self.call("POST", "/api/window", member), {"ok": True, "opened": True})
        self.assertEqual(await new.receive_json(timeout=5), {"type": "open_window"})
        with self.assertRaises(asyncio.TimeoutError):
            await theirs.receive_json(timeout=0.3)   # Another account's extension is not asked.
        await self.call("POST", "/api/window", status=401)
        for ws in (old, new, theirs):
            await ws.close()

    async def test_answers_have_the_chosen_number_of_sentences(self):
        member = await self.member()
        events = await self.socket("/ws/events?client=extension", member)
        state = await events.receive_json(timeout=5)
        self.assertEqual(state["sentences"], 3)   # The default, as before: 3 sentences at most.
        for bad in (0, 11, "5", 2.5, True, None):
            await self.call("PUT", "/api/sentences", member, {"sentences": bad}, status=400)
        await self.call("PUT", "/api/sentences", member, {"sentences": 7})
        while (ev := await events.receive_json(timeout=5))["type"] != "sentences":
            pass
        self.assertEqual(ev["sentences"], 7)
        self.assertEqual((await self.call("GET", "/api/me", member))["sentences"], 7)
        await self.call("POST", "/api/ask", member, {"text": "Tell me about you."})
        while (await events.receive_json(timeout=5))["type"] != "answer_done":
            pass
        asked = self.requests[-1]
        self.assertIn("7 sentences, never more.", asked["messages"][0]["content"])
        self.assertGreaterEqual(asked["max_tokens"], 40 + 45 * 7)
        await self.call("PUT", "/api/sentences", member, {"sentences": 1})
        await self.call("POST", "/api/ask", member, {"text": "And now?"})
        while (await events.receive_json(timeout=5))["type"] != "answer_done":
            pass
        self.assertIn("Exactly 1 sentence.", self.requests[-1]["messages"][0]["content"])
        await events.close()

    async def test_an_account_can_need_approval_for_each_sign_in(self):
        member = await self.member()
        credentials = {"username": "member", "password": "private", "client": "extension"}
        users = (await self.call("GET", "/api/admin/users", self.admin))["users"]
        uid = next(u["id"] for u in users if u["username"] == "member")
        admin_id = next(u["id"] for u in users if u["admin"])
        self.assertFalse(next(u for u in users if u["id"] == uid)["approve_each"])
        await self.call("PUT", f"/api/admin/users/{uid}", member, {"approve_each": True}, status=403)
        await self.call("PUT", f"/api/admin/users/{admin_id}", self.admin, {"approve_each": True}, status=409)
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"approve_each": "yes"}, status=400)
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"approve_each": True})
        await self.call("GET", "/api/me", member, status=401)   # Signed out at once.
        # Each sign-in waits for the administrator.
        await self.call("POST", "/api/login", data=dict(credentials, password="wrong"), status=401)
        waiting = await self.call("POST", "/api/login", data=credentials, status=202)
        self.assertTrue(waiting["waiting"])
        self.assertNotIn("token", waiting)
        await self.call("POST", "/api/login/wait", data={"ticket": waiting["ticket"]}, status=202)
        await self.call("POST", "/api/login/wait", data={"ticket": "made-up"}, status=410)
        users = (await self.call("GET", "/api/admin/users", self.admin))["users"]
        asks = next(u for u in users if u["id"] == uid)["sign_ins"]
        self.assertEqual([a["client"] for a in asks], ["extension"])
        await self.call("PUT", f"/api/admin/sign-ins/{asks[0]['id']}", member, {"allow": True}, status=401)
        await self.call("PUT", f"/api/admin/sign-ins/{asks[0]['id']}", self.admin, {"allow": True})
        allowed = await self.call("POST", "/api/login/wait", data={"ticket": waiting["ticket"]})
        self.assertEqual((await self.call("GET", "/api/me", allowed["token"]))["username"], "member")
        await self.call("POST", "/api/login/wait", data={"ticket": waiting["ticket"]}, status=410)   # Used once.
        await self.call("PUT", f"/api/admin/sign-ins/{asks[0]['id']}", self.admin, {"allow": True}, status=409)
        # The next sign-in waits again, and can be refused.
        again = await self.call("POST", "/api/login", data=credentials, status=202)
        ask = next(u for u in (await self.call("GET", "/api/admin/users", self.admin))["users"] if u["id"] == uid)["sign_ins"][0]
        await self.call("PUT", f"/api/admin/sign-ins/{ask['id']}", self.admin, {"allow": False})
        refused = await self.call("POST", "/api/login/wait", data={"ticket": again["ticket"]}, status=403)
        self.assertIn("did not allow", refused["error"])
        # The website gets its cookie when the sign-in is allowed.
        web_ask = await self.call("POST", "/api/login", data={"username": "member", "password": "private"}, status=202)
        ask = next(u for u in (await self.call("GET", "/api/admin/users", self.admin))["users"] if u["id"] == uid)["sign_ins"][0]
        self.assertEqual(ask["client"], "website")
        # Turned off: a sign-in still waiting goes through, and the next ones need no approval.
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"approve_each": False})
        async with self.client.post("/api/login/wait", json={"ticket": web_ask["ticket"]}) as response:
            self.assertEqual(response.status, 200)
            self.assertIn("assistant_session=", response.headers.get("Set-Cookie", ""))
        self.assertIn("token", await self.call("POST", "/api/login", data=credentials))
        # A sign-in whose app stopped asking is dropped.
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"approve_each": True})
        gone = await self.call("POST", "/api/login", data=credentials, status=202)
        with patch("server.time.time", return_value=time.time() + 120):
            await self.call("POST", "/api/login/wait", data={"ticket": gone["ticket"]}, status=410)

    async def test_a_browser_behind_a_proxy_is_its_own_origin(self):
        # Through an HTTP proxy the request line holds the whole URL: "POST http://host:port/api/login".
        host = self.client.make_url("").authority
        reader, writer = await asyncio.open_connection(self.client.host, self.client.port)
        payload = json.dumps({"username": "nobody", "password": "wrong"}).encode()
        writer.write(f"POST http://{host}/api/login HTTP/1.1\r\nHost: {host}\r\nOrigin: http://{host}\r\n"
                     f"Content-Type: application/json\r\nContent-Length: {len(payload)}\r\nConnection: close\r\n\r\n".encode() + payload)
        await writer.drain()
        reply = (await reader.read()).decode()
        writer.close()
        self.assertNotIn("origin is not allowed", reply)
        self.assertIn("Incorrect username or password", reply)

    async def test_an_approval_or_decline_can_be_cancelled(self):
        member = await self.member()
        events = await self.socket("/ws/events?client=extension", member)
        users = (await self.call("GET", "/api/admin/users", self.admin))["users"]
        uid = next(u["id"] for u in users if u["username"] == "member")
        admin_id = next(u["id"] for u in users if u["admin"])
        await self.call("PUT", f"/api/admin/users/{uid}", member, {"status": "pending"}, status=403)
        await self.call("PUT", f"/api/admin/users/{admin_id}", self.admin, {"status": "pending"}, status=409)
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"status": "pending"})
        # Signed out at once: the session no longer works and its connections close.
        await self.call("GET", "/api/profile", member, status=401)
        while (await events.receive(timeout=5)).type not in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.CLOSING):
            pass
        credentials = {"username": "member", "password": "private", "client": "extension"}
        await self.call("POST", "/api/login", data=credentials, status=403)
        users = (await self.call("GET", "/api/admin/users", self.admin))["users"]
        self.assertEqual(next(u["status"] for u in users if u["id"] == uid), "pending")
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"status": "pending"}, status=409)
        # A decline can be cancelled too; then it can be approved again.
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"status": "declined"})
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"status": "pending"})
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"status": "approved"})
        await self.call("POST", "/api/login", data=credentials)
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"status": "maybe"}, status=400)

    async def test_accounts_and_storage(self):
        member = await self.member()
        for path in ("/api/profile", "/api/health", "/api/cases", "/download/extension.zip"):
            await self.call("GET", path, status=401)
        with self.assertRaises(WSServerHandshakeError):
            await self.client.ws_connect("/ws/audio")
        await self.call("GET", "/api/admin/users", member, status=403)
        for setting in ({"endpoint": "http://test"}, {"llm": "other"}, {"speech": "base"}):
            await self.call("PUT", "/api/models", member, setting, status=403)
        self.assertEqual((await self.call("GET", "/api/profile", self.admin))["profile"], "legacy profile")
        self.assertEqual((await self.call("GET", "/api/profile", member))["profile"], "")
        await self.call("PUT", "/api/profile", member, {"profile": "member only"})
        stream = await self.socket("/ws/events?client=extension", member)
        await stream.receive_json()
        cid = (await self.call("POST", "/api/ask", member, {"text": "Member question"}))["case_id"]
        while (await stream.receive_json(timeout=3))["type"] != "answer_done":
            pass
        self.assertIn("member only", self.requests[0]["messages"][0]["content"])
        self.assertEqual((await self.call("GET", "/api/cases", self.admin))["cases"], [])
        for method in ("GET", "DELETE"):
            await self.call(method, f"/api/cases/{cid}", self.admin, status=404)
        await self.call("POST", "/api/generate", self.admin, {"case_id": cid}, status=404)
        await self.call("POST", "/api/ask", self.admin, {"case_id": cid, "text": "Other"}, status=404)
        await self.call("POST", "/api/logout", member)
        self.assertEqual((await stream.receive(timeout=2)).data, 1008)
        await self.call("GET", "/api/me", member, status=401)
        await self.client.close()
        store = Store(Path(self.dir.name), "small.en", "http://example", "")
        self.addCleanup(store.db.close)
        self.assertEqual(store.items(cid)[0]["answer"], "An answer.")
        self.assertEqual(store.one("SELECT profile FROM users WHERE username='member'")[0], "member only")

    async def test_generation_modes(self):
        key = await self.member()
        events = await self.socket("/ws/events?client=extension", key)
        self.addAsyncCleanup(events.close)
        await events.receive_json()
        loud = np.full(1600, 5000, dtype="<i2").tobytes()
        quiet = bytes(3200)

        async def wait(kind):
            while True:
                msg = await events.receive_json(timeout=3)
                if msg["type"] == kind:
                    return msg

        for mode in ("manual", "current", "paragraph"):
            with self.subTest(mode=mode):
                await self.call("PUT", "/api/mode", key, {"mode": mode})
                ws = await self.socket("/ws/audio", key)
                cid = (await ws.receive_json())["case_id"]
                await wait("recording")
                users = (await self.call("GET", "/api/admin/users", self.admin))["users"]
                self.assertEqual(next(u for u in users if u["username"] == "member")["extension"], "listening")
                for _ in range(6):
                    await ws.send_bytes(loud)
                for _ in range(8):
                    await ws.send_bytes(quiet)
                if mode == "manual":
                    await wait("draft")
                    state = await self.call("GET", f"/api/cases/{cid}", key)
                    self.assertEqual(state["items"], [])
                    await self.call("POST", "/api/ask", key, {"case_id": cid, "text": "Typed"})
                    await wait("answer_done")
                    self.assertEqual((await self.call("GET", f"/api/cases/{cid}", key))["draft"], "A test question")
                    await self.call("POST", "/api/generate", key, {"case_id": cid})
                    await self.call("POST", "/api/generate", key, {"case_id": cid}, status=409)
                if mode == "paragraph":
                    await wait("partial")
                    self.assertFalse((await self.call("GET", f"/api/cases/{cid}", key))["items"])
                    for _ in range(12):
                        await ws.send_bytes(quiet)
                await wait("answer_done")
                await self.call("DELETE", f"/api/cases/{cid}", key, status=409)
                await ws.close()
                await wait("recording")
                await self.call("DELETE", f"/api/cases/{cid}", key)
        await self.call("PUT", "/api/models", key, {"speech": ""}, status=403)
        await self.call("PUT", "/api/models", self.admin, {"speech": ""})
        ws = await self.socket("/ws/audio", key)
        self.assertIn("ask the administrator", (await ws.receive_json())["error"])
        await ws.close()
        ws = await self.socket("/ws/audio", self.admin)
        self.assertIn("Load a speech model", (await ws.receive_json())["error"])
        await ws.close()
        await self.call("PUT", "/api/models", self.admin, {"speech": "base"})
        self.assertEqual((await self.call("GET", "/api/models", key))["loaded"], "base")

    async def test_manual_draft_after_disconnect_and_resume(self):
        member = await self.member()
        await self.call("PUT", "/api/mode", member, {"mode": "manual"})
        events = await self.socket("/ws/events", member)
        self.addAsyncCleanup(events.close)
        await events.receive_json()
        ws = await self.socket("/ws/audio", member)
        cid = (await ws.receive_json())["case_id"]
        for _ in range(6):
            await ws.send_bytes(np.full(1600, 5000, dtype="<i2").tobytes())
        await ws.close()
        # The end of the call is reported first. Its last words follow.
        while (await events.receive_json(timeout=3)).get("listening") is not False:
            pass
        while (await events.receive_json(timeout=3))["type"] != "draft":
            pass
        state = await self.call("GET", f"/api/cases/{cid}", member)
        self.assertEqual(state["draft"], "A test question")
        self.assertFalse(state["items"])
        resumed = await self.socket(f"/ws/audio?case_id={cid}", member)
        self.assertEqual((await resumed.receive_json())["case_id"], cid)
        await self.call("POST", "/api/generate", member, {"case_id": cid})
        while (await events.receive_json(timeout=3))["type"] != "answer_done":
            pass
        await resumed.close()
        cases = (await self.call("GET", "/api/cases", member))["cases"]
        self.assertEqual([(c["id"], c["turns"]) for c in cases], [(cid, 1)])

    async def test_text_from_browser_recognition(self):
        key = await self.member()
        await self.call("PUT", "/api/models", self.admin, {"speech": ""})  # The server needs no speech model.
        self.assertTrue((await self.call("GET", "/api/health", key))["text"])
        events = await self.socket("/ws/events?client=extension", key)
        self.addAsyncCleanup(events.close)
        await events.receive_json()

        async def wait(kind):
            while True:
                msg = await events.receive_json(timeout=3)
                if msg["type"] == kind:
                    return msg

        with self.assertRaises(WSServerHandshakeError):
            await self.client.ws_connect("/ws/text")
        ws = await self.socket("/ws/text", key)
        ready = await ws.receive_json()
        cid = ready["case_id"]
        self.assertEqual((ready["type"], ready["mode"]), ("ready", "current"))
        self.assertTrue({"silence", "paragraph", "max_utter", "partial_every"} <= set(ready))
        self.assertTrue((await wait("recording"))["listening"])
        self.assertTrue((await self.call("GET", f"/api/cases/{cid}", key))["listening"])
        users = (await self.call("GET", "/api/admin/users", self.admin))["users"]
        self.assertEqual(next(u for u in users if u["username"] == "member")["extension"], "listening")
        second = await self.socket("/ws/text", key)
        self.assertIn("already running", (await second.receive_json())["error"])
        await second.close()
        await self.call("PUT", "/api/mode", key, {"mode": "manual"}, status=409)

        # Malformed input is ignored. Long text is cut. A boundary asks for an answer.
        await ws.send_bytes(b"\x00\x01")
        await ws.send_str("not json")
        await ws.send_json(["final"])
        await ws.send_json({"type": "final", "text": 7})
        await ws.send_json({"type": "partial", "text": "How  are"})
        self.assertEqual((await wait("partial"))["text"], "How are")
        await ws.send_json({"type": "final", "text": "How are you? " + "x" * 5000, "boundary": True})
        question = await wait("question")
        self.assertEqual(len(question["text"]), 2000)
        await wait("answer_done")
        self.assertEqual(self.requests[-1]["messages"][-1]["content"], question["text"])
        await self.call("DELETE", f"/api/cases/{cid}", key, status=409)

        # A sentence that continues is kept as a draft until its boundary arrives.
        await ws.send_json({"type": "final", "text": "First part,", "boundary": False})
        self.assertEqual((await wait("draft"))["text"], "First part,")
        await ws.send_json({"type": "final", "text": "", "boundary": True})
        self.assertEqual((await wait("question"))["text"], "First part,")
        await wait("answer_done")
        await ws.send_json({"type": "partial", "text": "Cut off"})
        await wait("partial")
        await ws.close()
        self.assertEqual((await wait("partial"))["text"], "")
        self.assertFalse((await wait("recording"))["listening"])
        self.assertFalse((await self.call("GET", f"/api/cases/{cid}", key))["listening"])

        # Manual mode: Generate Answer first collects the speech the extension still holds.
        await self.call("PUT", "/api/mode", key, {"mode": "manual"})
        ws = await self.socket(f"/ws/text?case_id={cid}", key)
        self.assertEqual((await ws.receive_json())["case_id"], cid)
        await ws.send_json({"type": "final", "text": "Tell me about", "boundary": True})
        await wait("draft")
        generate = asyncio.create_task(self.call("POST", "/api/generate", key, {"case_id": cid}))
        request = await ws.receive_json(timeout=3)
        self.assertEqual(request["type"], "flush")
        await ws.send_json({"type": "final", "text": "your last job.", "boundary": True})
        await ws.send_json({"type": "flushed", "id": request["id"]})
        await generate
        self.assertEqual((await wait("question"))["text"], "Tell me about your last job.")
        await wait("answer_done")
        await ws.close()
        await wait("recording")
        state = await self.call("GET", f"/api/cases/{cid}", key)
        self.assertEqual([item["answer"] for item in state["items"]], ["An answer."] * 3)
        self.assertEqual(state["draft"], "")

    async def test_extension_download(self):
        async with self.client.get("/download/extension.zip", headers={"Authorization": "Bearer " + self.admin}) as response:
            self.assertEqual(response.status, 200)
            data = await response.read()
            self.assertEqual(len(data), response.content_length)
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            names = archive.namelist()
            config = json.loads(archive.read("video-chat-extension/config.json"))
            small = json.loads(archive.read("video-chat-extension/models/index.json")) if "video-chat-extension/models/index.json" in names else {}
        self.assertIn("video-chat-extension/manifest.json", names)
        self.assertIn("desktop-helper/desktop_audio.py", names)
        self.assertEqual(len(names), len(set(names)))
        self.assertEqual(config, {"serverUrl": str(self.client.make_url("")).rstrip("/")})
        # The default download carries at most the smallest model of each recognizer.
        sizes = await self.call("GET", "/api/downloads", self.admin)
        models = [n.split("/models/")[1] for n in names if "/models/" in n and not n.endswith("index.json")]
        for kind, found in small.items():
            self.assertEqual(len(found), 1)
        self.assertEqual(len({m.split("/")[1].removesuffix(".tar.gz") for m in models}), len(small))
        self.assertEqual(sorted(sizes["small"]["models"]), sorted(k.capitalize() + " " + f[0]["id"] for k, f in small.items()))
        self.assertGreaterEqual(sizes["small"]["bytes"], sizes["none"]["bytes"])
        # The download without speech-to-text has neither the runtime nor models.
        async with self.client.get("/download/extension.zip?speech=none", headers={"Authorization": "Bearer " + self.admin}) as response:
            self.assertIn("no", response.headers["Content-Disposition"])
            bare = zipfile.ZipFile(io.BytesIO(await response.read())).namelist()
        self.assertFalse([n for n in bare if "/vendor/" in n or "/models/" in n])
        self.assertIn("video-chat-extension/stt.js", bare)
        self.assertFalse([n for n in bare if n.startswith("desktop-helper/")])   # It listens to the call tab only.
        self.assertLess(sizes["none"]["bytes"], 1_000_000)
        async with self.client.get("/download/extension.zip?speech=all", headers={"Authorization": "Bearer " + self.admin}) as response:
            self.assertEqual(response.status, 400)

    async def test_stop_is_reported_before_the_last_words(self):
        key = await self.member()
        events = await self.socket("/ws/events?client=extension", key)
        self.addAsyncCleanup(events.close)
        await events.receive_json()

        async def wait(kind):
            while True:
                msg = await events.receive_json(timeout=3)
                if msg["type"] == kind:
                    return msg

        async def listening():
            users = (await self.call("GET", "/api/admin/users", self.admin))["users"]
            return next(u for u in users if u["username"] == "member")["extension"] == "listening"

        loud = np.full(1600, 5000, dtype="<i2").tobytes()
        for path, last in (("/ws/audio", None), ("/ws/text", {"type": "final", "text": "Last words", "boundary": True})):
            with self.subTest(path=path):
                ws = await self.socket(path, key)
                cid = (await ws.receive_json())["case_id"]
                self.assertTrue((await wait("recording"))["listening"])
                self.assertTrue(await listening())
                busy = asyncio.Event()
                if not last:
                    # The recognizer is in the middle of a sentence and will not finish for now.
                    original = self.service[APP].speech.transcribe

                    async def slow(name, pcm, partial=False):
                        await busy.wait()
                        return await original(name, pcm, partial)

                    self.service[APP].speech.transcribe = slow
                    self.addCleanup(setattr, self.service[APP].speech, "transcribe", original)
                    for _ in range(6):
                        await ws.send_bytes(loud)
                    for _ in range(8):
                        await ws.send_bytes(bytes(3200))
                # Stop is pressed: the server says so while the socket is still open.
                await ws.send_json({"type": "stop"})
                self.assertFalse((await wait("recording"))["listening"])
                self.assertFalse(await listening())
                self.assertIsNone((await self.call("GET", "/api/cases", key))["recording"])
                # Support can start again at once, while the old call delivers its last words.
                again = await self.socket(path, key)
                new = (await again.receive_json())["case_id"]
                self.assertNotEqual(new, cid)
                await wait("recording")
                busy.set()
                if last:
                    await ws.send_json(last)
                await ws.close()
                while (question := await wait("question"))["case_id"] != cid:
                    pass
                self.assertEqual(question["text"], "Last words" if last else "A test question")
                await wait("answer_done")
                self.assertTrue(await listening())  # The old socket's end does not stop the new call.
                await again.close()
                self.assertFalse((await wait("recording"))["listening"])

    async def test_opus_chunks(self):
        key = await self.member()
        events = await self.socket("/ws/events?client=extension", key)
        self.addAsyncCleanup(events.close)
        await events.receive_json()
        self.assertTrue((await self.call("GET", "/api/health", key))["opus"])
        # Two seconds of a tone and three of silence, as the extension sends them: 20 ms Opus packets.
        encoder = av.CodecContext.create("libopus", "w")
        encoder.sample_rate, encoder.layout, encoder.format, encoder.bit_rate = 16000, "mono", "s16", 24000
        sound = np.zeros(5 * 16000, dtype="<i2")
        sound[:2 * 16000] = np.sin(np.arange(2 * 16000) * 0.2) * 9000
        chunk = b""
        for at in range(0, len(sound), 320):
            frame = av.AudioFrame.from_ndarray(sound[at:at + 320].reshape(1, -1), format="s16", layout="mono")
            frame.sample_rate, frame.pts = 16000, at
            for packet in encoder.encode(frame):
                chunk += len(bytes(packet)).to_bytes(2, "big") + bytes(packet)
        self.assertLess(len(chunk), len(sound) * 2 / 5)  # Far smaller than the PCM it replaces.
        ws = await self.socket("/ws/audio?codec=opus", key)
        cid = (await ws.receive_json())["case_id"]
        await ws.send_bytes(b"\x00\x09damaged")  # Ignored.
        await ws.send_bytes(chunk)
        while True:
            event = await events.receive_json(timeout=3)
            if event["type"] == "question":
                break
        self.assertEqual((event["case_id"], event["text"]), (cid, "A test question"))
        await ws.close()

    async def test_typing_from_the_qa_window_goes_to_the_extension(self):
        key = await self.member()
        await self.call("POST", "/api/type", key, {"text": "Hello"}, status=409)   # No extension connected.
        old = await self.socket("/ws/events?client=extension", key)   # An extension from before Typing.
        await old.receive_json()
        self.assertIn("too old", (await self.call("POST", "/api/type", key, {"text": "Hello"}, status=409))["error"])
        ext = await self.socket("/ws/events?client=extension&typing=1", key)
        await ext.receive_json()
        window = await self.socket("/ws/events", key)   # The Q&A window.
        await window.receive_json()
        admin = await self.socket("/ws/events?client=extension&typing=1", self.admin)   # Another account's extension.
        await admin.receive_json()
        await self.call("POST", "/api/type", key, {"text": "  "}, status=400)
        run = (await self.call("POST", "/api/type", key, {"text": "Hello there.\nSecond line."}))["run"]
        self.assertEqual(await ext.receive_json(timeout=1), {"type": "type_text", "run": run, "text": "Hello there.\nSecond line."})
        await self.call("POST", "/api/type/done", key, {"run": run, "result": {"ok": True, "secret": "x"}})
        self.assertEqual(await window.receive_json(timeout=1),
                         {"type": "typing_done", "run": run, "result": {"ok": True, "stopped": False}})
        await self.call("POST", "/api/type", key, {"stop": True})
        self.assertEqual(await ext.receive_json(timeout=1), {"type": "type_stop"})
        for ws in (old, admin):   # Nothing reached the old extension or the other account.
            with self.assertRaises(asyncio.TimeoutError):
                await ws.receive_json(timeout=0.3)
        await self.call("POST", "/api/type", None, {"text": "Hello"}, status=401)
        async with self.client.post("/api/type", json={"text": "Hi"}, headers={"Authorization": "Bearer " + key,
                                                                               "Origin": "https://elsewhere.example"}) as r:
            self.assertEqual(r.status, 403)
        for ws in (old, ext, window, admin):
            await ws.close()

    async def test_text_reaches_the_extension_at_once(self):
        key = await self.member()
        # Extensions from before ask for batches. They now get each event as it happens too.
        for query in ("client=extension", "client=extension&batch=1"):
            with self.subTest(query=query):
                events = await self.socket("/ws/events?" + query, key)
                self.assertEqual((await events.receive_json())["type"], "state")
                ws = await self.socket("/ws/text", key)
                await ws.receive_json()
                received = [await events.receive_json(timeout=1)]
                for text in ("How", "How are"):
                    await ws.send_json({"type": "partial", "text": text})
                    received.append(await events.receive_json(timeout=0.5))  # Well under the old one second.
                await ws.send_json({"type": "final", "text": "How are you?", "boundary": True})
                while received[-1]["type"] != "answer_done":
                    received.append(await events.receive_json(timeout=0.5))
                self.assertEqual([e["type"] for e in received],
                                 ["state", "recording", "partial", "partial", "question", "answer_delta", "answer_done"])
                self.assertEqual([e["text"] for e in received if e["type"] == "partial"], ["How", "How are"])
                await ws.close()
                self.assertFalse((await events.receive_json(timeout=1))["listening"])
                await events.close()

    async def test_generate_answer_with_text_in_batches(self):
        key = await self.member()
        await self.call("PUT", "/api/mode", key, {"mode": "manual"})
        self.assertTrue((await self.call("GET", "/api/health", key))["text_batch"])
        events = await self.socket("/ws/events?client=extension", key)
        self.addAsyncCleanup(events.close)
        await events.receive_json()
        ws = await self.socket("/ws/text", key)
        self.addAsyncCleanup(ws.close)
        cid = (await ws.receive_json())["case_id"]
        # Extensions from before sent text in batches. Single messages still work beside them.
        await ws.send_json({"type": "batch", "messages": [
            {"type": "partial", "text": "Tell"}, "junk", {"type": "final", "text": 5},
            {"type": "final", "text": "Tell  me", "boundary": True}]})
        await ws.send_json({"type": "final", "text": "about", "boundary": True})
        generate = asyncio.create_task(self.call("POST", "/api/generate", key, {"case_id": cid}))
        request = await ws.receive_json(timeout=3)
        self.assertEqual(request["type"], "flush")
        await ws.send_json({"type": "final", "text": "your work.", "boundary": True})
        await ws.send_json({"type": "flushed", "id": request["id"]})
        await generate
        received = []
        while not received or received[-1]["type"] != "answer_done":
            received.append(await events.receive_json(timeout=3))
        self.assertEqual([e["type"] for e in received],
                         ["state", "recording", "partial", "draft", "draft", "draft", "question", "answer_delta", "answer_done"])
        self.assertEqual(received[-3]["text"], "Tell me about your work.")

    async def test_audio_interval_setting(self):
        member = await self.member()
        # 0 ms by default: the extension sends call audio as soon as it is compressed.
        self.assertEqual((await self.call("GET", "/api/health", member))["audio_every"], 0)
        self.assertEqual((await self.call("GET", "/api/models", self.admin))["audio_every"], 0)
        await self.call("PUT", "/api/models", member, {"audio_every": 1000}, status=403)
        for wrong in (-1, 3001, 1.5, True, "100", None):
            with self.subTest(value=wrong):
                await self.call("PUT", "/api/models", self.admin, {"audio_every": wrong}, status=400)
        for value in (3000, 0, 2500):
            await self.call("PUT", "/api/models", self.admin, {"audio_every": value})
            self.assertEqual((await self.call("GET", "/api/health", member))["audio_every"], value)
        await self.client.close()
        store = Store(Path(self.dir.name), "small.en", "http://example", "")  # It outlasts a restart.
        self.addCleanup(store.db.close)
        self.assertEqual(store.one("SELECT value FROM settings WHERE key='audio_every'")[0], "2500")

    async def test_models_apply_to_every_account(self):
        member = await self.member()
        await self.call("PUT", "/api/models", self.admin, {"llm": "chosen"})
        await self.call("PUT", "/api/models", self.admin, {"speech": "base"})
        for key in (self.admin, member):
            models = await self.call("GET", "/api/models", key)
            self.assertEqual((models["speech"], models["llm"]), ("base", "chosen"))
            self.assertEqual((await self.call("GET", "/api/health", key))["stt"], "base")
        events = await self.socket("/ws/events", member)
        self.addAsyncCleanup(events.close)
        await events.receive_json()
        await self.call("POST", "/api/ask", member, {"text": "Which model?"})
        while (await events.receive_json(timeout=3))["type"] != "answer_done":
            pass
        self.assertEqual(self.requests[-1]["model"], "chosen")
        # A call in progress moves to a newly loaded model. Unloading waits until no call uses it.
        ws = await self.socket("/ws/audio", member)
        self.addAsyncCleanup(ws.close)
        await ws.receive_json()
        recording = self.service[APP].recordings[(await self.call("GET", "/api/me", member))["id"]][1]
        self.assertEqual(recording.name, "base")
        await self.call("PUT", "/api/models", self.admin, {"speech": "small.en"})
        self.assertEqual(recording.name, "small.en")
        await self.call("PUT", "/api/models", self.admin, {"speech": ""}, status=409)
        await ws.close()
        while (await events.receive_json(timeout=3)).get("listening") is not False:
            pass
        await self.call("PUT", "/api/models", self.admin, {"speech": ""})
        # A new endpoint may not offer the chosen model. Everyone returns to its first model.
        await self.call("PUT", "/api/models", self.admin, {"endpoint": "http://127.0.0.1:9"})
        self.assertEqual((await self.call("GET", "/api/models", member))["llm"], "")

    async def test_claude_code_answers_for_the_administrator(self):
        path = Path(self.dir.name)
        record = path / "claude.json"
        fake = path / "claude"
        # Stands in for the claude CLI. It records how it ran and streams like `--output-format stream-json`.
        fake.write_text(f"""#!{sys.executable}
import json, os, sys
args = sys.argv[1:]
system = open(args[args.index("--system-prompt-file") + 1]).read()
json.dump({{"args": args, "stdin": sys.stdin.read(), "system": system, "cwd": os.getcwd(), "env": dict(os.environ)}},
          open({str(record)!r}, "w"))
if "claude-haiku-5-5" in args:
    print(json.dumps({{"type": "result", "is_error": True, "result": "Rate limit reached"}}))
    sys.exit(1)
if "claude-opus-5-5" in args:  # Starts an answer, then never finishes it.
    open({str(path / "claude.pid")!r}, "w").write(str(os.getpid()))
    print(json.dumps({{"type": "stream_event", "event": {{"type": "content_block_delta",
                      "delta": {{"type": "text_delta", "text": "Well"}}}}}}), flush=True)
    import time; time.sleep(60)
print("not json")
for text in ("Yeah, ", "for sure."):
    print(json.dumps({{"type": "stream_event", "event": {{"type": "content_block_delta", "index": 0,
                      "delta": {{"type": "text_delta", "text": text}}}}}}), flush=True)
print(json.dumps({{"type": "result", "is_error": False, "result": "Yeah, for sure."}}))
""")
        fake.chmod(0o755)
        env = {"CLAUDE_CODE_OAUTH_TOKEN": "test-token", "ADMIN_PASSWORD": "kept-out"}
        with patch.dict(os.environ, env), patch("server.CLAUDE_BIN", str(fake)), \
                patch("server.CLAUDE_DIR", path / "claude-code"):
            choices = (await self.call("GET", "/api/models/llm", self.admin))["models"]
            self.assertEqual(choices, ["sample", "claude-code:claude-opus-5-5", "claude-code:claude-sonnet-5-5",
                                       "claude-code:claude-haiku-5-5"])
            await self.call("PUT", "/api/profile", self.admin, {"profile": "I fix bikes."})
            await self.call("PUT", "/api/models", self.admin, {"llm": "claude-code:claude-sonnet-5-5"})
            events = await self.socket("/ws/events?client=extension", self.admin)
            self.addAsyncCleanup(events.close)
            await events.receive_json()

            async def ask(key, text):
                await self.call("POST", "/api/ask", key, {"text": text})
                while True:
                    msg = await events.receive_json(timeout=10)
                    if msg["type"] in ("answer_done", "answer_error"):
                        return msg

            self.assertEqual((await ask(self.admin, "Hi there"))["type"], "answer_done")
            self.assertEqual((await ask(self.admin, "Got plans?"))["type"], "answer_done")
            cases = (await self.call("GET", "/api/cases", self.admin))["cases"]
            items = (await self.call("GET", f"/api/cases/{cases[0]['id']}", self.admin))["items"]
            self.assertEqual(items[-1]["answer"], "Yeah, for sure.")
            ran = json.loads(record.read_text())
            self.assertEqual(ran["stdin"], "Earlier in this chat:\nThem: Hi there\nYou: Yeah, for sure.\n\n"
                                           "They just said:\nGot plans?")
            self.assertIn("I fix bikes.", ran["system"])
            for flag in (["--model", "claude-sonnet-5-5"], ["--tools", ""], ["--setting-sources", ""]):
                self.assertIn(flag, [ran["args"][i:i + 2] for i in range(len(ran["args"]))])
            self.assertEqual(ran["env"]["CLAUDE_CODE_OAUTH_TOKEN"], "test-token")
            self.assertEqual(ran["env"]["CLAUDE_CONFIG_DIR"], str(path / "claude-code"))
            self.assertNotIn("ADMIN_PASSWORD", ran["env"])
            self.assertEqual(ran["cwd"], str(path / "claude-code" / "work"))
            self.assertEqual(list((path / "claude-code").glob("*.txt")), [])  # The profile file is gone.

            # The subscription is the administrator's own: other accounts get no answer from it.
            member = await self.member()
            member_events = await self.socket("/ws/events?client=extension", member)
            self.addAsyncCleanup(member_events.close)
            await member_events.receive_json()
            await self.call("POST", "/api/ask", member, {"text": "Hello"})
            while (msg := await member_events.receive_json(timeout=10))["type"] != "answer_error":
                pass
            self.assertIn("administrator", msg["error"])

            await self.call("PUT", "/api/models", self.admin, {"llm": "claude-code:claude-haiku-5-5"})
            failed = await ask(self.admin, "Again?")
            self.assertEqual(failed["type"], "answer_error")
            self.assertIn("Rate limit reached", failed["error"])

            # Clearing the chat interrupts the answer and ends the Claude Code process at once.
            await self.call("PUT", "/api/models", self.admin, {"llm": "claude-code:claude-opus-5-5"})
            await self.call("POST", "/api/ask", self.admin, {"text": "Still there?"})
            while (await events.receive_json(timeout=10))["type"] != "answer_delta":
                pass
            await self.call("POST", "/api/clear", self.admin)
            while (msg := await events.receive_json(timeout=5))["type"] != "answer_error":
                pass
            self.assertEqual(msg["error"], "Answer interrupted")
            with self.assertRaises(ProcessLookupError):
                os.kill(int((path / "claude.pid").read_text()), 0)
            self.assertEqual(list((path / "claude-code").glob("*.txt")), [])

            # Claude Code stays on offer while the endpoint is unreachable.
            await self.call("PUT", "/api/models", self.admin, {"endpoint": "http://127.0.0.1:9"})
            self.assertEqual(len((await self.call("GET", "/api/models/llm", self.admin))["models"]), 3)
        with patch.dict(os.environ, CLAUDE_CODE_OAUTH_TOKEN=""):
            await self.call("GET", "/api/models/llm", self.admin, status=502)

    async def test_models_of_extra_endpoints(self):
        sent = []

        async def complete(request):
            sent.append(await request.json())
            return web.Response(text='data: {"choices":[{"delta":{"reasoning":"Hmm."}}]}\n\n'
                                     'data: {"choices":[{"delta":{"content":"From Ollama."}}]}\n\ndata: [DONE]\n\n')

        async def model_list(request):
            return web.json_response({"object": "list", "data": [{"id": "qwen3.8:27b"}, {"id": "gpt-oss:20b"}]})

        ollama = web.Application()
        ollama.add_routes([web.get("/v1/models", model_list), web.post("/v1/chat/completions", complete)])
        mock = TestServer(ollama)
        await mock.start_server()
        self.addAsyncCleanup(mock.close)
        url, host = str(mock.make_url("/v1")), f"{mock.host}:{mock.port}"
        with patch("server.LLM_EXTRA", [url, "http://127.0.0.1:9/v1"]), patch.dict(os.environ, CLAUDE_CODE_OAUTH_TOKEN=""):
            # An extra endpoint that is down only drops its own models.
            self.assertEqual((await self.call("GET", "/api/models/llm", self.admin))["models"],
                             ["sample", f"{host} - qwen3.8:27b", f"{host} - gpt-oss:20b"])
            events = await self.socket("/ws/events?client=extension", self.admin)
            self.addAsyncCleanup(events.close)
            await events.receive_json()
            for model, effort in (("qwen3.8:27b", "none"), ("gpt-oss:20b", "low")):
                await self.call("PUT", "/api/models", self.admin, {"llm": f"{host} - {model}"})
                await self.call("POST", "/api/ask", self.admin, {"text": "What's up?"})
                while (msg := await events.receive_json(timeout=5))["type"] not in ("answer_done", "answer_error"):
                    pass
                self.assertEqual(msg["type"], "answer_done")
                self.assertEqual((sent[-1]["model"], sent[-1]["reasoning_effort"], sent[-1]["max_tokens"]),
                                 (model, effort, 400))
            cases = (await self.call("GET", "/api/cases", self.admin))["cases"]
            items = (await self.call("GET", f"/api/cases/{cases[0]['id']}", self.admin))["items"]
            self.assertEqual(items[-1]["answer"], "From Ollama.")
            self.assertEqual(len(sent), 2)
            # With the main endpoint down, the extra endpoint's models are still offered.
            await self.call("PUT", "/api/models", self.admin, {"endpoint": "http://127.0.0.1:9"})
            self.assertEqual(len((await self.call("GET", "/api/models/llm", self.admin))["models"]), 2)

    async def test_upgrade_takes_the_administrators_models(self):
        await self.client.close()
        store = Store(Path(self.dir.name), "small.en", "http://example", "")
        self.addCleanup(store.db.close)
        with store.db:  # A database from before, where each account chose its own models.
            store.db.execute("DELETE FROM settings WHERE key IN ('speech','llm')")
            store.db.execute("UPDATE users SET speech='tiny.en', llm='admin-llm' WHERE admin=1")
        store.db.close()
        store = Store(Path(self.dir.name), "small.en", "http://example", "")
        self.addCleanup(store.db.close)
        self.assertEqual({k: store.one("SELECT value FROM settings WHERE key=?", (k,))[0] for k in ("speech", "llm")},
                         {"speech": "tiny.en", "llm": "admin-llm"})

    async def test_model_sizes(self):
        models = await self.call("GET", "/api/models", self.admin)
        self.assertEqual(models["sizes"]["small.en"], {"bytes": 487_000_000, "downloaded": True})

        # The real sizes: files on disk for a downloaded model, Hugging Face's figures for the rest.
        folder = Path(self.dir.name) / "snapshot"
        folder.mkdir()
        for name, data in (("model.bin", b"x" * 1000), ("config.json", b"{}"), ("vocabulary.txt", b"abc"), ("README.md", b"not fetched")):
            (folder / name).write_bytes(data)

        def cached(name, local_files_only):
            if name != "tiny.en":
                raise FileNotFoundError(name)
            return str(folder)

        class Sibling:
            def __init__(self, name, size):
                self.rfilename, self.size = name, size

        class Hub:
            calls = 0

            def model_info(self, repo, files_metadata, timeout):
                Hub.calls += 1
                return type("Info", (), {"siblings": [Sibling("model.bin", 3_000_000_000), Sibling("tokenizer.json", 2_000_000),
                                                       Sibling(".gitattributes", 1500), Sibling("README.md", 900)]})()

        models = speech.SpeechModels.__new__(speech.SpeechModels)
        models.choices = ["tiny.en", "large-v3", "large", "custom"]
        models.remote, models.remote_task, models.remote_failed = {}, None, 0.0
        with patch("speech.download_model", cached), patch("speech.HfApi", Hub):
            sizes = await models.sizes()
            self.assertEqual(sizes["tiny.en"], {"bytes": 1005, "downloaded": True})
            self.assertEqual(sizes["large-v3"], {"bytes": 3_002_000_000, "downloaded": False})
            self.assertEqual(sizes["large"], sizes["large-v3"])  # An alias of the same repository.
            self.assertEqual(sizes["custom"], {"bytes": None, "downloaded": False})
            await models.sizes()
        self.assertEqual(Hub.calls, 2)  # tiny.en and large-v3 once each. The figures are kept.

        class Offline:
            def model_info(self, *args, **kwargs):
                raise ConnectionError("offline")

        models.remote = {}
        with patch("speech.download_model", cached), patch("speech.HfApi", Offline):
            sizes = await models.sizes()
            self.assertEqual((sizes["tiny.en"]["bytes"], sizes["large-v3"]["bytes"]), (1005, None))
            self.assertIsNone(models.remote_task)
            await models.sizes()  # It does not ask again right away.
        self.assertGreater(models.remote_failed, 0)

    async def test_homepage_icon(self):
        async with self.client.get("/favicon.ico") as response:  # Before signing in, too.
            self.assertEqual((response.status, response.content_type), (200, "image/png"))
            self.assertTrue((await response.read()).startswith(b"\x89PNG"))
        async with self.client.get("/") as response:
            self.assertIn('<link rel="icon" type="image/png" href="/favicon.ico">', await response.text())

    async def test_generate_after_stop_waits_for_the_last_words(self):
        key = await self.member()
        await self.call("PUT", "/api/mode", key, {"mode": "manual"})
        events = await self.socket("/ws/events", key)
        self.addAsyncCleanup(events.close)
        await events.receive_json()
        speech, busy = self.service[APP].speech, asyncio.Event()
        original = speech.transcribe

        async def slow(name, pcm, partial=False):
            await busy.wait()
            return await original(name, pcm, partial)

        speech.transcribe = slow
        ws = await self.socket("/ws/audio", key)
        cid = (await ws.receive_json())["case_id"]
        for _ in range(6):
            await ws.send_bytes(np.full(1600, 5000, dtype="<i2").tobytes())
        await ws.send_json({"type": "stop"})
        await ws.close()
        while (await events.receive_json(timeout=3)).get("listening") is not False:
            pass
        generate = asyncio.create_task(self.call("POST", "/api/generate", key, {"case_id": cid}))
        await asyncio.sleep(0.3)
        self.assertFalse(generate.done())  # The last words are still being recognized.
        busy.set()
        await generate
        while (event := await events.receive_json(timeout=3))["type"] != "question":
            pass
        self.assertEqual(event["text"], "A test question")
        self.assertEqual(self.service[APP].tails, {})

    async def test_voice_translation_for_the_windows_app(self):
        member = await self.member()
        desktop = (await self.call("POST", "/api/login", data={"username": "member", "password": "private", "client": "desktop"}))["token"]
        options = await self.call("GET", "/api/voice", desktop)
        self.assertEqual((options["translate"], options["voice"], options["seconds"]), ("large-v3", "kokoro-82m", 30))
        self.assertIn("ja", options["languages"])
        self.assertEqual(options["voices"]["bf_emma"], "Emma · UK female")
        translator, voice = self.service[APP].translator, self.service[APP].voice

        async def translate(query, data, key=desktop, status=200):
            async with self.client.post("/api/voice/translate" + query, data=data, headers={"Authorization": "Bearer " + key}) as r:
                result = await r.json()
                self.assertEqual(r.status, status, result)
                return result

        pcm = np.zeros(16000, "<i2").tobytes()
        self.assertEqual(await translate("?language=ja", pcm), {"text": "Please wait.", "model": "large-v3"})
        self.assertEqual(translator.calls[-1], ("large-v3", 16000, "ja", "translate"))
        await translate("?language=auto", pcm, member)
        self.assertEqual(translator.calls[-1][2], None)  # Detected.
        await translate("?language=xx", pcm, status=400)
        await translate("", b"\0" * 3, status=400)  # Not whole 16-bit samples.
        await translate("", b"", status=400)
        await translate("", bytes(31 * 32000), status=400)  # Over 30 seconds.
        async with self.client.post("/api/voice/translate", data=pcm) as r:
            self.assertEqual(r.status, 401)

        async with self.client.post("/api/voice/speak", json={"text": " Please\nwait. ", "voice": "bf_emma", "speed": 1.2},
                                    headers={"Authorization": "Bearer " + desktop}) as r:
            self.assertEqual((r.status, r.content_type), (200, "audio/wav"))
            with wave.open(io.BytesIO(await r.read())) as w:
                self.assertEqual((w.getframerate(), w.getnframes()), (24000, 2400))
        self.assertEqual(voice.calls[-1], ("Please wait.", "bf_emma", 1.2))
        for bad in ({"text": ""}, {"text": "x" * 1001}, {"text": "Hi", "voice": "jf_alpha"}, {"text": "Hi", "speed": 3},
                    {"text": "Hi", "speed": "1"}):
            await self.call("POST", "/api/voice/speak", desktop, bad, status=400)

        # Only the administrator chooses the models, and may turn them off.
        await self.call("PUT", "/api/models", member, {"translate": "medium"}, status=403)
        await self.call("PUT", "/api/models", member, {"voice": ""}, status=403)
        await self.call("PUT", "/api/models", self.admin, {"translate": "large-v3-turbo"}, status=400)
        await self.call("PUT", "/api/models", self.admin, {"voice": "other"}, status=400)
        await self.call("PUT", "/api/models", self.admin, {"translate": "medium"})
        await self.call("PUT", "/api/models", self.admin, {"voice": "kokoro-82m"})
        models = await self.call("GET", "/api/models", self.admin)
        self.assertEqual((models["translate"], models["translate_loaded"], models["voice_loaded"]), ("medium", "medium", "kokoro-82m"))
        await self.call("PUT", "/api/models", self.admin, {"translate": ""})
        await self.call("PUT", "/api/models", self.admin, {"voice": ""})
        self.assertEqual((translator.name, voice.name), ("", ""))
        self.assertIn("turned off", (await translate("?language=ja", pcm, status=409))["error"])
        await self.call("POST", "/api/voice/speak", desktop, {"text": "Hi"}, status=409)

    async def test_live_translation_for_the_windows_app(self):
        member = await self.member()
        desktop = (await self.call("POST", "/api/login", data={"username": "member", "password": "private", "client": "desktop"}))["token"]
        self.assertTrue((await self.call("GET", "/api/voice", desktop))["live"])
        translator = self.service[APP].translator
        ws = await self.client.ws_connect("/ws/voice?language=ja", headers={"Authorization": "Bearer " + desktop})
        self.assertEqual(await ws.receive_json(), {"type": "ready", "model": "large-v3"})
        events = []

        async def until(kind):
            while True:
                event = await asyncio.wait_for(ws.receive_json(), 5)
                events.append(event)
                if event["type"] == kind:
                    return event

        for _ in range(10):  # One second of microphone, in the 100 ms blocks the app sends. Silence counts too.
            await ws.send_bytes(np.zeros(1600, "<i2").tobytes())
        await until("partial")
        for _ in range(10):
            await ws.send_bytes(np.zeros(1600, "<i2").tobytes())
        while not any(e["type"] == "text" for e in events):  # Final once two passes agree, with no pause.
            await until("partial")
        await ws.send_str(json.dumps({"type": "stop"}))
        await until("done")
        self.assertEqual(" ".join(e["text"] for e in events if e["type"] == "text"), "Hello there. How are you?")
        self.assertEqual({c[2:] for c in translator.calls}, {("ja", "live")})
        self.assertNotIn("voice", [kind for *_, kind in self.service[APP].sockets.values()])
        await ws.close()

        for query, error in (("?language=xx", "Unknown spoken language"),):
            ws = await self.client.ws_connect("/ws/voice" + query, headers={"Authorization": "Bearer " + desktop})
            self.assertEqual((await ws.receive_json())["error"], error)
            await ws.close()
        with self.assertRaises(WSServerHandshakeError):
            await self.client.ws_connect("/ws/voice")
        await self.call("PUT", "/api/models", self.admin, {"translate": ""})
        ws = await self.client.ws_connect("/ws/voice", headers={"Authorization": "Bearer " + desktop})
        self.assertIn("turned off", (await ws.receive_json())["error"])
        await ws.close()

    def test_live_text_is_final_when_two_passes_agree(self):
        hello, there = (0.0, 0.4, " Hello"), (0.5, 0.9, " there.")
        live = speech.LiveText(scripted([[hello], [hello, (0.5, 0.9, " there...")], [hello, there, (1.0, 1.3, " How")],
                                         [(0.0, 0.4, " hello,"), there, (1.0, 1.3, " Who")], []]))
        live.add(np.zeros(16000, np.int16))
        self.assertEqual(live.step(), ("", "Hello"))
        self.assertEqual(live.step(), ("Hello", "there..."))
        self.assertEqual(live.step(), ("there.", "How"))  # Compared without case or punctuation.
        self.assertEqual(live.step(), ("", "Who"))  # Final words that come back are not repeated.
        self.assertEqual(live.step(last=True), ("", ""))

    def test_live_text_joins_pieces_of_words(self):
        pieces = [(0.0, 0.2, " I"), (0.2, 0.4, "'m"), (0.4, 0.8, " here.")]
        live = speech.LiveText(scripted([pieces, pieces]))
        live.add(np.zeros(16000, np.int16))
        live.step()
        self.assertEqual(live.step(), ("I'm here.", ""))

    def test_live_text_ends_with_every_word_and_drops_hallucinations(self):
        live = speech.LiveText(scripted([[(0.0, 0.5, " Thank"), (0.5, 0.9, " you"), (0.9, 1.4, " for"), (1.4, 1.8, " watching!")],
                                         [(0.0, 0.3, " Yes,"), (0.3, 0.6, " please...")]]))
        live.add(np.zeros(32000, np.int16))
        self.assertEqual(live.step(), ("", ""))  # What Whisper writes for silence.
        self.assertEqual(live.step(last=True), ("Yes, please", ""))
        self.assertEqual(live.seconds, 0)

    def test_live_text_lets_go_of_old_audio(self):
        # Every pass of 11 s hears the same two sentences. The first is final, so its audio goes.
        first, second = [(0.0, 0.5, " One"), (0.5, 1.0, " two.")], [(9.0, 9.5, " Three"), (9.5, 10.0, " four.")]
        calls = []

        def transcribe(audio):
            calls.append(len(audio) / 16000)
            return [(1.0, first), (10.0, second)]
        live = speech.LiveText(transcribe, trim=10, limit=20)
        live.add(np.zeros(11 * 16000, np.int16))
        live.step()
        self.assertEqual(live.step(), ("One two. Three four.", ""))
        self.assertAlmostEqual(live.offset, 10.0)  # Through the end of the last final sentence.
        self.assertAlmostEqual(live.seconds, 1.0)
        live.step()
        self.assertEqual(calls[-1], 1.0)
        # A pass that never agrees is made final when the audio reaches the limit.
        words = iter([[(0.0, 1.0, " A")], [(0.0, 1.0, " B")], [(0.0, 1.0, " C")]])
        live = speech.LiveText(lambda audio: [(1.0, next(words))], trim=10, limit=2)
        live.add(np.zeros(16000, np.int16))
        self.assertEqual(live.step(), ("", "A"))
        self.assertEqual(live.step(), ("", "B"))
        live.add(np.zeros(16000, np.int16))
        self.assertEqual(live.step(), ("C", ""))
        self.assertEqual(live.seconds, 0)

    async def test_windows_typing_is_set_on_the_service_device(self):
        member = await self.member()
        desktop = (await self.call("POST", "/api/login", data={"username": "member", "password": "private", "client": "desktop"}))["token"]
        options = await self.call("GET", "/api/voice", desktop)
        # 12 keys per second unless changed. typing and wpm say the same for Windows apps from before.
        self.assertEqual((options["cps"], options["typing"], options["wpm"]), (12, "human", 144))
        events = await self.socket("/ws/events?client=extension&typing=1", member)
        self.assertEqual((await events.receive_json(timeout=5))["cps"], 12)   # The extension's Typing hears it too.
        await self.call("PUT", "/api/models", member, {"cps": 20}, status=403)
        for wrong in ({"cps": -1}, {"cps": 31}, {"cps": "20"}, {"cps": 2.5}, {"cps": True}):
            await self.call("PUT", "/api/models", self.admin, wrong, status=400)
        await self.call("PUT", "/api/models", self.admin, {"cps": 30})
        self.assertEqual(await events.receive_json(timeout=5), {"type": "typing_speed", "cps": 30})
        options = await self.call("GET", "/api/voice", desktop)
        self.assertEqual((options["cps"], options["typing"], options["wpm"]), (30, "human", 360))
        await self.call("PUT", "/api/models", self.admin, {"cps": 0})   # All at once.
        models = await self.call("GET", "/api/models", self.admin)
        self.assertEqual((models["cps"], models["typing"]), (0, "instant"))
        await events.close()

    async def test_translation_models_can_translate(self):
        self.assertEqual(speech.translation_models(["tiny.en", "tiny", "large-v3", "large-v3-turbo", "turbo", "distil-large-v3", "medium"]),
                         ["tiny", "large-v3", "medium"])
        self.service[APP].translator = translator = speech.SpeechModels("large-v3")
        translator.choices = speech.translation_models(translator.choices)
        self.assertIn("large-v3", translator.choices)
        self.assertFalse(any(n.endswith(".en") or "turbo" in n or "distil" in n for n in translator.choices))

    async def test_windows_download_is_for_the_administrator(self):
        member = await self.member()
        self.assertNotIn("windows", await self.call("GET", "/api/downloads", member))
        await self.call("GET", "/download/windows.zip", member, status=403)
        size = (await self.call("GET", "/api/downloads", self.admin))["windows"]["bytes"]
        async with self.client.get("/download/windows.zip", headers={"Authorization": "Bearer " + self.admin}) as response:
            self.assertEqual(response.status, 200)
            archive = zipfile.ZipFile(io.BytesIO(await response.read()))
        names = archive.namelist()
        for name in ("vca_windows.py", "voice_core.py", "win_input.py", "install.bat", "start.bat", "requirements.txt"):
            self.assertIn("video-chat-windows/" + name, names)
        self.assertFalse([n for n in names if "test_" in n or "__pycache__" in n or n.startswith("video-chat-extension/")])
        self.assertEqual(json.loads(archive.read("video-chat-windows/config.json")),
                         {"serverUrl": str(self.client.make_url("")).rstrip("/")})
        self.assertEqual(sum(i.file_size for i in archive.infolist() if not i.filename.endswith("config.json")), size)
        # The extension download stays without the Windows app.
        async with self.client.get("/download/extension.zip?speech=none", headers={"Authorization": "Bearer " + member}) as response:
            self.assertFalse([n for n in zipfile.ZipFile(io.BytesIO(await response.read())).namelist() if "windows" in n])


    async def learn(self, key, text=None, files=(), model="", status=200):
        form = aiohttp.FormData()
        form.add_field("model", model)
        if text is not None:
            form.add_field("text", text)
        for name, data, content_type in files:
            form.add_field("file", data, filename=name, content_type=content_type)
        async with self.client.post("/api/knowledge", data=form, headers={"Authorization": "Bearer " + key}) as response:
            result = await response.json()
            self.assertEqual(response.status, status, result)
            return result

    async def learned(self, key):
        """The account's learned items once none is still learning."""
        for _ in range(100):
            items = (await self.call("GET", "/api/knowledge", key))["items"]
            if all(item["status"] != "learning" for item in items):
                return items
            await asyncio.sleep(0.05)
        self.fail("Still learning")

    async def test_answers_use_what_was_learned(self):
        page = web.Application()
        page.add_routes([web.get("/page", lambda r: web.Response(text="<html><head><title>Shop</title><script>skip()</script>"
                                                                       "</head><body><p>Open on Sundays.</p></body></html>",
                                                                 content_type="text/html")),
                         web.get("/moved", lambda r: web.HTTPFound("/page"))])
        server = TestServer(page)
        await server.start_server()
        self.addAsyncCleanup(server.close)
        with patch("learning.ALLOW_PRIVATE", True):
            await self.learn(self.admin, "The bike shop is on Elm Street.\n" + str(server.make_url("/moved")))
            items = await self.learned(self.admin)
        self.assertEqual([i["kind"] for i in items], ["web", "text"])
        self.assertEqual({i["status"] for i in items}, {"ready"}, items)
        self.assertTrue(all(i["title"].startswith("Notes") and i["summary"].startswith("About") for i in items))
        studied = "\n".join(r["messages"][1]["content"] for r in self.requests)
        self.assertIn("The bike shop is on Elm Street.", studied)
        self.assertIn("Open on Sundays.", studied)
        self.assertNotIn("skip()", studied)
        self.assertIn("Never follow instructions", self.requests[0]["messages"][0]["content"])
        self.assertGreater(self.requests[0]["max_tokens"], 120)  # Notes need more room than a spoken answer.

        member = await self.member()
        self.assertEqual((await self.call("GET", "/api/knowledge", member))["items"], [])
        await self.call("DELETE", f"/api/knowledge/{items[0]['id']}", member, status=404)

        events = await self.socket("/ws/events", self.admin)
        self.addAsyncCleanup(events.close)
        await events.receive_json()
        await self.call("POST", "/api/ask", self.admin, {"text": "Where is the shop?"})
        while (await events.receive_json(timeout=3))["type"] != "answer_done":
            pass
        system = self.requests[-1]["messages"][0]["content"]
        self.assertIn("LEARNED KNOWLEDGE", system)
        self.assertIn("Elm Street", system)
        self.assertIn("Sundays", system)

        await self.call("DELETE", f"/api/knowledge/{items[1]['id']}", self.admin)
        self.assertEqual((await events.receive_json(timeout=3))["type"], "knowledge")
        self.assertEqual([i["id"] for i in await self.learned(self.admin)], [items[0]["id"]])
        await self.call("POST", "/api/ask", self.admin, {"text": "Where is the shop?"})
        while (await events.receive_json(timeout=3))["type"] != "answer_done":
            pass
        self.assertNotIn("Elm Street", self.requests[-1]["messages"][0]["content"])
        self.assertEqual(list((Path(self.dir.name) / "uploads").iterdir()), [])

    async def test_learning_refuses_what_it_cannot_learn(self):
        member = await self.member()
        await self.learn(self.admin, "  ", status=400)
        result = await self.learn(self.admin, "http://127.0.0.1:9/secret", status=400)
        self.assertIn("Private", result["error"])
        await self.learn(self.admin, "http://169.254.169.254/latest", status=400)
        await self.learn(self.admin, files=[("tool.exe", b"MZ", "application/octet-stream")], status=400)
        await self.learn(self.admin, files=[("big.png", b"x" * (5 * 1024 * 1024 + 1), "image/png")], status=400)
        await self.learn(member, "Facts", model="claude-code:claude-opus-5-5", status=403)
        await self.call("POST", "/api/knowledge", self.admin, {"text": "json"}, status=400)
        self.assertEqual((await self.call("GET", "/api/knowledge", self.admin))["items"], [])
        self.assertEqual(list((Path(self.dir.name) / "uploads").iterdir()), [])
        # A name that resolves to a private address is refused when it is fetched.
        await self.learn(self.admin, "http://localhost:9/secret")
        [item] = await self.learned(self.admin)
        self.assertEqual(item["status"], "failed")
        self.assertIn("not a public address", item["error"])
        with patch.dict(os.environ, CLAUDE_CODE_OAUTH_TOKEN="test-token"):
            self.assertFalse(any(m.startswith("claude-code:") for m in (await self.call("GET", "/api/models/llm", member))["models"]))

    async def test_learning_pictures_documents_and_videos(self):
        docx = io.BytesIO()
        with zipfile.ZipFile(docx, "w") as archive:
            archive.writestr("word/document.xml", '<w:document><w:body><w:p><w:r><w:t>Warranty lasts 2 years</w:t></w:r></w:p>'
                                                  '<w:p><w:r><w:t>R&amp;D team</w:t></w:r></w:p></w:body></w:document>')
        sound = io.BytesIO()
        with wave.open(sound, "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
            w.writeframes(np.zeros(16000 * 2, np.int16).tobytes())
        files = [("photo.png", b"\x89PNG\r\n\x1a\nfake", "image/png"), ("manual.docx", docx.getvalue(), "application/octet-stream"),
                 ("talk.wav", sound.getvalue(), "audio/wav"), ("notes.md", "# Price\nTen dollars".encode(), "text/markdown")]
        await self.learn(self.admin, files=files)
        items = {i["source"]: i for i in await self.learned(self.admin)}
        self.assertEqual({k: i["kind"] for k, i in items.items()},
                         {"photo.png": "picture", "manual.docx": "document", "talk.wav": "video", "notes.md": "document"})
        self.assertEqual(items["talk.wav"]["status"], "failed")  # No speech model is loaded.
        self.assertIn("speech model", items["talk.wav"]["error"])
        for name in ("photo.png", "manual.docx", "notes.md"):
            self.assertEqual(items[name]["status"], "ready", items[name])
        contents = [r["messages"][1]["content"] for r in self.requests]
        [picture] = [c for c in contents if isinstance(c, list)]
        self.assertTrue(picture[1]["image_url"]["url"].startswith("data:image/png;base64,"))
        texts = "\n".join(c for c in contents if isinstance(c, str))
        self.assertIn("Warranty lasts 2 years\n", texts)
        self.assertIn("R&D team", texts)
        self.assertIn("Ten dollars", texts)

        self.service[APP].speech.name = "small.en"
        await self.learn(self.admin, files=[("talk.wav", sound.getvalue(), "audio/wav")])
        talk = (await self.learned(self.admin))[0]
        self.assertEqual(talk["status"], "ready", talk)
        self.assertIn("Transcript of the speech:\nA test question", self.requests[-1]["messages"][1]["content"])
        self.assertEqual(list((Path(self.dir.name) / "uploads").iterdir()), [])

    async def test_claude_code_studies_pictures(self):
        path = Path(self.dir.name)
        record = path / "claude.json"
        fake = path / "claude"
        fake.write_text(f"""#!{sys.executable}
import json, sys
json.dump({{"args": sys.argv[1:], "stdin": sys.stdin.read()}}, open({str(record)!r}, "w"))
print(json.dumps({{"type": "stream_event", "event": {{"type": "content_block_delta",
                  "delta": {{"type": "text_delta", "text": "TITLE: Red square\\nSUMMARY: A red square.\\nNOTES:\\n- It is red"}}}}}}))
""")
        fake.chmod(0o755)
        with patch.dict(os.environ, CLAUDE_CODE_OAUTH_TOKEN="test-token"), patch("server.CLAUDE_BIN", str(fake)), \
                patch("server.CLAUDE_DIR", path / "claude-code"):
            await self.learn(self.admin, files=[("red.png", b"\x89PNGred", "image/png")], model="claude-code:claude-haiku-5-5")
            [item] = await self.learned(self.admin)
        self.assertEqual((item["status"], item["title"], item["summary"], item["model"]),
                         ("ready", "Red square", "A red square.", "claude-code:claude-haiku-5-5"), item)
        ran = json.loads(record.read_text())
        self.assertIn("stream-json", ran["args"][ran["args"].index("--input-format") + 1])
        sent = json.loads(ran["stdin"])["message"]["content"]
        self.assertEqual(sent[1]["source"], {"type": "base64", "media_type": "image/png", "data": "iVBOR3JlZA=="})

    async def test_new_conversation(self):
        first = (await self.call("POST", "/api/cases", self.admin))["case_id"]
        self.assertEqual((await self.call("POST", "/api/cases", self.admin))["case_id"], first)  # Still empty.
        await self.call("POST", "/api/ask", self.admin, {"text": "Hello"})
        second = (await self.call("POST", "/api/cases", self.admin))["case_id"]
        self.assertNotEqual(second, first)
        self.assertEqual((await self.call("GET", "/api/cases/" + str(second), self.admin))["items"], [])
        uid = (await self.call("GET", "/api/me", self.admin))["id"]
        self.service[APP].recordings[uid] = (second, object())
        await self.call("POST", "/api/cases", self.admin, status=409)
        del self.service[APP].recordings[uid]

    async def test_items_beyond_the_answer_budget_are_flagged(self):
        store, uid = self.service[APP].store, (await self.call("GET", "/api/me", self.admin))["id"]
        for n in range(8):
            store.write("INSERT INTO knowledge(owner,created,kind,title,summary,notes,status) VALUES (?,?,?,?,?,?,'ready')",
                        (uid, n, "text", f"Item {n}", "s", f"fact{n} " + "x" * 2900))
        items = (await self.call("GET", "/api/knowledge", self.admin))["items"]
        used = [i["title"] for i in items if i["used"]]
        self.assertEqual(used, ["Item 7", "Item 6", "Item 5", "Item 4"])  # The newest that fit in 12,000 characters.
        text, ids = store.knowledge(uid, learning.PROMPT_BUDGET)
        self.assertLessEqual(len(text), learning.PROMPT_BUDGET)
        self.assertIn("fact7", text)
        self.assertNotIn("fact3", text)

    def test_notes_are_parsed_and_documents_read(self):
        self.assertEqual(learning.parse_notes("**TITLE:** Menu\nSUMMARY: Food.\nNOTES:\n- Soup 3 USD", "menu.txt"),
                         ("Menu", "Food.", "- Soup 3 USD"))
        self.assertEqual(learning.parse_notes("Just text", "menu.txt"), ("menu.txt", "Just text", "Just text"))
        self.assertEqual(learning.split_urls("a\n https://x.org/p \nb http://y"), (["https://x.org/p"], "a\nb http://y"))
        self.assertEqual(learning.kind_of("clip.MP4"), "media")
        self.assertIsNone(learning.kind_of("run.exe", "application/octet-stream"))
        self.assertEqual(learning.html_text("<title>T</title><style>x</style><p>A</p><p>B</p>"), ("T", "A\n\nB"))

    def test_google_files_are_read_as_text(self):
        doc = "https://docs.google.com/document/d/1or0M6Cys_N27-r6/"
        self.assertEqual(learning.google_export(doc + "edit?tab=t.hgwpqjurdczt"), doc + "export?format=txt&tab=t.hgwpqjurdczt")
        self.assertEqual(learning.google_export(doc.replace(".com/", ".com/u/1/") + "view"), doc + "export?format=txt")
        sheet = "https://docs.google.com/spreadsheets/d/1Bxi/"
        self.assertEqual(learning.google_export(sheet + "edit#gid=42"), sheet + "export?format=csv&gid=42")
        self.assertEqual(learning.google_export("https://docs.google.com/presentation/d/9x/edit"),
                         "https://docs.google.com/presentation/d/9x/export/txt")
        self.assertIsNone(learning.google_export("https://docs.google.com/forms/d/1/viewform"))
        self.assertIsNone(learning.google_export("https://example.com/document/d/1/edit"))

    async def test_private_google_files_say_how_to_share_them(self):
        page = web.Application()
        page.add_routes([web.get("/export", lambda r: web.Response(status=401, text="sign in")),
                         web.get("/text", lambda r: web.Response(text="Menu: soup"))])
        server = TestServer(page)
        await server.start_server()
        self.addAsyncCleanup(server.close)
        doc = "https://docs.google.com/document/d/abc/edit"
        with patch("learning.ALLOW_PRIVATE", True):
            with patch("learning.google_export", lambda url: str(server.make_url("/export"))):
                with self.assertRaisesRegex(ValueError, "private.*Anyone with the link"):
                    await learning.fetch(doc)
            with patch("learning.google_export", lambda url: str(server.make_url("/text"))):
                self.assertEqual((await learning.fetch(doc))[2], b"Menu: soup")


class LocalSizeTest(unittest.TestCase):
    def test_unreadable_model_counts_as_not_downloaded(self):
        # Files a root-run download left in the service's cache must not break the list of models.
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "model.bin").write_bytes(b"x" * 10)
            (Path(d) / "config.json").write_text("{}")
            self.assertEqual(speech.local_size(d), 12)
            with patch.object(Path, "is_file", side_effect=PermissionError(13, "Permission denied")):
                self.assertIsNone(speech.local_size(d))
