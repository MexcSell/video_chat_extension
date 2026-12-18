"""Run from server with .venv/bin/python -m unittest test_server."""
import asyncio
import io
import json
import os
import secrets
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
from server import APP, digest, inserted_answer, looks_like_code, make_app
from storage import Store, password_hash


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
        self.enterContext(patch("server.LLM_EXTRA", []))
        self.enterContext(patch.dict(os.environ, ANTHROPIC_API_KEY="", CLAUDE_CODE_OAUTH_TOKEN=""))
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        path = Path(self.dir.name)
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
        self.passwords = {self.admin: "test-admin"}   # session token -> its account password, for capture()
        await self.call("PUT", "/api/models", self.admin, {"endpoint": str(mock.make_url("")).rstrip("/")})

    async def call(self, method, path, key=None, data=None, status=200):
        headers = {"Authorization": "Bearer " + key} if key else {}
        if path in ("/api/login", "/api/signup") and isinstance(data, dict) and "device" not in data:
            data = dict(data, device=self.device_of(data.get("username", "")))   # Each account's usual computer.
        async with self.client.request(method, path, json=data, headers=headers) as response:
            result = await response.json()
            self.assertEqual(response.status, status, result)
            return result

    @staticmethod
    def device_of(username):
        """The device a test account signs up and signs in from, unless a test names another."""
        return f"dev-{username}-0000000000000000"

    def trust(self, uid, device):
        """Approve a device for an account directly (operators have no sign-up to bring one)."""
        return self.service[APP].store.add_device(uid, device, "test device")

    async def uid(self, username):
        return next(u["id"] for u in (await self.call("GET", "/api/admin/users", self.admin))["users"] if u["username"] == username)

    async def asks(self, uid):
        return next(u for u in (await self.call("GET", "/api/admin/users", self.admin))["users"] if u["id"] == uid)["sign_ins"]

    async def member(self, username="member", password="private"):
        credentials = {"username": username, "password": password, "client": "extension"}
        await self.call("POST", "/api/signup", data=credentials, status=201)
        await self.call("POST", "/api/login", data=credentials, status=403)
        users = (await self.call("GET", "/api/admin/users", self.admin))["users"]
        uid = next(u["id"] for u in users if u["username"] == username)
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"status": "approved"})
        token = (await self.call("POST", "/api/login", data=credentials))["token"]
        self.passwords[token] = password
        return token

    async def socket(self, path, token):
        return await self.client.ws_connect(path, protocols=["vca", "session." + token])

    async def capture(self, path, token, password=None):
        """Open a capture socket (/ws/audio, /ws/text) the way Start support does: the account password first."""
        ws = await self.socket(path, token)
        await ws.send_json({"type": "confirm", "password": password or self.passwords[token]})
        self.assertEqual((await ws.receive_json(timeout=5))["type"], "confirmed")
        return ws

    async def refused(self, path, token, first):
        """Open a capture socket, send `first` (or nothing) and return the close reason."""
        ws = await self.socket(path, token)
        if first is not None:
            await (ws.send_json(first) if isinstance(first, dict) else ws.send_bytes(first))
        msg = await ws.receive(timeout=15)
        while msg.type == aiohttp.WSMsgType.TEXT:   # an error event may come before the close
            msg = await ws.receive(timeout=15)
        self.assertEqual(msg.type, aiohttp.WSMsgType.CLOSE)
        self.assertEqual(ws.close_code, 1008)
        return msg.extra

    async def test_records_endpoint_gone(self):
        member = await self.member()
        uid = await self.uid("member")
        for token, method, path in ((member, "POST", "/api/records"), (member, "GET", "/api/records"),
                                    (member, "DELETE", "/api/records/1"),
                                    (self.admin, "GET", f"/api/admin/users/{uid}/records")):
            async with self.client.request(method, path, json={"records": [{"kind": "keyboard", "content": "x"}]},
                                           headers={"Authorization": "Bearer " + token}) as r:
                self.assertEqual(r.status, 404, (method, path))

    async def test_admin_user_has_no_record_input(self):
        member = await self.member()
        for user in (await self.call("GET", "/api/admin/users", self.admin))["users"]:
            self.assertNotIn("record_input", user)
        self.assertNotIn("record_input", await self.call("GET", "/api/me", member))
        events = await self.socket("/ws/events?client=extension", member)
        self.addAsyncCleanup(events.close)
        self.assertNotIn("record_input", await events.receive_json())

    async def test_set_record_input_gone(self):
        member = await self.member()
        uid = await self.uid("member")
        events = await self.socket("/ws/events?client=extension", member)
        self.addAsyncCleanup(events.close)
        await events.receive_json()
        # The administrator's update path no longer knows the field: it is refused and nothing is sent.
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"record_input": False}, status=400)
        with self.assertRaises(asyncio.TimeoutError):
            await events.receive_json(timeout=0.3)
        import server
        self.assertFalse(hasattr(server, "set_record_input"))

    async def test_boots_on_legacy_db(self):
        # The live database's shape: a records table and a users.record_input column left by older versions.
        import sqlite3
        legacy = Path(self.dir.name) / "legacy"
        legacy.mkdir()
        db = sqlite3.connect(legacy / "assistant.sqlite3")
        db.executescript("""
            CREATE TABLE users (
                id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                verifier TEXT NOT NULL, admin INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'pending', profile TEXT NOT NULL DEFAULT '',
                mode TEXT NOT NULL DEFAULT 'current', speech TEXT NOT NULL, llm TEXT NOT NULL,
                record_input INTEGER NOT NULL DEFAULT 1
            );
            CREATE TABLE cases (
                id INTEGER PRIMARY KEY AUTOINCREMENT, owner INTEGER NOT NULL REFERENCES users(id),
                created REAL NOT NULL, title TEXT NOT NULL DEFAULT '', draft TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE records (
                id INTEGER PRIMARY KEY AUTOINCREMENT, case_id INTEGER NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
                kind TEXT NOT NULL, content TEXT NOT NULL, context TEXT NOT NULL DEFAULT '',
                tag TEXT NOT NULL DEFAULT '', t REAL NOT NULL
            );
            INSERT INTO users(id,username,verifier,speech,llm,status) VALUES (7,'old','',  's','m','approved');
            INSERT INTO cases(id,owner,created) VALUES (1,7,1.0);
            INSERT INTO records(case_id,kind,content,t) VALUES (1,'keyboard','left over',1.0);
        """)
        db.commit()
        db.close()
        with patch.dict(os.environ, ADMIN_PASSWORD="legacy-admin"):
            service = make_app(legacy)
        self.addCleanup(service[APP].store.db.close)
        client = TestClient(TestServer(service))
        await client.start_server()
        self.addAsyncCleanup(client.close)
        async with client.post("/api/login", json={"username": "admin", "password": "legacy-admin", "client": "extension",
                                                   "device": self.device_of("admin")}) as r:
            self.assertEqual(r.status, 200, await r.text())
            token = (await r.json())["token"]
        async with client.get("/api/admin/users", headers={"Authorization": "Bearer " + token}) as r:
            self.assertEqual(r.status, 200)
            users = (await r.json())["users"]
        self.assertIn("old", [u["username"] for u in users])
        self.assertTrue(all("record_input" not in u for u in users))
        # The old data stays on disk, inert: nothing created or dropped it.
        self.assertEqual(service[APP].store.one("SELECT COUNT(*) n FROM records")["n"], 1)

    async def test_start_support_capture_still_works(self):
        key = await self.member()
        await self.call("PUT", "/api/models", self.admin, {"speech": ""})
        events = await self.socket("/ws/events?client=extension", key)
        self.addAsyncCleanup(events.close)
        await events.receive_json()

        async def wait(kind):
            while True:
                msg = await events.receive_json(timeout=3)
                if msg["type"] == kind:
                    return msg

        ws = await self.capture("/ws/text", key)
        cid = (await ws.receive_json())["case_id"]
        self.assertTrue((await wait("recording"))["listening"])
        self.assertTrue((await self.call("GET", f"/api/cases/{cid}", key))["listening"])
        self.assertEqual((await self.call("GET", "/api/cases", key))["recording"], cid)
        self.assertIn(cid, self.service[APP].recordings[await self.uid("member")][:1])
        await self.call("DELETE", f"/api/cases/{cid}", key, status=409)   # Being captured now.
        await ws.send_json({"type": "final", "text": "A question?", "boundary": True})
        self.assertEqual((await wait("question"))["case_id"], cid)
        await wait("answer_done")
        await ws.close()
        self.assertFalse((await wait("recording"))["listening"])
        self.assertFalse((await self.call("GET", f"/api/cases/{cid}", key))["listening"])
        self.assertIsNone((await self.call("GET", "/api/cases", key))["recording"])

    async def test_an_earlier_case_is_opened_and_support_continues_it(self):
        """Picking an earlier case in the list opens it for the account: every window shows it, questions go to it, and
        the next Start support continues it, with its earlier questions and answers before the new ones. New starts
        a fresh case and opens it the same way. Start support never makes a new case while one is open: it goes on in
        the case on screen every time. A case made long ago does not roll into a new one: the 6 hours count from Start
        support."""
        app = self.service[APP]
        key = await self.member()
        uid = await self.uid("member")
        first = (await self.call("POST", "/api/ask", key, {"text": "First?"}))["case_id"]
        app.store.write("UPDATE cases SET created=? WHERE id=?", (time.time() - 7 * 3600, first))
        await self.call("POST", "/api/cases", key, {})
        newest = (await self.call("POST", "/api/ask", key, {"text": "Elsewhere?"}))["case_id"]
        self.assertNotEqual(first, newest)
        while app.answers:
            await asyncio.sleep(0.01)
        listed = await self.call("GET", "/api/cases", key)
        self.assertEqual((listed["open"], listed["continues"]), (newest, newest), "New opened its case; Ask went to it")

        events = await self.socket("/ws/events", key)
        self.assertEqual((await events.receive_json(timeout=5))["case_id"], newest)
        await self.call("POST", f"/api/cases/{first}/open", key)
        opened = await events.receive_json(timeout=5)
        self.assertEqual((opened["type"], opened["case_id"], [t["question"] for t in opened["items"]]),
                         ("state", first, ["First?"]), "every window shows the case picked")
        listed = await self.call("GET", "/api/cases", key)
        self.assertEqual((listed["open"], listed["continues"]), (first, first))
        again = await self.socket("/ws/events", key)
        self.assertEqual((await again.receive_json(timeout=5))["case_id"], first, "a window that connects shows it too")
        await again.close()
        other = await self.member("other")
        await self.call("POST", f"/api/cases/{first}/open", other, status=404)
        await self.call("POST", f"/api/cases/{first}/open?as={uid}", self.admin, status=403)

        prompts = []
        real = app.model_stream

        def model_stream(user, model, messages, notes=False):
            prompts.append([m["content"] for m in messages[1:]])
            return real(user, model, messages, notes)
        with patch.object(app, "model_stream", model_stream):
            ws = await self.capture("/ws/text", key)
            self.assertEqual((await ws.receive_json())["case_id"], first, "Start support continues the case picked")
            self.assertEqual((await self.call("GET", "/api/cases", key))["recording"], first)
            await self.call("POST", f"/api/cases/{newest}/open", key, status=409)   # Not while support runs in another.
            await ws.send_json({"type": "final", "text": "Second?", "boundary": True})
            while (msg := await events.receive_json(timeout=5))["type"] != "answer_done":
                self.assertNotEqual(msg.get("case_id"), newest)
            await ws.close()
        items = (await self.call("GET", f"/api/cases/{first}", key))["items"]
        self.assertEqual([t["question"] for t in items], ["First?", "Second?"], "no roll into a new case")
        self.assertEqual(prompts[-1][:3], ["First?", "An answer.", "Second?"], "the earlier turns come first")
        await self.call("POST", "/api/ask", key, {"text": "Third?"})
        self.assertEqual(len((await self.call("GET", f"/api/cases/{first}", key))["items"]), 3, "Ask goes to it too")

        fresh = (await self.call("POST", "/api/cases", key, {}))["case_id"]
        self.assertNotIn(fresh, (first, newest))
        listed = await self.call("GET", "/api/cases", key)
        self.assertEqual((listed["open"], listed["continues"]), (fresh, fresh), "New: a fresh case, opened")
        for _ in range(2):   # Every Start support, not only the first.
            ws = await self.capture("/ws/text", key)
            self.assertEqual((await ws.receive_json())["case_id"], fresh, "Start support goes on in the case New made")
            await ws.close()
            while (await self.call("GET", "/api/cases", key))["recording"] is not None:
                await asyncio.sleep(0.01)
            self.assertEqual((await self.call("GET", "/api/cases", key))["continues"], fresh)
        self.assertEqual(len((await self.call("GET", "/api/cases", key))["cases"]), 3, "no new case made by Start support")

        # The Windows app names the case on its screen: Start support continues it, and it opens in every window.
        ws = await self.capture(f"/ws/text?case_id={first}", key)
        self.assertEqual((await ws.receive_json())["case_id"], first, "the case named is continued")
        while (msg := await events.receive_json(timeout=5))["type"] != "state" or msg["case_id"] != first:
            pass
        self.assertEqual([t["question"] for t in msg["items"]], ["First?", "Second?", "Third?"], "every window shows it")
        await ws.close()
        while (await self.call("GET", "/api/cases", key))["recording"] is not None:
            await asyncio.sleep(0.01)
        listed = await self.call("GET", "/api/cases", key)
        self.assertEqual((listed["open"], listed["continues"]), (first, first), "still open after support stops")

        await self.call("DELETE", f"/api/cases/{first}", key)
        listed = await self.call("GET", "/api/cases", key)
        self.assertEqual((listed["open"], listed["continues"]), (fresh, fresh), "the case open is deleted: the newest")
        await events.close()

    async def test_start_support_makes_a_case_only_when_there_is_none(self):
        key = await self.member()
        ws = await self.capture("/ws/text", key)
        cid = (await ws.receive_json())["case_id"]
        await ws.close()
        while (await self.call("GET", "/api/cases", key))["recording"] is not None:
            await asyncio.sleep(0.01)
        listed = await self.call("GET", "/api/cases", key)
        self.assertEqual(([c["id"] for c in listed["cases"]], listed["continues"]), ([cid], cid))
        ws = await self.capture("/ws/text", key)
        self.assertEqual((await ws.receive_json())["case_id"], cid, "the empty case is continued, not left behind")
        await ws.close()

    async def test_delete_case_still_works(self):
        key = await self.member()
        uid = await self.uid("member")
        await self.call("POST", "/api/ask", key, {"text": "First"})
        cases = (await self.call("GET", "/api/cases", key))["cases"]
        self.assertTrue(cases)
        self.assertTrue(all("records" not in c for c in cases))   # The list no longer counts recorded input.
        cid = cases[0]["id"]
        self.assertNotIn("records", await self.call("GET", f"/api/cases/{cid}", key))
        self.assertNotIn("records", await self.call("GET", f"/api/admin/users/{uid}/cases/{cid}", self.admin))
        await self.call("DELETE", f"/api/cases/{cid}", key)
        await self.call("GET", f"/api/cases/{cid}", key, status=404)
        await self.call("POST", "/api/ask", key, {"text": "Second"})
        cid = (await self.call("GET", "/api/cases", key))["cases"][0]["id"]
        await self.call("DELETE", f"/api/admin/users/{uid}/cases/{cid}", self.admin)
        self.assertEqual((await self.call("GET", "/api/cases", key))["cases"], [])

    async def test_admin_renames_an_operator_and_label_is_validated(self):
        # An operator's display name lives in users.label, changed through the same label path as before.
        store = self.service[APP].store
        op = store.add_operator("Anna")
        for bad in ("", "x" * 65, 7, None):
            await self.call("PUT", f"/api/admin/users/{op['id']}", self.admin, {"label": bad}, status=400)
        await self.call("PUT", "/api/admin/users/99999", self.admin, {"label": "Nope"}, status=404)
        me = await self.call("GET", "/api/me", self.admin)
        await self.call("PUT", f"/api/admin/users/{me['id']}", self.admin, {"label": "Nope"}, status=404)
        await self.call("PUT", f"/api/admin/users/{op['id']}", self.admin, {"label": "Reception PC"})
        self.assertEqual(store.one("SELECT label FROM users WHERE id=?", (op["id"],))["label"], "Reception PC")

    async def test_admin_row_cannot_be_deleted(self):
        me = await self.call("GET", "/api/me", self.admin)   # the admin's own id
        await self.call("DELETE", f"/api/admin/users/{me['id']}", self.admin, status=409)

    async def test_delete_removes_a_legacy_account_too(self):
        # Deletion is no longer limited to devices: any non-admin account can be removed.
        member = await self.member()
        uid = next(u["id"] for u in (await self.call("GET", "/api/admin/users", self.admin))["users"]
                   if u["username"] == "member")
        await self.call("DELETE", f"/api/admin/users/{uid}", self.admin)
        self.assertFalse([u for u in (await self.call("GET", "/api/admin/users", self.admin))["users"] if u["id"] == uid])
        await self.call("GET", "/api/me", member, status=401)

    async def test_operator_login_with_token(self):
        op = self.service[APP].store.add_operator("Anna")
        self.trust(op["id"], self.device_of(op["username"]))   # The operator's computer is approved.
        self.assertTrue(op["username"].startswith("op_"))
        auth = await self.call("POST", "/api/login",
                               data={"username": op["username"], "password": op["token"], "client": "extension"})
        me = await self.call("GET", "/api/me", auth["token"])
        self.assertEqual(me["status"], "approved")

    async def test_duplicate_operator_name_refused(self):
        store = self.service[APP].store
        store.add_operator("Anna")
        with self.assertRaises(ValueError):
            store.add_operator("anna")
        self.assertEqual(store.one("SELECT COUNT(*) n FROM users WHERE operator=1")["n"], 1)

    async def test_login_refuses_empty_verifier(self):
        store = self.service[APP].store
        store.write("INSERT INTO users(username,verifier,status,speech,llm) VALUES (?,?,?,?,?)",
                    ("blank", "", "approved", "small.en", "m"))
        # An empty password is already a 400 at validation, so use a real one. The guard must refuse the row
        # without ever hashing against the empty verifier (whose salt would be empty).
        with patch("server.password_hash") as hashed:
            res = await self.call("POST", "/api/login",
                                  data={"username": "blank", "password": "x", "client": "extension"}, status=401)
        hashed.assert_not_called()
        self.assertNotIn("token", res)

    def seed_device(self, store, device_id="0a1b2c3d-0000-4000-8000-000000000001"):
        """A row left from the removed device sign-in: a device_id, no password, approved, with a live session, a case
        and a learned source. Returns (user id, session token)."""
        uid = store.write("INSERT INTO users(username,verifier,status,speech,llm,device_id,device_info,label) "
                          "VALUES (?,?,?,?,?,?,?,?)",
                          (device_id, "", "approved", "small.en", "m", device_id, "Chrome on Windows", "Chrome on Windows")).lastrowid
        token = secrets.token_urlsafe(32)
        store.write("INSERT INTO sessions(digest,owner,expires) VALUES (?,?,?)", (digest(token), uid, time.time() + 3600))
        case = store.write("INSERT INTO cases(owner,created) VALUES (?,?)", (uid, time.time())).lastrowid
        store.write("INSERT INTO knowledge(owner,created,kind) VALUES (?,?,?)", (uid, time.time(), "text"))
        return uid, token

    async def test_startup_ends_leftover_device_sessions_and_keeps_their_data(self):
        store = self.service[APP].store
        uid, token = self.seed_device(store)
        op = store.add_operator("Anna")
        op_session = secrets.token_urlsafe(32)
        store.write("INSERT INTO sessions(digest,owner,expires) VALUES (?,?,?)", (digest(op_session), op["id"], time.time() + 3600))
        member = await self.member()   # a human account with a live session, which must survive the start
        # A restart: a new Store on the same database file runs the start-up work again.
        restarted = Store(Path(self.dir.name), "small.en", "http://example", "")
        self.assertEqual(restarted.one("SELECT COUNT(*) n FROM sessions WHERE owner=?", (uid,))["n"], 0)
        self.assertEqual(restarted.one("SELECT COUNT(*) n FROM sessions WHERE owner=?", (op["id"],))["n"], 1, "operators keep theirs")
        # Nothing is deleted: the row, its case, and its knowledge are all still there.
        self.assertTrue(restarted.one("SELECT 1 FROM users WHERE id=?", (uid,)))
        self.assertEqual(restarted.one("SELECT COUNT(*) n FROM cases WHERE owner=?", (uid,))["n"], 1)
        self.assertEqual(restarted.one("SELECT COUNT(*) n FROM knowledge WHERE owner=?", (uid,))["n"], 1)
        await self.call("GET", "/api/me", token, status=401)
        await self.call("GET", "/api/me", member)
        await self.call("GET", "/api/me", op_session)

    async def test_leftover_device_account_cannot_sign_in_and_admin_can_delete_it(self):
        store = self.service[APP].store
        uid, token = self.seed_device(store)
        device_id = store.one("SELECT username FROM users WHERE id=?", (uid,))["username"]
        # Its row is listed for the administrator, as a non-admin account.
        row = next(u for u in (await self.call("GET", "/api/admin/users", self.admin))["users"] if u["id"] == uid)
        self.assertEqual((row["device_id"], row["operator"], row["admin"]), (device_id, False, 0))
        # No empty password signs in (the empty verifier is refused without hashing) ...
        credentials = {"username": device_id, "password": "x", "client": "extension"}
        await self.call("POST", "/api/login", data=credentials, status=401)
        # ... and neither does one the administrator sets through Reset password: the account is refused by what it is.
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"password": "now-has-a-password"})
        await self.call("POST", "/api/login", data={**credentials, "password": "now-has-a-password"}, status=401)
        # A session that somehow exists for it authenticates nothing.
        store.write("INSERT INTO sessions(digest,owner,expires) VALUES (?,?,?)", (digest(token), uid, time.time() + 3600))
        await self.call("GET", "/api/me", token, status=401)
        # The administrator deletes it from the console's Delete: the row and its data go.
        await self.call("DELETE", f"/api/admin/users/{uid}", self.admin)
        self.assertIsNone(store.one("SELECT 1 FROM users WHERE id=?", (uid,)))
        self.assertEqual(store.one("SELECT COUNT(*) n FROM cases WHERE owner=?", (uid,))["n"], 0)
        self.assertEqual(store.one("SELECT COUNT(*) n FROM knowledge WHERE owner=?", (uid,))["n"], 0)

    async def test_rotate_invalidates_old_token(self):
        store = self.service[APP].store
        op = store.add_operator("Anna")
        self.trust(op["id"], self.device_of(op["username"]))   # The operator's computer is approved.
        body = {"username": op["username"], "password": op["token"], "client": "extension"}
        await self.call("POST", "/api/login", data=body)
        new = store.rotate_operator(op["id"])
        self.assertNotEqual(new, op["token"])
        await self.call("POST", "/api/login", data=body, status=401)
        await self.call("POST", "/api/login", data={**body, "password": new})

    async def stamped(self, path, key, data=None, status=200):
        """POST for an operator build; returns the unzipped config.json."""
        headers = {"Authorization": "Bearer " + key}
        async with self.client.post(path, json=data, headers=headers) as response:
            raw = await response.read()
            self.assertEqual(response.status, status, raw[:200])
            if status != 200:
                return None
            self.assertEqual(response.headers["Content-Type"], "application/zip")
            with zipfile.ZipFile(io.BytesIO(raw)) as z:
                return json.loads(z.read("video-chat-extension/config.json"))

    async def test_create_operator_download_is_a_stamped_zip(self):
        config = await self.stamped("/api/admin/operators", self.admin, {"name": "Reception PC"})
        self.trust(self.service[APP].store.one("SELECT id FROM users WHERE username=?", (config["username"],))["id"],
                   self.device_of(config["username"]))   # The operator's computer is approved.
        self.assertTrue(config["serverUrl"].startswith("http"))
        self.assertRegex(config["username"], r"^op_[0-9a-f]{16}$")
        self.assertTrue(config["token"])
        self.assertEqual(config["name"], "Reception PC")
        auth = await self.call("POST", "/api/login", data={
            "username": config["username"], "password": config["token"], "client": "extension"})
        me = await self.call("GET", "/api/me", auth["token"])
        self.assertEqual(me["status"], "approved")

    async def operator_zip(self, name):
        """Create an operator and return its build's entry names, config.json and total size."""
        headers = {"Authorization": "Bearer " + self.admin}
        async with self.client.post("/api/admin/operators", json={"name": name}, headers=headers) as response:
            raw = await response.read()
            self.assertEqual(response.status, 200, raw[:200])
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            return {"names": z.namelist(), "config": json.loads(z.read("video-chat-extension/config.json")),
                    "size": sum(i.file_size for i in z.infolist())}

    async def test_operator_build_is_the_no_stt_edition(self):
        build = await self.operator_zip("Reception PC")
        names, config = build["names"], build["config"]
        self.assertEqual(len(names), len(set(names)))
        self.assertIn("video-chat-extension/manifest.json", names)
        self.assertIn("video-chat-extension/stt.js", names)
        self.assertFalse([n for n in names if "/vendor/" in n or "/models/" in n])
        for name in ("install.py", "README.txt", "host.py", "panel.html", "window.js"):
            self.assertIn("video-chat-extension/window-helper/" + name, names)
        self.assertFalse([n for n in names if n.startswith("desktop-helper/")])
        self.assertLess(build["size"], 1_000_000)
        self.assertEqual(set(config), {"serverUrl", "name", "username", "token"})
        self.assertEqual(config["serverUrl"], str(self.client.make_url("")).rstrip("/"))
        self.assertEqual(config["name"], "Reception PC")
        self.assertTrue(config["username"] and config["token"])

    # ---- A website account downloads its own extension build ----

    async def own_build(self, key, status=200, origin=None):
        """POST /api/me/extension as an account; returns the zip's config.json on success."""
        headers = {"Authorization": "Bearer " + key}
        if origin:
            headers["Origin"] = origin
        async with self.client.post("/api/me/extension", headers=headers) as response:
            raw = await response.read()
            self.assertEqual(response.status, status, raw[:200])
            if status != 200:
                return None
            self.assertEqual(response.headers["Content-Type"], "application/zip")
            self.assertIn('filename="video-chat-extension.zip"', response.headers["Content-Disposition"])
            with zipfile.ZipFile(io.BytesIO(raw)) as z:
                self.assertFalse([n for n in z.namelist() if "/vendor/" in n or "/models/" in n])
                return json.loads(z.read("video-chat-extension/config.json"))

    async def build_login(self, config, status=200, client="extension"):
        return await self.call("POST", "/api/login", status=status, data={
            "username": config["username"], "password": config["token"], "client": client})

    async def test_website_account_downloads_its_own_build_and_it_signs_in(self):
        member = await self.member("Alex", "alex-password")
        config = await self.own_build(member)
        self.assertEqual(set(config), {"serverUrl", "name", "username", "token"})
        self.assertEqual(config["serverUrl"], str(self.client.make_url("")).rstrip("/"))
        self.assertEqual((config["name"], config["username"]), ("Alex", "Alex"))
        self.assertNotEqual(config["token"], "alex-password")
        self.assertGreaterEqual(len(config["token"]), 32)
        auth = await self.build_login(config)
        me = await self.call("GET", "/api/me", auth["token"])
        self.assertEqual((me["username"], me["status"]), ("Alex", "approved"))
        # The account's own password still works, on the website and in the extension.
        await self.call("POST", "/api/login", data={"username": "Alex", "password": "alex-password", "client": "extension"})
        await self.call("POST", "/api/login", data={"username": "Alex", "password": "alex-password"})

    async def test_several_website_accounts_each_get_their_own_build(self):
        builds = {}
        for name in ("luca2", "Phoenix", "LeeJohns"):
            builds[name] = await self.own_build(await self.member(name, name + "-pw"))
        self.assertEqual(len({b["token"] for b in builds.values()}), 3)
        for name, config in builds.items():
            me = await self.call("GET", "/api/me", (await self.build_login(config))["token"])
            self.assertEqual(me["username"], name)
        # One account's token never signs in another.
        await self.call("POST", "/api/login", status=401, data={
            "username": "Phoenix", "password": builds["luca2"]["token"], "client": "extension"})

    async def test_build_token_is_only_for_the_extension(self):
        member = await self.member("Alex", "alex-password")
        config = await self.own_build(member)
        res = await self.build_login(config, status=401, client="website")
        self.assertNotIn("token", res)
        await self.build_login(config, status=401, client="desktop")

    async def test_downloading_again_keeps_every_build_working(self):
        member = await self.member("Alex", "alex-password")
        old = await self.own_build(member)
        old_session = (await self.build_login(old))["token"]
        new = await self.own_build(member)
        self.assertNotEqual(old["token"], new["token"])
        new_session = (await self.build_login(new))["token"]
        # Both builds sign in, stay signed in, and listen to the account's events at the same time.
        await self.build_login(old)
        for key in (old_session, new_session, member):
            await self.call("GET", "/api/me", key)
        first, second = await self.socket("/ws/events?client=extension", old_session), \
            await self.socket("/ws/events?client=extension", new_session)
        for ws in (first, second):
            self.assertIn("mode", await ws.receive_json(timeout=5))
        await self.call("POST", "/api/ask", member, {"text": "Is anyone there?"})
        for ws in (first, second):   # A question reaches every extension of the account.
            while (event := await ws.receive_json(timeout=5))["type"] != "question":
                pass
            self.assertEqual(event["text"], "Is anyone there?")
            await ws.close()
        alex = next(u for u in (await self.call("GET", "/api/admin/users", self.admin))["users"] if u["username"] == "Alex")
        self.assertEqual(alex["builds"], 2)

    async def test_administrator_revokes_an_accounts_builds(self):
        member = await self.member("Alex", "alex-password")
        builds = [await self.own_build(member) for _ in range(2)]
        sessions = [(await self.build_login(b))["token"] for b in builds]
        uid = await self.uid("Alex")
        await self.call("DELETE", f"/api/admin/users/{uid}/builds", member, status=403)
        await self.call("DELETE", f"/api/admin/users/{uid}/builds", self.admin)
        for config, key in zip(builds, sessions):
            await self.build_login(config, status=401)
            await self.call("GET", "/api/me", key, status=401)
        await self.call("GET", "/api/me", member)   # The website (password) session stays.
        self.assertEqual(next(u for u in (await self.call("GET", "/api/admin/users", self.admin))["users"]
                              if u["id"] == uid)["builds"], 0)
        await self.build_login(await self.own_build(member))   # A new download works again.
        await self.call("DELETE", "/api/admin/users/99999/builds", self.admin, status=404)

    async def test_a_build_from_before_several_builds_keeps_working(self):
        """A database from when an account had one build (users.ext_verifier) keeps that build signing in, and its
        open session, after the upgrade."""
        member = await self.member("Alex", "alex-password")
        store = self.service[APP].store
        uid = await self.uid("Alex")
        token = "old-build-token-0123456789abcdef0123"
        store.write("UPDATE users SET ext_verifier=? WHERE id=?", (password_hash(token), uid))
        store.write("DROP TABLE builds")
        # The old server marked a build session with build=1.
        store.write("INSERT INTO sessions(digest,owner,expires,build) VALUES (?,?,?,1)", (digest("old-session"), uid, time.time() + 999))
        Store(Path(self.dir.name), "small.en", "", "m").db.close()   # Opening the store again moves the build.
        self.assertEqual(store.one("SELECT ext_verifier FROM users WHERE id=?", (uid,))[0], "")
        await self.call("GET", "/api/me", "old-session")
        config = {"username": "Alex", "token": token}
        await self.build_login(config)
        await self.build_login(await self.own_build(member))
        await self.build_login(config)   # A new download leaves it working.
        await self.call("DELETE", f"/api/admin/users/{uid}/builds", self.admin)
        await self.build_login(config, status=401)
        await self.call("GET", "/api/me", "old-session", status=401)

    async def test_an_operator_with_a_password_keeps_it_across_restarts(self):
        config = await self.stamped("/api/admin/operators", self.admin, {"name": "Desk", "password": "desk-pw"})
        store = self.service[APP].store
        uid = store.one("SELECT id FROM users WHERE username=?", (config["username"],))["id"]
        self.trust(uid, self.device_of(config["username"]))
        for _ in range(2):
            Store(Path(self.dir.name), "small.en", "", "m").db.close()
        session = (await self.build_login(config))["token"]
        await (await self.capture("/ws/text", session, "desk-pw")).close()

    # ---- Permissions: user or administrator ----

    async def test_administrator_changes_an_accounts_permission(self):
        member = await self.member("Alex", "alex-password")
        uid = await self.uid("Alex")
        await self.call("GET", "/api/admin/users", member, status=403)
        await self.call("PUT", f"/api/admin/users/{uid}", member, {"admin": True}, status=403)
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"admin": "yes"}, status=400)
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"admin": True})
        await self.call("GET", "/api/me", member, status=401)   # Signed out, so the new permission applies everywhere.
        promoted = (await self.call("POST", "/api/login", data={"username": "Alex", "password": "alex-password", "client": "extension"}))["token"]
        self.assertTrue((await self.call("GET", "/api/me", promoted))["admin"])
        rows = (await self.call("GET", "/api/admin/users", promoted))["users"]
        self.assertTrue(next(u for u in rows if u["id"] == uid)["admin"])
        # The new administrator can change others too, but never their own permission.
        await self.call("PUT", f"/api/admin/users/{uid}", promoted, {"admin": False}, status=409)
        admin_id = await self.uid("admin")
        await self.call("PUT", f"/api/admin/users/{admin_id}", promoted, {"admin": False})
        await self.call("GET", "/api/me", self.admin, status=401)
        await self.call("PUT", f"/api/admin/users/{admin_id}", promoted, {"admin": True})
        again = (await self.call("POST", "/api/login", data={"username": "admin", "password": "test-admin", "client": "extension"}))["token"]
        await self.call("PUT", f"/api/admin/users/{uid}", again, {"admin": False})
        demoted = (await self.call("POST", "/api/login", data={"username": "Alex", "password": "alex-password", "client": "extension"}))["token"]
        self.assertFalse((await self.call("GET", "/api/me", demoted))["admin"])
        await self.call("GET", "/api/admin/users", demoted, status=403)

    async def test_a_demoted_administrator_loses_the_account_they_were_viewing(self):
        await self.member("Alex", "alex-password")
        await self.member("Sam", "sam-password")
        alex, sam = await self.uid("Alex"), await self.uid("Sam")
        await self.call("PUT", f"/api/admin/users/{alex}", self.admin, {"admin": True})
        promoted = (await self.call("POST", "/api/login", data={"username": "Alex", "password": "alex-password", "client": "extension"}))["token"]
        stream = await self.socket(f"/ws/events?as={sam}", promoted)
        self.assertIn("mode", await stream.receive_json(timeout=5))
        await self.call("PUT", f"/api/admin/users/{alex}", self.admin, {"admin": False})
        msg = await stream.receive(timeout=5)
        self.assertEqual(msg.type, aiohttp.WSMsgType.CLOSE)

    async def test_two_administrators_demoting_each_other_leave_one(self):
        await self.member("Alex", "alex-password")
        alex, admin_id = await self.uid("Alex"), await self.uid("admin")
        await self.call("PUT", f"/api/admin/users/{alex}", self.admin, {"admin": True})
        promoted = (await self.call("POST", "/api/login", data={"username": "Alex", "password": "alex-password", "client": "extension"}))["token"]
        async def demote(key, uid):
            async with self.client.put(f"/api/admin/users/{uid}", json={"admin": False}, headers={"Authorization": "Bearer " + key}) as r:
                return r.status
        statuses = await asyncio.gather(demote(self.admin, alex), demote(promoted, admin_id))
        # One goes through; the other finds its sender no longer an administrator (signed out, or refused).
        self.assertEqual(sorted(statuses)[0], 200, statuses)
        self.assertIn(sorted(statuses)[1], (401, 403), statuses)
        self.assertEqual(self.service[APP].store.one("SELECT COUNT(*) FROM users WHERE admin=1")[0], 1)

    async def test_permission_applies_only_to_approved_people(self):
        await self.call("POST", "/api/signup", status=201, data={"username": "Waiting", "password": "waiting-pw"})
        await self.call("PUT", f"/api/admin/users/{await self.uid('Waiting')}", self.admin, {"admin": True}, status=409)
        op = self.service[APP].store.add_operator("Anna")
        await self.call("PUT", f"/api/admin/users/{op['id']}", self.admin, {"admin": True}, status=409)
        await self.call("PUT", "/api/admin/users/99999", self.admin, {"admin": True}, status=404)
        self.assertEqual(self.service[APP].store.one("SELECT COUNT(*) FROM users WHERE admin=1")[0], 1)

    # ---- Each account changes its own password ----

    async def test_an_account_changes_its_own_password(self):
        member = await self.member("Alex", "alex-password")
        other = (await self.call("POST", "/api/login", data={"username": "Alex", "password": "alex-password", "client": "extension"}))["token"]
        build = (await self.build_login(await self.own_build(member)))["token"]
        await self.call("PUT", "/api/me/password", member, {"current": "wrong", "password": "next-pw"}, status=400)
        await self.call("PUT", "/api/me/password", member, {"current": "alex-password", "password": ""}, status=400)
        await self.call("PUT", "/api/me/password", member, {"current": "alex-password", "password": "next-pw"})
        await self.call("GET", "/api/me", member)            # This session stays signed in,
        await self.call("GET", "/api/me", build)             # and so does the extension build,
        await self.call("GET", "/api/me", other, status=401)  # but other password sign-ins end.
        await self.call("POST", "/api/login", status=401, data={"username": "Alex", "password": "alex-password"})
        await self.call("POST", "/api/login", data={"username": "Alex", "password": "next-pw"})

    async def test_own_password_change_is_guarded(self):
        member = await self.member("Alex", "alex-password")
        uid = await self.uid("Alex")
        # An administrator viewing an account cannot change that account's password this way.
        await self.call("PUT", f"/api/me/password?as={uid}", self.admin, {"current": "test-admin", "password": "x-pw"}, status=403)
        for _ in range(5):
            await self.call("PUT", "/api/me/password", member, {"current": "wrong", "password": "next-pw"}, status=400)
        await self.call("PUT", "/api/me/password", member, {"current": "alex-password", "password": "next-pw"}, status=429)

    async def test_password_reset_keeps_the_build_working(self):
        member = await self.member("Alex", "alex-password")
        config = await self.own_build(member)
        uid = next(u["id"] for u in (await self.call("GET", "/api/admin/users", self.admin))["users"] if u["username"] == "Alex")
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"password": "brand-new-pw"})
        await self.build_login(config)

    async def test_own_build_refused_to_operators_and_from_the_extension(self):
        op = self.service[APP].store.add_operator("Anna")
        self.trust(op["id"], self.device_of(op["username"]))   # The operator's computer is approved.
        op_session = (await self.call("POST", "/api/login", data={
            "username": op["username"], "password": op["token"], "client": "extension"}))["token"]
        await self.own_build(op_session, status=403)
        member = await self.member("Alex", "alex-password")
        await self.own_build(member, status=403, origin="chrome-extension://" + "a" * 32)
        async with self.client.post("/api/me/extension") as response:
            self.assertEqual(response.status, 401)
        # An administrator viewing an account cannot make (or revoke) that account's build.
        uid = next(u["id"] for u in (await self.call("GET", "/api/admin/users", self.admin))["users"] if u["username"] == "Alex")
        own = await self.own_build(member)
        async with self.client.post(f"/api/me/extension?as={uid}", headers={"Authorization": "Bearer " + self.admin}) as response:
            self.assertEqual(response.status, 403)
        await self.build_login(own)

    async def test_build_sign_in_from_a_new_computer_waits(self):
        member = await self.member("Alex", "alex-password")
        config = await self.own_build(member)
        uid = await self.needs_approval("Alex")
        other = "dev-alex-laptop-000000000000"
        waiting = await self.call("POST", "/api/login", status=202, data={
            "username": "Alex", "password": config["token"], "client": "extension", "device": other})
        self.assertNotIn("token", waiting)
        await self.call("PUT", f"/api/admin/sign-ins/{(await self.asks(uid))[0]['id']}", self.admin, {"allow": True})
        session = (await self.call("POST", "/api/login/wait", data={"ticket": waiting["ticket"]}))["token"]
        await self.call("GET", "/api/me", session)
        # Downloading another build leaves this one signed in.
        await self.own_build(member)
        await self.call("GET", "/api/me", session)
        await self.call("GET", "/api/me", member)

    async def test_generic_extension_download_is_gone(self):
        async with self.client.get("/download/extension.zip", headers={"Authorization": "Bearer " + self.admin}) as response:
            self.assertIn(response.status, (404, 405))

    async def test_users_list_marks_operators(self):
        member = await self.member()
        await self.operator_zip("Anna")
        users = (await self.call("GET", "/api/admin/users", self.admin))["users"]
        by_label = {u["label"]: u for u in users}
        self.assertIs(by_label["Anna"]["operator"], True)
        self.assertTrue(all(u["operator"] is False for u in users if u["label"] != "Anna"))
        self.assertTrue(any(u["admin"] for u in users) and any(u["username"] == "member" for u in users))

    async def test_rename_cannot_duplicate_another_operator(self):
        store = self.service[APP].store
        anna, bob = store.add_operator("Anna"), store.add_operator("Bob")
        put = lambda uid, label, status: self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"label": label}, status=status)
        await put(bob["id"], "anna", 409)
        await put(bob["id"], " ANNA ", 409)
        self.assertEqual(store.one("SELECT label FROM users WHERE id=?", (bob["id"],))["label"], "Bob")
        await put(bob["id"], "Bob", 200)      # Its own name, or a case variant of it, is not a duplicate.
        await put(bob["id"], "BOB", 200)
        self.assertEqual(store.one("SELECT label FROM users WHERE id=?", (bob["id"],))["label"], "BOB")
        await put(anna["id"], "Anna Two", 200)
        await put(bob["id"], "anna", 200)     # The name is free again.

    async def test_create_operator_requires_admin(self):
        member = await self.member()
        await self.stamped("/api/admin/operators", member, {"name": "Reception PC"}, status=403)

    async def test_create_operator_validates_and_refuses_duplicate_name(self):
        await self.stamped("/api/admin/operators", self.admin, {"name": "Anna"})
        await self.stamped("/api/admin/operators", self.admin, {"name": "ANNA"}, status=409)
        await self.stamped("/api/admin/operators", self.admin, {"name": " anna "}, status=409)
        for bad in ("", "   ", "x" * 65, 7, None):
            await self.stamped("/api/admin/operators", self.admin, {"name": bad}, status=400)
        await self.stamped("/api/admin/operators", self.admin, {}, status=400)

    async def test_create_operator_duplicate_name(self):
        await self.stamped("/api/admin/operators", self.admin, {"name": "Reception PC"})
        await self.stamped("/api/admin/operators", self.admin, {"name": "reception pc"}, status=409)

    async def test_rotate_returns_new_build_and_signs_out(self):
        config = await self.stamped("/api/admin/operators", self.admin, {"name": "Reception PC"})
        self.trust(self.service[APP].store.one("SELECT id FROM users WHERE username=?", (config["username"],))["id"],
                   self.device_of(config["username"]))   # The operator's computer is approved.
        login = {"username": config["username"], "password": config["token"], "client": "extension"}
        old = (await self.call("POST", "/api/login", data=login))["token"]
        await self.call("GET", "/api/me", old)
        uid = self.service[APP].store.one("SELECT id FROM users WHERE username=?", (config["username"],))["id"]
        fresh = await self.stamped(f"/api/admin/operators/{uid}/rotate", self.admin)
        self.assertEqual((fresh["username"], fresh["name"]), (config["username"], "Reception PC"))
        self.assertNotEqual(fresh["token"], config["token"])
        await self.call("GET", "/api/me", old, status=401)
        await self.call("POST", "/api/login", data=login, status=401)
        await self.call("POST", "/api/login", data={**login, "password": fresh["token"]})
        await self.stamped("/api/admin/operators/99999/rotate", self.admin, status=404)
        await self.stamped("/api/admin/operators/abc/rotate", self.admin, status=404)
        member = await self.member()
        await self.stamped(f"/api/admin/operators/{uid}/rotate", member, status=403)

    async def test_delete_removes_an_operator(self):
        store = self.service[APP].store
        op = store.add_operator("Anna")
        self.trust(op["id"], self.device_of(op["username"]))   # The operator's computer is approved.
        auth = await self.call("POST", "/api/login", data={
            "username": op["username"], "password": op["token"], "client": "extension"})
        case = store.create_case(op["id"])
        store.write("INSERT INTO turns(case_id,question,t) VALUES (?,?,?)", (case["id"], "q", 1.0))
        await self.call("DELETE", f"/api/admin/users/{op['id']}", self.admin)
        self.assertIsNone(store.one("SELECT 1 FROM users WHERE id=?", (op["id"],)))
        for table in ("cases", "sessions"):
            self.assertIsNone(store.one(f"SELECT 1 FROM {table} WHERE owner=?", (op["id"],)), table)
        for table in ("turns",):
            self.assertIsNone(store.one(f"SELECT 1 FROM {table} WHERE case_id=?", (case["id"],)), table)
        await self.call("GET", "/api/me", auth["token"], status=401)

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
        for bad in (0, 31, "5", 2.5, True, None):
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
        # The number chosen, not a limit to stay under: said first and again at the end.
        self.assertEqual(asked["messages"][0]["content"].count("exactly 7 sentences, no fewer and no more"), 2)
        self.assertNotIn("never more", asked["messages"][0]["content"])
        prompt = asked["messages"][0]["content"]
        self.assertIn("natural spoken English", prompt)
        self.assertIn("own line", prompt)              # Separate thoughts break onto their own lines.
        self.assertIn("stand out", prompt)             # A few key words are emphasized (shown in colour).
        self.assertIn("double asterisks", prompt)      # Emphasis markers the reader renders in the accent colour.
        self.assertGreaterEqual(asked["max_tokens"], 40 + 45 * 7)
        await self.call("PUT", "/api/sentences", member, {"sentences": 1})
        await self.call("POST", "/api/ask", member, {"text": "And now?"})
        while (await events.receive_json(timeout=5))["type"] != "answer_done":
            pass
        self.assertIn("exactly 1 sentence, however much", self.requests[-1]["messages"][0]["content"])
        await events.close()

    async def test_each_answer_continues_the_whole_session_as_one_story(self):
        member = await self.member()
        events = await self.socket("/ws/events?client=extension", member)
        await events.receive_json(timeout=5)   # The initial state.

        async def ask(text):
            await self.call("POST", "/api/ask", member, {"text": text})
            while (await events.receive_json(timeout=5))["type"] != "answer_done":
                pass

        # Every question lands in the same case (one session, one storyline).
        await ask("What's your name?")
        await ask("Where do you live?")
        await ask("What do you do there?")
        # The third answer is built from the whole earlier conversation, oldest first, then the new question.
        asked = [m["content"] for m in self.requests[-1]["messages"] if m["role"] == "user"]
        self.assertEqual(asked, ["What's your name?", "Where do you live?", "What do you do there?"])
        said = [m["content"] for m in self.requests[-1]["messages"] if m["role"] == "assistant"]
        self.assertEqual(said, ["An answer.", "An answer."])   # The two earlier answers, as the story so far.

        # A long session keeps only what fits the budget: the oldest turns drop, the most recent stays.
        with patch("server.HISTORY_BUDGET", 5):
            await ask("And after that?")
        kept = [m["content"] for m in self.requests[-1]["messages"] if m["role"] == "user"]
        self.assertEqual(kept, ["What do you do there?", "And after that?"])   # Only the latest earlier turn.
        await events.close()

    async def test_depth_of_thinking_is_chosen_per_account(self):
        member = await self.member()
        events = await self.socket("/ws/events?client=extension", member)
        state = await events.receive_json(timeout=5)
        self.assertEqual(state["effort"], "low")   # The default: reply with no thinking, fastest.
        self.assertEqual((await self.call("GET", "/api/me", member))["effort"], "low")
        for bad in ("", "none", "fast", 2, None, "minimal"):   # "minimal" was dropped; only low, medium, high remain.
            await self.call("PUT", "/api/effort", member, {"effort": bad}, status=400)
        await self.call("PUT", "/api/effort", member, {"effort": "high"})
        while (ev := await events.receive_json(timeout=5))["type"] != "effort":
            pass
        self.assertEqual(ev["effort"], "high")
        self.assertEqual((await self.call("GET", "/api/me", member))["effort"], "high")
        # The chosen depth reaches the model: the answer request carries it.
        await self.call("POST", "/api/ask", member, {"text": "Think about this."})
        while (await events.receive_json(timeout=5))["type"] != "answer_done":
            pass
        self.assertEqual(self.requests[-1]["reasoning_effort"], "high")
        await self.call("PUT", "/api/effort", member, {"effort": "low"})
        while (await events.receive_json(timeout=5))["type"] != "effort":
            pass
        await self.call("POST", "/api/ask", member, {"text": "And now?"})
        while (await events.receive_json(timeout=5))["type"] != "answer_done":
            pass
        self.assertEqual(self.requests[-1]["reasoning_effort"], "low")
        await events.close()

    async def test_a_new_device_waits_for_the_administrator(self):
        member = await self.member()
        uid = await self.needs_approval()
        laptop = "dev-member-laptop-00000000"
        credentials = {"username": "member", "password": "private", "client": "extension", "device": laptop}
        await self.call("POST", "/api/login", data=dict(credentials, password="wrong"), status=401)
        waiting = await self.call("POST", "/api/login", data=credentials, status=202)
        self.assertTrue(waiting["waiting"])
        self.assertNotIn("token", waiting)
        await self.call("POST", "/api/login/wait", data={"ticket": waiting["ticket"]}, status=202)
        await self.call("POST", "/api/login/wait", data={"ticket": "made-up"}, status=410)
        asks = await self.asks(uid)
        self.assertEqual([a["client"] for a in asks], ["extension"])
        self.assertIn("info", asks[0])
        await self.call("PUT", f"/api/admin/sign-ins/{asks[0]['id']}", member, {"allow": True}, status=403)
        await self.call("PUT", f"/api/admin/sign-ins/{asks[0]['id']}", self.admin, {"allow": True})
        allowed = await self.call("POST", "/api/login/wait", data={"ticket": waiting["ticket"]})
        self.assertEqual((await self.call("GET", "/api/me", allowed["token"]))["username"], "member")
        await self.call("POST", "/api/login/wait", data={"ticket": waiting["ticket"]}, status=410)   # Used once.
        await self.call("PUT", f"/api/admin/sign-ins/{asks[0]['id']}", self.admin, {"allow": True}, status=409)
        # The laptop is now on the list: it signs in at once.
        self.assertIn("token", await self.call("POST", "/api/login", data=credentials))
        # Another new device waits, and can be refused; refused, it is not added.
        phone = dict(credentials, device="dev-member-other-000000000")
        again = await self.call("POST", "/api/login", data=phone, status=202)
        await self.call("PUT", f"/api/admin/sign-ins/{(await self.asks(uid))[0]['id']}", self.admin, {"allow": False})
        refused = await self.call("POST", "/api/login/wait", data={"ticket": again["ticket"]}, status=403)
        self.assertIn("did not allow", refused["error"])
        await self.call("POST", "/api/login", data=phone, status=202)
        # The website gets its cookie when its sign-in is allowed.
        web = {"username": "member", "password": "private", "device": "dev-member-browser-0000000"}
        web_ask = await self.call("POST", "/api/login", data=web, status=202)
        ask = next(a for a in await self.asks(uid) if a["client"] == "website")
        await self.call("PUT", f"/api/admin/sign-ins/{ask['id']}", self.admin, {"allow": True})
        async with self.client.post("/api/login/wait", json={"ticket": web_ask["ticket"]}) as response:
            self.assertEqual(response.status, 200)
            self.assertIn("assistant_session=", response.headers.get("Set-Cookie", ""))
        # A sign-in whose app stopped asking is dropped.
        gone = await self.call("POST", "/api/login", data=dict(credentials, device="dev-member-gone-0000000000"), status=202)
        with patch("server.time.time", return_value=time.time() + 120):
            await self.call("POST", "/api/login/wait", data={"ticket": gone["ticket"]}, status=410)

    async def test_automatic_account_adds_a_new_device_at_once(self):
        member = await self.member()
        uid = await self.uid("member")
        self.assertFalse((await self.member_row())["support_approval"])   # Automatic is the default.
        laptop = {"username": "member", "password": "private", "client": "extension", "device": "dev-member-laptop-00000000"}
        await self.call("POST", "/api/login", data=dict(laptop, password="wrong"), status=401)
        session = (await self.call("POST", "/api/login", data=laptop))["token"]
        await self.call("GET", "/api/me", session)
        self.assertEqual(await self.asks(uid), [])
        self.assertEqual(len((await self.member_row())["devices"]), 2)
        # The website gets its cookie at once too.
        async with self.client.post("/api/login", json={"username": "member", "password": "private",
                                                        "device": "dev-member-browser-0000000"}) as response:
            self.assertEqual(response.status, 200)
            self.assertIn("assistant_session=", response.headers.get("Set-Cookie", ""))
        # Switched to Admin approval, the next new device waits; known ones still sign in at once.
        await self.needs_approval()
        await self.call("POST", "/api/login", status=202, data=dict(laptop, device="dev-member-phone-000000000"))
        self.assertIn("token", await self.call("POST", "/api/login", data=laptop))
        await self.call("GET", "/api/me", member)

    async def test_reapproving_an_account_does_not_auto_allow_a_stale_sign_in(self):
        await self.member()
        uid = await self.needs_approval()
        credentials = {"username": "member", "password": "private", "client": "extension", "device": "dev-member-new-00000000000"}
        waiting = await self.call("POST", "/api/login", data=credentials, status=202)
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"status": "pending"})    # revoke
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"status": "approved"})   # re-approve
        still = await self.call("POST", "/api/login/wait", data={"ticket": waiting["ticket"]}, status=202)
        self.assertNotIn("token", still)
        await self.call("PUT", f"/api/admin/sign-ins/{(await self.asks(uid))[0]['id']}", self.admin, {"allow": True})
        self.assertIn("token", await self.call("POST", "/api/login/wait", data={"ticket": waiting["ticket"]}))

    async def test_signup_device_is_approved_with_the_account(self):
        await self.call("POST", "/api/signup", status=201, data={"username": "newbie", "password": "pw", "device": "dev-newbie-home-0000000000"})
        uid = await self.uid("newbie")
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"status": "approved"})
        await self.needs_approval("newbie")
        await self.call("POST", "/api/login", data={"username": "newbie", "password": "pw", "device": "dev-newbie-home-0000000000"})
        await self.call("POST", "/api/login", status=202, data={"username": "newbie", "password": "pw", "device": "dev-newbie-work-0000000000"})
        user = next(u for u in (await self.call("GET", "/api/admin/users", self.admin))["users"] if u["id"] == uid)
        self.assertEqual(len(user["devices"]), 1)

    async def test_admin_has_no_device_check(self):
        async with self.client.post("/api/login", json={"username": "admin", "password": "test-admin", "client": "extension"}) as r:
            self.assertEqual(r.status, 200)

    async def test_login_without_a_device_is_out_of_date(self):
        await self.member()
        for device in (None, "short", "bad chars here!!!!!!!", 12345):
            body = {"username": "member", "password": "private", "client": "extension"}
            if device is not None:
                body["device"] = device
            async with self.client.post("/api/login", json=body) as r:
                self.assertEqual(r.status, 400, device)
                self.assertEqual((await r.json())["error"], "This app is out of date — download it again.")

    async def test_operator_and_build_token_sign_ins_are_checked(self):
        op = self.service[APP].store.add_operator("Anna")
        self.service[APP].store.write("UPDATE users SET support_approval=1 WHERE id=?", (op["id"],))
        await self.call("POST", "/api/login", status=202, data={"username": op["username"], "password": op["token"], "client": "extension"})
        member = await self.member("Alex", "alex-password")
        config = await self.own_build(member)
        await self.needs_approval("Alex")
        await self.call("POST", "/api/login", status=202, data={
            "username": "Alex", "password": config["token"], "client": "extension", "device": "dev-somewhere-else-00000000"})

    async def test_delete_device_ends_only_its_sessions(self):
        home = await self.member()
        uid = await self.needs_approval()
        work_device = "dev-member-work-0000000000"
        ask = await self.call("POST", "/api/login", status=202, data={"username": "member", "password": "private", "client": "extension", "device": work_device})
        await self.call("PUT", f"/api/admin/sign-ins/{(await self.asks(uid))[0]['id']}", self.admin, {"allow": True})
        work = (await self.call("POST", "/api/login/wait", data={"ticket": ask["ticket"]}))["token"]
        events = await self.socket("/ws/events?client=extension", work)
        await events.receive_json(timeout=5)
        user = next(u for u in (await self.call("GET", "/api/admin/users", self.admin))["users"] if u["id"] == uid)
        self.assertEqual(len(user["devices"]), 2)
        work_row = next(d for d in user["devices"] if d["id"] != self.service[APP].store.device_row(uid, self.device_of("member"))["id"])
        await self.call("DELETE", f"/api/admin/users/{uid}/devices/{work_row['id']}", home, status=403)
        await self.call("DELETE", f"/api/admin/users/{uid}/devices/{work_row['id']}", self.admin)
        await self.call("GET", "/api/me", work, status=401)
        await self.call("GET", "/api/me", home)
        msg = await events.receive(timeout=5)
        self.assertEqual(msg.type, aiohttp.WSMsgType.CLOSE)
        await self.call("POST", "/api/login", status=202, data={"username": "member", "password": "private", "client": "extension", "device": work_device})
        await self.call("DELETE", f"/api/admin/users/{uid}/devices/{work_row['id']}", self.admin, status=404)

    async def test_no_ip_anywhere_and_devices_are_listed(self):
        await self.member()
        await self.needs_approval()
        await self.call("POST", "/api/login", status=202, data={"username": "member", "password": "private", "client": "extension", "device": "dev-member-new-00000000000"})
        async with self.client.get("/api/admin/users", headers={"Authorization": "Bearer " + self.admin}) as r:
            raw = await r.text()
        self.assertNotIn("127.0.0.1", raw)
        self.assertNotIn('"address"', raw)
        self.assertNotIn("digest", raw)
        user = next(u for u in json.loads(raw)["users"] if u["username"] == "member")
        self.assertEqual(set(user["devices"][0]), {"id", "info", "first_seen", "last_seen", "connected"})
        self.assertTrue(user["devices"][0]["info"])

    async def test_status_per_kind_and_device(self):
        member = await self.member()
        uid = await self.uid("member")
        row = lambda users: next(u for u in users if u["id"] == uid)
        users = lambda: self.call("GET", "/api/admin/users", self.admin)
        first = row((await users())["users"])
        self.assertEqual((first["website"], first["extension"], first["devices"][0]["connected"]), (False, "offline", False))
        console = await self.socket("/ws/events", member)
        await console.receive_json(timeout=5)
        self.assertTrue(row((await users())["users"])["website"])
        extension = await self.socket("/ws/events?client=extension", member)
        await extension.receive_json(timeout=5)
        now = row((await users())["users"])
        self.assertEqual(now["extension"], "connected")
        self.assertTrue(now["devices"][0]["connected"])
        await console.close(); await extension.close()
        # The Windows app keeps no socket open outside a call: a recent request counts as connected, for 30 s.
        desktop = (await self.call("POST", "/api/login", data={"username": "member", "password": "private", "client": "desktop"}))["token"]
        await self.call("GET", "/api/me", desktop)
        self.assertTrue(row((await users())["users"])["devices"][0]["connected"])
        later = time.time() + 31
        with patch("server.time.time", return_value=later):
            self.assertFalse(row((await users())["users"])["devices"][0]["connected"])

    async def test_capture_starts_after_the_account_password(self):
        member = await self.member()
        ws = await self.capture("/ws/text", member, "private")
        await ws.close()

    async def test_the_windows_program_starts_support_without_the_password(self):
        # Its sign-in always took the password, so its Start support does not ask again. The extension's still does.
        await self.member()
        desktop = (await self.call("POST", "/api/login", data={"username": "member", "password": "private",
                                                               "client": "desktop"}))["token"]
        for path in ("/ws/audio", "/ws/text"):
            ws = await self.socket(path, desktop)
            await ws.send_json({"type": "confirm"})
            self.assertEqual((await ws.receive_json(timeout=5))["type"], "confirmed")
            await ws.close()
        extension = (await self.call("POST", "/api/login", data={"username": "member", "password": "private",
                                                                 "client": "extension"}))["token"]
        self.assertEqual(await self.refused("/ws/text", extension, {"type": "confirm"}), "Confirm your password to start support")
        # An administrator's Windows program viewing another account (?as=) still confirms with a password.
        uid = (await self.member_row())["id"]
        admin_desktop = (await self.call("POST", "/api/login", data={"username": "admin", "password": "test-admin",
                                                                     "client": "desktop"}))["token"]
        self.assertEqual(await self.refused(f"/ws/text?as={uid}", admin_desktop, {"type": "confirm"}),
                         "Confirm your password to start support")
        # A session from before sessions recorded their program asks for the password as before.
        self.service[APP].store.write("UPDATE sessions SET client='' WHERE digest=?", (digest(desktop),))
        self.assertEqual(await self.refused("/ws/text", desktop, {"type": "confirm"}), "Confirm your password to start support")

    async def test_the_windows_program_still_waits_for_admin_approval(self):
        await self.member()
        desktop = (await self.call("POST", "/api/login", data={"username": "member", "password": "private",
                                                               "client": "desktop"}))["token"]
        await self.needs_approval()
        ws = await self.socket("/ws/text", desktop)
        await ws.send_json({"type": "confirm"})
        self.assertEqual((await ws.receive_json(timeout=5))["type"], "waiting")
        ask = (await self.support_asks())[0]
        await self.call("PUT", f"/api/admin/support-asks/{ask['id']}", self.admin, {"allow": True})
        self.assertEqual((await ws.receive_json(timeout=5))["type"], "confirmed")
        await ws.close()

    async def test_capture_socket_needs_the_password_first(self):
        member = await self.member()
        store = self.service[APP].store
        turns = lambda: store.one("SELECT COUNT(*) n FROM turns")["n"]
        before = turns()
        for path in ("/ws/audio", "/ws/text"):
            self.assertEqual(await self.refused(path, member, {"type": "confirm", "password": "wrong"}), "Incorrect password")
            self.assertEqual(await self.refused(path, member, b"\x00" * 320), "Confirm your password to start support")
            self.assertEqual(await self.refused(path, member, {"type": "text", "text": "hello"}), "Confirm your password to start support")
        with patch("server.CONFIRM_WAIT", 0.2):
            self.assertEqual(await self.refused("/ws/text", member, None), "Confirm your password to start support")
        self.assertEqual(turns(), before)
        self.service[APP].confirm_fails.clear()

    # ---- Start support: Automatic, or Admin approval ----
    async def member_row(self, username="member"):
        return next(u for u in (await self.call("GET", "/api/admin/users", self.admin))["users"] if u["username"] == username)

    async def needs_approval(self, username="member"):
        row = await self.member_row(username)
        await self.call("PUT", f"/api/admin/users/{row['id']}", self.admin, {"support_approval": True})
        return row["id"]

    async def asking(self, token, path="/ws/text"):
        """Press Start support with the right password on an account that needs approval: returns the socket,
        already told to wait."""
        ws = await self.socket(path, token)
        await ws.send_json({"type": "confirm", "password": self.passwords[token]})
        waiting = await ws.receive_json(timeout=5)
        self.assertEqual(waiting, {"type": "waiting", "message": "Waiting for the administrator to allow Start support…"})
        return ws

    async def support_asks(self, username="member"):
        return (await self.member_row(username))["support_asks"]

    async def test_support_approval_setting_and_list(self):
        member = await self.member()
        row = await self.member_row()
        self.assertEqual((row["support_approval"], row["support_asks"]), (False, []), "Automatic unless the administrator chooses")
        await self.call("PUT", f"/api/admin/users/{row['id']}", self.admin, {"support_approval": True})
        self.assertTrue((await self.member_row())["support_approval"])
        await self.call("PUT", f"/api/admin/users/{row['id']}", self.admin, {"support_approval": "yes"}, status=400)
        await self.call("PUT", "/api/admin/users/9999", self.admin, {"support_approval": True}, status=404)
        await self.call("PUT", f"/api/admin/users/{row['id']}", member, {"support_approval": False}, status=403)
        await self.call("PUT", f"/api/admin/users/{row['id']}", self.admin, {"support_approval": False})
        self.assertFalse((await self.member_row())["support_approval"])

    async def test_support_waits_for_allow(self):
        member = await self.member()
        await self.needs_approval()
        store = self.service[APP].store
        cases = lambda: store.one("SELECT COUNT(*) n FROM cases")["n"]
        before = cases()
        ws = await self.asking(member)
        asks = await self.support_asks()
        self.assertEqual(len(asks), 1)
        self.assertEqual(set(asks[0]), {"id", "since"})
        await asyncio.sleep(0.2)
        self.assertEqual(cases(), before, "nothing starts before Allow")
        await self.call("PUT", f"/api/admin/support-asks/{asks[0]['id']}", self.admin, {"allow": True})
        self.assertEqual((await ws.receive_json(timeout=5))["type"], "confirmed")
        self.assertEqual((await ws.receive_json(timeout=5))["type"], "ready")
        self.assertEqual(await self.support_asks(), [])
        await ws.close()
        # One answer covers one Start support: the next one asks again.
        ws = await self.asking(member)
        second = await self.support_asks()
        self.assertEqual(len(second), 1)
        self.assertNotEqual(second[0]["id"], asks[0]["id"])
        await self.call("PUT", f"/api/admin/support-asks/{asks[0]['id']}", self.admin, {"allow": True}, status=404)
        await ws.close()

    async def test_support_deny_closes_with_reason(self):
        member = await self.member()
        await self.needs_approval()
        ws = await self.asking(member)
        ask = (await self.support_asks())[0]
        await self.call("PUT", f"/api/admin/support-asks/{ask['id']}", self.admin, {"allow": False})
        msg = await ws.receive(timeout=5)
        self.assertEqual((msg.type, ws.close_code, msg.extra), (aiohttp.WSMsgType.CLOSE, 1008, "The administrator did not allow Start support."))
        self.assertEqual(await self.support_asks(), [])

    async def test_support_ask_dropped_when_socket_closes(self):
        member = await self.member()
        await self.needs_approval()
        ws = await self.asking(member)
        ask = (await self.support_asks())[0]
        await ws.close()   # Cancel in the popup
        await self.until(lambda: self.support_asks_now() == [])
        await self.call("PUT", f"/api/admin/support-asks/{ask['id']}", self.admin, {"allow": True}, status=404)

    def support_asks_now(self):
        return [a for a in self.service[APP].support_asks.values()]

    async def until(self, check, timeout=5):
        end = time.time() + timeout
        while not check():
            self.assertLess(time.time(), end, "condition not met in time")
            await asyncio.sleep(0.05)

    async def test_support_answer_needs_a_boolean_and_an_admin(self):
        member = await self.member()
        await self.needs_approval()
        ws = await self.asking(member)
        ask = (await self.support_asks())[0]
        await self.call("PUT", f"/api/admin/support-asks/{ask['id']}", self.admin, {"allow": "yes"}, status=400)
        await self.call("PUT", f"/api/admin/support-asks/{ask['id']}", member, {"allow": True}, status=403)
        await self.call("PUT", "/api/admin/support-asks/nope", self.admin, {"allow": True}, status=404)
        await ws.close()

    async def test_support_wait_times_out(self):
        member = await self.member()
        await self.needs_approval()
        with patch("server.SUPPORT_WAIT", 0.5):
            ws = await self.asking(member)
            msg = await ws.receive(timeout=5)
        self.assertEqual((msg.type, msg.extra), (aiohttp.WSMsgType.CLOSE, "No answer from the administrator. Press Start support to ask again."))
        self.assertEqual(await self.support_asks(), [])

    async def test_automatic_accounts_and_the_admin_never_wait(self):
        member = await self.member()
        await (await self.capture("/ws/text", member)).close()
        admin_id = (await self.member_row("admin"))["id"]
        await self.call("PUT", f"/api/admin/users/{admin_id}", self.admin, {"support_approval": True})
        await (await self.capture("/ws/text", self.admin)).close()

    async def test_build_token_is_not_the_support_password(self):
        member = await self.member("Alex", "alex-password")
        config = await self.own_build(member)
        session = (await self.build_login(config))["token"]
        self.assertEqual(await self.refused("/ws/text", session, {"type": "confirm", "password": config["token"]}), "Incorrect password")
        await (await self.capture("/ws/text", session, "alex-password")).close()

    async def test_five_wrong_passwords_then_refused(self):
        member = await self.member()
        for _ in range(5):
            self.assertEqual(await self.refused("/ws/text", member, {"type": "confirm", "password": "nope"}), "Incorrect password")
        too_many = "Too many wrong passwords. Try again in a few minutes."
        self.assertEqual(await self.refused("/ws/text", member, {"type": "confirm", "password": "private"}), too_many)
        later = time.time() + 601
        with patch("server.time.time", return_value=later):
            await (await self.capture("/ws/text", member, "private")).close()

    async def test_parallel_wrong_passwords_are_each_counted(self):
        # Guesses sent at once must not slip past the limit while the earlier ones are still being checked.
        member = await self.member()
        too_many = "Too many wrong passwords. Try again in a few minutes."
        reasons = await asyncio.gather(*(self.refused("/ws/text", member, {"type": "confirm", "password": "nope"})
                                         for _ in range(20)))
        self.assertEqual((reasons.count("Incorrect password"), reasons.count(too_many)), (5, 15))
        self.service[APP].confirm_fails.clear()

    async def test_sign_in_and_start_support_share_the_password_limit(self):
        member = await self.member("Alex", "alex-password")
        config = await self.own_build(member)
        too_many = "Too many wrong passwords. Try again in a few minutes."
        wrong = {"username": "Alex", "password": "nope"}
        for _ in range(6):   # The extension signing in with its build token is never a wrong password.
            await self.build_login(config)
        await self.call("POST", "/api/login", data={"username": "Alex", "password": "alex-password"})
        for _ in range(3):
            await self.call("POST", "/api/login", data=wrong, status=401)
        for _ in range(2):
            self.assertEqual(await self.refused("/ws/text", member, {"type": "confirm", "password": "nope"}), "Incorrect password")
        # Locked now, at both doors, even with the right password.
        locked = await self.call("POST", "/api/login", data={"username": "Alex", "password": "alex-password"}, status=429)
        self.assertEqual(locked["error"], too_many)
        self.assertEqual(await self.refused("/ws/text", member, {"type": "confirm", "password": "alex-password"}), too_many)
        # The extension's own build token is no password guess: it still signs that extension in.
        await self.build_login(config)
        later = time.time() + 601
        with patch("server.time.time", return_value=later):
            await self.call("POST", "/api/login", data={"username": "Alex", "password": "alex-password"})
        self.service[APP].confirm_fails.clear()
        # Wrong sign-ins sent at once are each counted too.
        async def attempt():
            async with self.client.post("/api/login", json=dict(wrong, device=self.device_of("Alex"))) as r:
                return r.status
        codes = await asyncio.gather(*(attempt() for _ in range(20)))
        self.assertEqual((codes.count(401), codes.count(429)), (5, 15))
        self.service[APP].confirm_fails.clear()

    async def test_operator_has_password_and_token(self):
        config = await self.stamped("/api/admin/operators", self.admin, {"name": "Desk", "password": "desk-pw"})
        store = self.service[APP].store
        uid = store.one("SELECT id FROM users WHERE username=?", (config["username"],))["id"]
        self.trust(uid, self.device_of(config["username"]))
        session = (await self.build_login(config))["token"]
        await (await self.capture("/ws/text", session, "desk-pw")).close()
        # An operator without a password is told to ask for one.
        bare = await self.stamped("/api/admin/operators", self.admin, {"name": "Bare"})
        bare_id = store.one("SELECT id FROM users WHERE username=?", (bare["username"],))["id"]
        self.trust(bare_id, self.device_of(bare["username"]))
        bare_session = (await self.build_login(bare))["token"]
        self.assertEqual(await self.refused("/ws/text", bare_session, {"type": "confirm", "password": "x"}),
                         "Ask your administrator to set your password")
        # Reset password works on operators; the build keeps signing in. Rotate leaves the password alone.
        await self.call("PUT", f"/api/admin/users/{bare_id}", self.admin, {"password": "bare-pw"})
        bare_session = (await self.build_login(bare))["token"]
        await (await self.capture("/ws/text", bare_session, "bare-pw")).close()
        headers = {"Authorization": "Bearer " + self.admin}
        async with self.client.post(f"/api/admin/operators/{bare_id}/rotate", headers=headers) as r:
            with zipfile.ZipFile(io.BytesIO(await r.read())) as z:
                rotated = json.loads(z.read("video-chat-extension/config.json"))
        session = (await self.build_login(rotated))["token"]
        await (await self.capture("/ws/text", session, "bare-pw")).close()
        await self.call("POST", "/api/admin/operators", self.admin, {"name": "Bad", "password": ""}, status=400)

    async def test_an_operator_made_before_passwords_keeps_its_token(self):
        store = self.service[APP].store
        token = "old-operator-token-0123456789abcdef"
        store.write("INSERT INTO users(username,verifier,label,operator,status,speech,llm) VALUES (?,?,?,?,?,?,?)",
                    ("op_0123456789abcdef", password_hash(token), "Old", 1, "approved", "s", "m"))
        store.write("DELETE FROM settings WHERE key='builds_v1'")    # A database from before several builds.
        Store(Path(self.dir.name), "small.en", "", "m").db.close()   # Opening the store again runs the move.
        uid = store.one("SELECT id FROM users WHERE username='op_0123456789abcdef'")["id"]
        self.trust(uid, self.device_of("op_0123456789abcdef"))
        await self.call("POST", "/api/login", data={"username": "op_0123456789abcdef", "password": token, "client": "extension"})
        self.assertEqual(store.one("SELECT verifier FROM users WHERE id=?", (uid,))["verifier"], "")

    async def test_profile_api_is_gone(self):
        for method in ("GET", "PUT"):
            async with self.client.request(method, "/api/profile", json={"profile": "x"},
                                           headers={"Authorization": "Bearer " + self.admin}) as r:
                self.assertIn(r.status, (404, 405))

    async def test_profile_becomes_a_lesson(self):
        store = self.service[APP].store
        member = await self.member()
        store.write("UPDATE users SET profile='I repair vintage motorbikes in Lisbon.' WHERE username='member'")
        store.write("DELETE FROM settings WHERE key='profile_to_lesson_v1'")
        Store(Path(self.dir.name), "small.en", "", "m").db.close()   # Opening the store again runs the move.
        lessons = (await self.call("GET", "/api/knowledge", member))["items"]
        self.assertEqual([(l["title"], l["status"]) for l in lessons], [("Profile", "ready")])
        Store(Path(self.dir.name), "small.en", "", "m").db.close()
        self.assertEqual(len((await self.call("GET", "/api/knowledge", member))["items"]), 1)   # Only once.
        events = await self.socket("/ws/events?client=extension", member)
        await events.receive_json()
        await self.call("POST", "/api/ask", member, {"text": "Where do you repair motorbikes?"})
        while (await events.receive_json(timeout=5))["type"] != "answer_done":
            pass
        self.assertIn("vintage motorbikes in Lisbon", self.requests[-1]["messages"][0]["content"])
        await events.close()

    async def test_prompt_has_no_profile_section(self):
        member = await self.member()
        events = await self.socket("/ws/events?client=extension", member)
        await events.receive_json()
        await self.call("POST", "/api/ask", member, {"text": "Hello?"})
        while (await events.receive_json(timeout=5))["type"] != "answer_done":
            pass
        prompt = self.requests[-1]["messages"][0]["content"]
        self.assertNotIn("USER PROFILE", prompt)
        self.assertNotIn("Use the profile", prompt)
        self.assertIn("learned reference passages", prompt)
        await events.close()

    async def test_me_reports_operator(self):
        self.assertFalse((await self.call("GET", "/api/me", self.admin))["operator"])
        op = self.service[APP].store.add_operator("Anna")
        self.trust(op["id"], self.device_of(op["username"]))
        session = (await self.call("POST", "/api/login", data={"username": op["username"], "password": op["token"], "client": "extension"}))["token"]
        self.assertTrue((await self.call("GET", "/api/me", session))["operator"])

    async def test_deleting_an_account_deletes_its_devices(self):
        await self.member()
        uid = await self.uid("member")
        await self.call("DELETE", f"/api/admin/users/{uid}", self.admin)
        self.assertIsNone(self.service[APP].store.one("SELECT 1 FROM devices WHERE owner=?", (uid,)))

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
        await self.call("GET", "/api/me", member, status=401)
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
        for path in ("/api/health", "/api/cases"):
            await self.call("GET", path, status=401)
        with self.assertRaises(WSServerHandshakeError):
            await self.client.ws_connect("/ws/audio")
        await self.call("GET", "/api/admin/users", member, status=403)
        for setting in ({"endpoint": "http://test"}, {"llm": "other"}, {"speech": "base"}):
            await self.call("PUT", "/api/models", member, setting, status=403)
        stream = await self.socket("/ws/events?client=extension", member)
        await stream.receive_json()
        cid = (await self.call("POST", "/api/ask", member, {"text": "Member question"}))["case_id"]
        while (await stream.receive_json(timeout=3))["type"] != "answer_done":
            pass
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
                ws = await self.capture("/ws/audio", key)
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
        ws = await self.capture("/ws/audio", key)
        self.assertIn("ask the administrator", (await ws.receive_json())["error"])
        await ws.close()
        ws = await self.capture("/ws/audio", self.admin)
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
        ws = await self.capture("/ws/audio", member)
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
        resumed = await self.capture(f"/ws/audio?case_id={cid}", member)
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
        ws = await self.capture("/ws/text", key)
        ready = await ws.receive_json()
        cid = ready["case_id"]
        self.assertEqual((ready["type"], ready["mode"]), ("ready", "current"))
        self.assertTrue({"silence", "paragraph", "max_utter", "partial_every"} <= set(ready))
        self.assertTrue((await wait("recording"))["listening"])
        self.assertTrue((await self.call("GET", f"/api/cases/{cid}", key))["listening"])
        users = (await self.call("GET", "/api/admin/users", self.admin))["users"]
        self.assertEqual(next(u for u in users if u["username"] == "member")["extension"], "listening")
        second = await self.capture("/ws/text", key)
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
        ws = await self.capture(f"/ws/text?case_id={cid}", key)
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
                ws = await self.capture(path, key)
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
                # Support can start again at once, while the old call delivers its last words. It goes on in the
                # same case: Start support makes no new one.
                again = await self.capture(path, key)
                self.assertEqual((await again.receive_json())["case_id"], cid)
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
        ws = await self.capture("/ws/audio?codec=opus", key)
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
        # The typed text is not stored anywhere: the window's next event is the typing result.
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

    async def attach(self, key, name, data, content_type, status=200, query=""):
        form = aiohttp.FormData()
        form.add_field("file", data, filename=name, content_type=content_type)
        async with self.client.post("/api/attachments" + query, data=form, headers={"Authorization": "Bearer " + key}) as r:
            result = await r.json()
            self.assertEqual(r.status, status, result)
            return result

    @staticmethod
    def sample_video(frames=12):
        """A short WebM video with a picture that changes, as a browser records the screen (no sound)."""
        out = io.BytesIO()
        with av.open(out, "w", format="webm") as container:
            stream = container.add_stream("libvpx", rate=4)
            stream.width, stream.height, stream.pix_fmt = 320, 180, "yuv420p"
            for i in range(frames):
                picture = np.full((180, 320, 3), i * 20, np.uint8)
                for packet in stream.encode(av.VideoFrame.from_ndarray(picture, format="rgb24")):
                    container.mux(packet)
            for packet in stream.encode(None):
                container.mux(packet)
        return out.getvalue()

    async def test_a_question_carries_pictures_recordings_and_videos(self):
        key = await self.member()
        other = await self.member("other")
        self.service[APP].speech.name = "small.en"   # Recordings are heard with the loaded speech model.
        sound = io.BytesIO()
        with wave.open(sound, "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
            w.writeframes((np.sin(np.arange(16000) / 5) * 3000).astype(np.int16).tobytes())
        picture = await self.attach(key, "screen.png", b"\x89PNG\r\n\x1a\nfake", "image/png")
        self.assertEqual((picture["kind"], picture["name"]), ("image", "screen.png"))
        second = await self.attach(key, "second.jpg", b"\xff\xd8\xffjpeg", "image/jpeg")
        recording = await self.attach(key, "sound.webm", sound.getvalue(), "audio/webm")
        self.assertEqual(recording["kind"], "audio")
        video = await self.attach(key, "screen.webm", self.sample_video(), "video/webm")
        self.assertEqual(video["kind"], "video")
        # Only pictures, recordings and videos; pictures up to 5 MB, like everything the model sees.
        await self.attach(key, "notes.pdf", b"%PDF-1.4", "application/pdf", status=400)
        await self.attach(key, "huge.png", b"\x89PNG" + bytes(learning.IMAGE_LIMIT), "image/png", status=400)
        await self.attach(key, "empty.wav", b"", "audio/wav", status=400)
        await self.call("POST", "/api/attachments", key, {"file": "x"}, status=400)   # Not multipart.
        # Another account cannot use them; a file taken out is gone.
        await self.call("POST", "/api/ask", other, {"text": "Mine?", "attachments": [picture["id"]]}, status=400)
        dropped = await self.attach(key, "drop.png", b"\x89PNGdrop", "image/png")
        await self.call("DELETE", "/api/attachments/" + dropped["id"], key)
        await self.call("POST", "/api/ask", key, {"text": "", "attachments": [dropped["id"]]}, status=400)
        await self.call("POST", "/api/ask", key, {"text": "x", "attachments": ["a"] * 11}, status=400)
        await self.call("POST", "/api/ask", key, {"text": "First question"})
        await self.until(lambda: len(self.requests) >= 1)
        ids = [picture["id"], second["id"], recording["id"], video["id"]]
        await self.call("POST", "/api/ask", key, {"text": "What is on my screen?", "attachments": ids})
        await self.until(lambda: len(self.requests) >= 2)
        last = self.requests[-1]["messages"]
        self.assertEqual(last[-3:-1], [{"role": "user", "content": "First question"},
                                       {"role": "assistant", "content": "An answer."}], "the conversation goes along")
        content = last[-1]["content"]
        text, pictures = content[0]["text"], content[1:]
        self.assertTrue(text.startswith("What is on my screen?\n[Picture: screen.png] [Picture: second.jpg] "
                                        "[Recording: sound.webm] [Video: screen.webm]"), text)
        self.assertIn("Picture 1 is screen.png.", text)
        self.assertIn("The recording sound.webm. Transcript of the speech:\nA test question", text)
        self.assertIn("Pictures 3 to 6 are still frames of the video screen.webm, in order.", text)
        self.assertIn("screen.webm: This video has no sound", text)
        urls = [p["image_url"]["url"] for p in pictures]
        self.assertEqual(len(urls), 2 + learning.FRAMES)
        self.assertTrue(urls[0].startswith("data:image/png;base64,") and urls[1].startswith("data:image/jpeg;base64,"))
        self.assertTrue(all(u.startswith("data:image/jpeg;base64,/9j/") for u in urls[2:]), "video frames are JPEG")
        # The conversation keeps the question with the names of its files; the files themselves are gone.
        state = self.service[APP].state(self.service[APP].store.latest(await self.uid("member")))
        self.assertEqual(state["items"][-1]["question"], "What is on my screen?\n[Picture: screen.png] "
                         "[Picture: second.jpg] [Recording: sound.webm] [Video: screen.webm]")
        await self.until(lambda: not list(self.service[APP].uploads.iterdir()))
        await self.call("POST", "/api/ask", key, {"text": "Again", "attachments": [picture["id"]]}, status=400)
        # Files alone make a question too.
        alone = await self.attach(key, "only.png", b"\x89PNGonly", "image/png")
        await self.call("POST", "/api/ask", key, {"attachments": [alone["id"]]})
        await self.until(lambda: len(self.requests) >= 3)
        self.assertEqual(self.requests[-1]["messages"][-1]["content"][0]["text"], "[Picture: only.png]\n\nPicture 1 is only.png.")

    async def test_capture_on_the_website_goes_to_the_extension_of_the_same_account(self):
        key = await self.member()
        await self.call("POST", "/api/capture", key, {"kind": "image"}, status=409)   # No extension connected.
        old = await self.socket("/ws/events?client=extension&typing=1", key)   # An extension from before Capture.
        await old.receive_json()
        self.assertIn("too old", (await self.call("POST", "/api/capture", key, {"kind": "image"}, status=409))["error"])
        ext = await self.socket("/ws/events?client=extension&typing=1&capture=1", key)
        await ext.receive_json()
        window = await self.socket("/ws/events", key)   # The website's Questions & answers.
        await window.receive_json()
        theirs = await self.socket("/ws/events?client=extension&capture=1", self.admin)   # Another account's extension.
        await theirs.receive_json()
        await self.call("POST", "/api/capture", key, {"kind": "screen"}, status=400)
        await self.call("POST", "/api/capture", key, {"kind": "audio", "action": "stop"}, status=400)   # Which run?
        run = (await self.call("POST", "/api/capture", key, {"kind": "video"}))["run"]
        self.assertEqual(await ext.receive_json(timeout=1),   # One program, unless the entire screen is asked for.
                         {"type": "capture", "run": run, "kind": "video", "action": "start", "area": "window"})
        await self.call("POST", "/api/capture/done", key, {"run": run, "result": {"recording": True}})
        self.assertEqual(await window.receive_json(timeout=1), {"type": "capture_done", "run": run, "result": {"recording": True}})
        await self.call("POST", "/api/capture", key, {"kind": "video", "action": "stop", "run": run})
        self.assertEqual(await ext.receive_json(timeout=1),
                         {"type": "capture", "run": run, "kind": "video", "action": "stop", "area": "window"})
        clip = await self.attach(key, "screen.webm", self.sample_video(4), "video/webm")
        await self.call("POST", "/api/capture/done", key, {"run": run, "result": {"attachment": {
            "id": clip["id"], "kind": "image", "name": "renamed", "thumb": "data:image/jpeg;base64,AAAA"}}})
        self.assertEqual(await window.receive_json(timeout=1), {"type": "capture_done", "run": run, "result": {"attachment": {
            "id": clip["id"], "kind": "video", "name": "screen.webm", "size": clip["size"], "thumb": "data:image/jpeg;base64,AAAA"}}})
        await self.call("POST", "/api/capture/done", key, {"run": run, "result": {"error": "Chrome was not allowed to capture"}})
        self.assertEqual((await window.receive_json(timeout=1))["result"], {"error": "Chrome was not allowed to capture"})
        screen = (await self.call("POST", "/api/capture", key, {"kind": "image", "area": "screen"}))["run"]
        self.assertEqual(await ext.receive_json(timeout=1),
                         {"type": "capture", "run": screen, "kind": "image", "action": "start", "area": "screen"})
        await self.call("POST", "/api/capture", key, {"kind": "image", "area": "everything"})
        self.assertEqual((await ext.receive_json(timeout=1))["area"], "window", "anything else: one program")
        theirs_file = await self.attach(self.admin, "a.png", b"\x89PNGa", "image/png")
        await self.call("POST", "/api/capture/done", key, {"run": run, "result": {"attachment": {"id": theirs_file["id"]}}}, status=400)
        # An administrator viewing this account (View as) never captures its computer.
        uid = await self.uid("member")
        await self.call("POST", f"/api/capture?as={uid}", self.admin, {"kind": "image"}, status=403)
        for ws in (old, theirs):   # Nothing reached the old extension or the other account's.
            with self.assertRaises(asyncio.TimeoutError):
                await ws.receive_json(timeout=0.3)
        for ws in (old, ext, window, theirs):
            await ws.close()

    async def member_id(self):
        users = (await self.call("GET", "/api/admin/users", self.admin))["users"]
        return next(u["id"] for u in users if u["username"] == "member")

    async def test_admin_views_and_manages_a_users_cases_and_resets_password(self):
        key = await self.member()
        uid = await self.member_id()
        await self.call("POST", "/api/ask", key, {"text": "Hi there"})
        cases = (await self.call("GET", f"/api/admin/users/{uid}/cases", self.admin))["cases"]
        self.assertTrue(cases)
        cid = cases[0]["id"]
        detail = await self.call("GET", f"/api/admin/users/{uid}/cases/{cid}", self.admin)
        self.assertEqual(detail["items"][0]["question"], "Hi there")
        # A non-administrator cannot reach another account's cases.
        await self.call("GET", f"/api/admin/users/{uid}/cases", key, status=403)
        # The administrator resets the password: the old one stops working, the new one signs in.
        await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"password": "brand-new-pass"})
        await self.call("POST", "/api/login", data={"username": "member", "password": "private"}, status=401)
        fresh = await self.call("POST", "/api/login", data={"username": "member", "password": "brand-new-pass", "client": "extension"})
        self.assertTrue(fresh["token"])
        # The administrator deletes the account's case.
        await self.call("DELETE", f"/api/admin/users/{uid}/cases/{cid}", self.admin)
        await self.call("GET", f"/api/admin/users/{uid}/cases/{cid}", self.admin, status=404)

    async def test_admin_acts_as_another_account_and_members_cannot(self):
        key = await self.member()
        uid = await self.member_id()
        await self.call("POST", "/api/ask", key, {"text": "Member question"})
        # The administrator, viewing the member (?as=<id>), works inside their account: sees their cases
        # and conversation.
        self.assertTrue((await self.call("GET", f"/api/cases?as={uid}", self.admin))["cases"])
        # The live stream switches too: the admin's ?as socket gets the member's state and conversation.
        sock = await self.socket(f"/ws/events?as={uid}", self.admin)
        self.addAsyncCleanup(sock.close)
        first = await sock.receive_json()
        self.assertEqual(first["type"], "state")
        self.assertIn("Member question", [it["question"] for it in first["items"]])
        # Acting as the member, the admin starts a new session for them.
        new = (await self.call("POST", f"/api/cases?as={uid}", self.admin))["case_id"]
        self.assertIn(new, [c["id"] for c in (await self.call("GET", f"/api/cases?as={uid}", self.admin))["cases"]])
        # A non-administrator cannot act as anyone: ?as is ignored, so they only ever reach their own data.
        other = await self.member("intruder", "secret2")
        self.assertEqual((await self.call("GET", f"/api/cases?as={uid}", other))["cases"], [])

    async def test_a_recording_rolls_to_a_new_case_after_six_hours(self):
        key = await self.member()
        await self.call("PUT", "/api/models", self.admin, {"speech": ""})
        events = await self.socket("/ws/events?client=extension", key)
        self.addAsyncCleanup(events.close)
        await events.receive_json()

        async def wait(kind):
            while True:
                msg = await events.receive_json(timeout=3)
                if msg["type"] == kind:
                    return msg

        ws = await self.capture("/ws/text", key)
        cid = (await ws.receive_json())["case_id"]
        await wait("recording")
        await ws.send_json({"type": "final", "text": "First question?", "boundary": True})
        self.assertEqual((await wait("question"))["case_id"], cid)
        await wait("answer_done")
        # Seven hours later: the next utterance opens a fresh case and keeps recording. The hours count from Start
        # support (an earlier case continued is as old as it is), so the case's own age alone does not roll it.
        self.service[APP].store.write("UPDATE cases SET created=? WHERE id=?", (time.time() - 7 * 3600, cid))
        later = time.time() + 7 * 3600
        with patch("server.time.time", side_effect=lambda: later):
            await ws.send_json({"type": "final", "text": "Second question?", "boundary": True})
            new_cid = (await wait("state"))["case_id"]
        self.assertNotEqual(new_cid, cid)
        question = await wait("question")
        self.assertEqual((question["case_id"], question["text"]), (new_cid, "Second question?"))
        await wait("answer_done")
        self.assertFalse((await self.call("GET", f"/api/cases/{cid}", key))["listening"])
        self.assertTrue((await self.call("GET", f"/api/cases/{new_cid}", key))["listening"])
        await ws.close()

    async def test_text_reaches_the_extension_at_once(self):
        key = await self.member()
        # Extensions from before ask for batches. They now get each event as it happens too.
        for query in ("client=extension", "client=extension&batch=1"):
            with self.subTest(query=query):
                events = await self.socket("/ws/events?" + query, key)
                self.assertEqual((await events.receive_json())["type"], "state")
                ws = await self.capture("/ws/text", key)
                await ws.receive_json()
                received = [await events.receive_json(timeout=1)]
                for text in ("How", "How are"):
                    await ws.send_json({"type": "partial", "text": text})
                    received.append(await events.receive_json(timeout=0.5))  # Well under the old one second.
                await ws.send_json({"type": "final", "text": "How are you?", "boundary": True})
                while received[-1]["type"] != "answer_done":
                    received.append(await events.receive_json(timeout=0.5))
                # The first Start support makes the account's first case (its state); the next one continues it.
                first = query == "client=extension"
                self.assertEqual([e["type"] for e in received], ["state"] * first +
                                 ["recording", "partial", "partial", "question", "answer_delta", "answer_done"])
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
        ws = await self.capture("/ws/text", key)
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

    async def test_models_has_no_device_fields(self):
        cfg = await self.call("GET", "/api/models", self.admin)
        self.assertNotIn("service_password_set", cfg)
        self.assertNotIn("device_approval", cfg)

    async def test_device_start_gone(self):
        # No longer public, so an unauthenticated call is 401 like any other unknown API path; signed in, it is a 404.
        body = {"device_id": secrets.token_hex(8), "device_info": "Chrome 142 · Linux",
                "password": "service-pass", "client": "extension"}
        async with self.client.post("/api/device/start", json=body,
                                    headers={"Authorization": "Bearer " + self.admin}) as response:
            self.assertEqual(response.status, 404)
        async with self.client.post("/api/device/start", json=body) as response:
            self.assertEqual(response.status, 401)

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
        ws = await self.capture("/ws/audio", member)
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

    async def test_claude_code_answers_for_approved_accounts(self):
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
            self.service[APP].store.save_analysis(self.service[APP].store.write(
                "INSERT INTO knowledge(owner,created,kind,title) VALUES (1,0,'text','Bikes')").lastrowid, "Bikes", "", "I fix bikes.")
            await self.call("PUT", "/api/models", self.admin, {"llm": "claude-code:claude-sonnet-5-5"})
            events = await self.socket("/ws/events?client=extension", self.admin)
            self.addAsyncCleanup(events.close)
            await events.receive_json()

            async def ask(key, text, socket=events):
                await self.call("POST", "/api/ask", key, {"text": text})
                while True:
                    msg = await socket.receive_json(timeout=10)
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
            self.assertNotIn("ANTHROPIC_API_KEY", ran["env"])
            self.assertNotIn("ADMIN_PASSWORD", ran["env"])
            self.assertEqual(ran["cwd"], str(path / "claude-code" / "work"))
            self.assertEqual(list((path / "claude-code").glob("*.txt")), [])  # The profile file is gone.

            member = await self.member()
            self.assertEqual((await self.call("GET", "/api/models/llm", member))["models"], choices)
            await self.call("PUT", "/api/models", member, {"llm": choices[-1]}, status=403)
            member_events = await self.socket("/ws/events?client=extension", member)
            self.addAsyncCleanup(member_events.close)
            await member_events.receive_json()
            msg = await ask(member, "Hello", member_events)
            self.assertEqual(msg["type"], "answer_done", msg)
            ran = json.loads(record.read_text())
            self.assertEqual(ran["env"]["CLAUDE_CODE_OAUTH_TOKEN"], "test-token")
            self.assertNotIn("ANTHROPIC_API_KEY", ran["env"])
            self.assertNotEqual(ran["env"]["CLAUDE_CONFIG_DIR"], str(path / "claude-code"))
            self.assertNotIn("I fix bikes.", ran["system"])
            self.assertEqual(ran["stdin"], "Hello")
            with patch.dict(os.environ, CLAUDE_CODE_OAUTH_TOKEN=""):
                self.assertEqual((await self.call("GET", "/api/models/llm", member))["models"], ["sample"])
                msg = await ask(member, "Still there?", member_events)
                self.assertEqual(msg["type"], "answer_error")
                self.assertIn("CLAUDE_CODE_OAUTH_TOKEN", msg["error"])

            await self.call("PUT", "/api/models", self.admin, {"llm": "claude-code:claude-haiku-5-5"})
            failed = await ask(member, "Again?", member_events)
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
            for key in (self.admin, member):
                self.assertEqual((await self.call("GET", "/api/models/llm", key))["models"], choices[1:])
            # Revoking the approval also ends the member's access to the shared Claude models.
            uid = (await self.call("GET", "/api/me", member))["id"]
            await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"status": "pending"})
            await self.call("GET", "/api/models/llm", member, status=401)
            await self.call("POST", "/api/ask", member, {"text": "Again?"}, status=401)
        with patch.dict(os.environ, CLAUDE_CODE_OAUTH_TOKEN=""):
            await self.call("GET", "/api/models/llm", self.admin, status=502)

    async def test_chatgpt_device_login_answers_and_learning(self):
        app = self.service[APP]
        fake = Path(self.dir.name) / "fake-codex"
        fake.write_text(f"#!{sys.executable}\n" + """import json, os, sys, time
from pathlib import Path
home = Path(os.environ["CODEX_HOME"])
args = sys.argv[1:]
if args[0] == "login":
    assert args[-2:] == ["-c", 'cli_auth_credentials_store="file"'], args
    args = args[:-2]
if args == ["login", "status"]:
    if (home / "auth.json").exists():
        print("Logged in using ChatGPT")
        sys.exit(0)
    sys.exit(1)
if args == ["login", "--device-auth"]:
    # The test answers for the person at ChatGPT: a token, or "deny".
    answer = Path(__file__).with_name("device-answer")
    print("ABCD-12345", flush=True)
    while not answer.exists():
        time.sleep(0.01)
    token = answer.read_text()
    answer.unlink()
    if token == "deny":
        sys.exit(1)
    (home / "auth.json").write_text(token)
    sys.exit(0)
assert args[0] == "exec" and "-" == args[-1] and "--ephemeral" in args
assert "read-only" in args and "shell_tool" in args and "--ignore-user-config" in args
assert "OPENAI_API_KEY" not in os.environ
system = next(x for x in args if x.startswith("model_instructions_file="))
instructions = Path(json.loads(system.split("=", 1)[1])).read_text()
prompt = sys.stdin.read()
if prompt == "Reply with OK.":
    text = "OK"
elif "--image" in args:
    assert "You study material" in instructions and "Study this picture" in prompt
    assert Path(args[args.index("--image") + 1]).read_bytes() == b"picture"
    assert "-m" not in args
    text = "TITLE: Diagram\\nSUMMARY: Blue team.\\nNOTES:\\nCobalt team."
else:
    assert "Cobalt team" in instructions and "Which team?" in prompt
    assert args[args.index("-m") + 1] == "test-gpt"
    text = "The Cobalt team."
print(json.dumps({"type":"item.completed","item":{"type":"agent_message","text":text}}))
print(json.dumps({"type":"turn.completed"}))
""")
        fake.chmod(0o700)
        app.codex.cli = str(fake)
        member = await self.member()
        route = "/api/models/codex/login"
        await self.call("GET", route, member, status=403)
        await self.call("POST", route, member, status=403)
        await self.call("POST", "/api/models/codex/check", member, status=403)
        await self.call("PUT", "/api/models", self.admin, {"llm": "codex:default"}, status=400)
        answer = fake.with_name("device-answer")

        async def finish(token):   # The person at ChatGPT signs in (or not); the CLI then exits.
            answer.write_text(token)
            while app.codex.login_proc.returncode is None:
                await asyncio.sleep(0.01)
            return await self.call("GET", route, self.admin)

        pending = await self.call("POST", route, self.admin)
        self.assertEqual(pending["code"], "ABCD-12345")
        self.assertEqual(await self.call("POST", route, self.admin), pending)
        self.assertEqual(await self.call("GET", route, self.admin), pending)
        app.codex.home.mkdir(parents=True)
        app.codex.home.joinpath("models_cache.json").write_text(json.dumps({"models": [
            {"slug": "test-gpt", "visibility": "list"}, {"slug": "hidden", "visibility": "hide"}]}))
        self.assertEqual(await finish("first-token"), {"connected": True, "signed_in": True})
        self.assertEqual(app.codex.home.joinpath("auth.json").read_text(), "first-token")
        self.assertFalse(app.codex.staging.exists())
        # Connected, a plain Connect does nothing; Replace GPT token signs in again.
        self.assertEqual(await self.call("POST", route, self.admin), {"connected": True})
        await self.call("POST", route, member, {"replace": True}, status=403)
        self.assertEqual((await self.call("POST", route, self.admin, {"replace": True}))["code"], "ABCD-12345")
        # While the new sign-in waits, and after it is abandoned, the token in use stays.
        self.assertEqual(app.codex.home.joinpath("auth.json").read_text(), "first-token")
        self.assertEqual(await finish("deny"), {"connected": True, "failed": True})
        self.assertEqual(app.codex.home.joinpath("auth.json").read_text(), "first-token")
        await self.call("POST", route, self.admin, {"replace": True})
        self.assertEqual(await finish("second-token"), {"connected": True, "signed_in": True})
        self.assertEqual(app.codex.home.joinpath("auth.json").read_text(), "second-token")
        self.assertTrue(app.codex.home.joinpath("models_cache.json").exists())
        self.assertFalse(app.codex.staging.exists())
        self.assertEqual(await self.call("GET", route, self.admin), {"connected": True})
        self.assertTrue((await self.call("POST", "/api/models/codex/check", self.admin))["ok"])
        self.assertEqual((await self.call("GET", "/api/models/llm", member))["models"],
                         ["sample", "codex:default", "codex:test-gpt"])
        await self.call("PUT", "/api/models", self.admin, {"llm": "codex:test-gpt"})
        await self.learn(member, model="codex:default", files=[("chart.png", b"picture", "image/png")])
        [item] = await self.learned(member)
        self.assertEqual(item["status"], "ready", item)
        case = await self.call("POST", "/api/ask", member, {"text": "Which team?"})
        await asyncio.gather(*(task for _, task in list(app.answers.values())))
        turn = (await self.call("GET", f"/api/cases/{case['case_id']}", member))["items"][-1]
        self.assertEqual(turn["answer"], "The Cobalt team.", turn)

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
        ws = await self.capture("/ws/audio", key)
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

    async def test_casual_typing_is_set_on_the_service_device(self):
        member = await self.member()
        events = await self.socket("/ws/events?client=extension&typing=1", member)
        self.assertIs((await events.receive_json(timeout=5))["casual"], False)   # Off unless turned on.
        await self.call("PUT", "/api/models", member, {"casual": True}, status=403)
        for wrong in ({"casual": 1}, {"casual": "true"}, {"casual": None}):
            await self.call("PUT", "/api/models", self.admin, wrong, status=400)
        await self.call("PUT", "/api/models", self.admin, {"casual": True})
        self.assertEqual(await events.receive_json(timeout=5), {"type": "typing_style", "casual": True})
        self.assertIs((await self.call("GET", "/api/models", self.admin))["casual"], True)
        later = await self.socket("/ws/events?client=extension&typing=1", member)
        self.assertIs((await later.receive_json(timeout=5))["casual"], True)   # An extension that connects later hears it.
        await self.call("PUT", "/api/models", self.admin, {"casual": False})
        self.assertEqual(await events.receive_json(timeout=5), {"type": "typing_style", "casual": False})
        await events.close()
        await later.close()

    async def test_translation_models_can_translate(self):
        self.assertEqual(speech.translation_models(["tiny.en", "tiny", "large-v3", "large-v3-turbo", "turbo", "distil-large-v3", "medium"]),
                         ["tiny", "large-v3", "medium"])
        self.service[APP].translator = translator = speech.SpeechModels("large-v3")
        translator.choices = speech.translation_models(translator.choices)
        self.assertIn("large-v3", translator.choices)
        self.assertFalse(any(n.endswith(".en") or "turbo" in n or "distil" in n for n in translator.choices))

    async def test_windows_download_is_for_every_account(self):
        # Each account's website has Download for Windows in its top bar; the administrator's too.
        member = await self.member()
        size = (await self.call("GET", "/api/downloads", member))["windows"]["bytes"]
        self.assertEqual((await self.call("GET", "/api/downloads", self.admin))["windows"]["bytes"], size)
        async with self.client.get("/download/windows.zip") as response:
            self.assertEqual(response.status, 401, "not without signing in")
        async with self.client.get("/download/windows.zip", headers={"Authorization": "Bearer " + member}) as response:
            self.assertEqual(response.status, 200)
            archive = zipfile.ZipFile(io.BytesIO(await response.read()))
        names = archive.namelist()
        for name in ("vca_windows.py", "voice_core.py", "win_input.py", "install.bat", "start.bat", "requirements.txt"):
            self.assertIn("video-chat-windows/" + name, names)
        self.assertFalse([n for n in names if "test_" in n or "__pycache__" in n or n.startswith("video-chat-extension/")])
        self.assertEqual(json.loads(archive.read("video-chat-windows/config.json")),
                         {"serverUrl": str(self.client.make_url("")).rstrip("/")})
        self.assertEqual(sum(i.file_size for i in archive.infolist() if not i.filename.endswith("config.json")), size)
        # The extension (operator) build stays without the Windows app.
        names = (await self.operator_zip("Reception PC"))["names"]
        self.assertFalse([n for n in names if "windows" in n])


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
            if all(item["status"] != "learning" and item["id"] not in self.service[APP].lessons for item in items):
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
        self.assertIn("Reference from", system)
        await self.call("POST", "/api/ask", self.admin, {"text": "Is it open on Sundays?"})
        while (await events.receive_json(timeout=3))["type"] != "answer_done":
            pass
        self.assertIn("Sundays", self.requests[-1]["messages"][0]["content"])

        await self.call("DELETE", f"/api/knowledge/{items[1]['id']}", self.admin)
        self.assertEqual((await events.receive_json(timeout=3))["type"], "knowledge")
        self.assertEqual([i["id"] for i in await self.learned(self.admin)], [items[0]["id"]])
        await self.call("POST", "/api/ask", self.admin, {"text": "Where is the shop?"})
        while (await events.receive_json(timeout=3))["type"] != "answer_done":
            pass
        self.assertNotIn("Elm Street", self.requests[-1]["messages"][0]["content"])
        self.assertEqual(list((Path(self.dir.name) / "uploads").iterdir()), [])

    async def test_document_passages_answer_before_and_after_analysis_times_out(self):
        app = self.service[APP]
        started, finish = asyncio.Event(), asyncio.Event()
        original_stream = app.model_stream

        async def model_stream(user, model, messages, notes=False):
            if notes:
                started.set()
                await finish.wait()
                raise TimeoutError()
            async for delta in original_stream(user, model, messages):
                yield delta

        with patch.object(app, "model_stream", model_stream):
            content = ("A different project.\n" * 300 + "Cobalt cut runtime by 37 percent.").encode()
            await self.learn(self.admin, files=[("resume.txt", content, "text/plain")])
            await asyncio.wait_for(started.wait(), 2)
            [item] = (await self.call("GET", "/api/knowledge", self.admin))["items"]
            self.assertEqual(item["status"], "ready")
            for attempt in range(2):
                if attempt:
                    finish.set()
                    [item] = await self.learned(self.admin)
                    self.assertEqual(item["status"], "ready")
                    self.assertIn("timed out", item["error"])
                await self.call("POST", "/api/ask", self.admin, {"text": "How did Cobalt perform?"})
                await asyncio.gather(*(task for _, task in list(app.answers.values())))
                prompt = self.requests[-1]["messages"][0]["content"]
                self.assertIn("Reference from resume.txt", prompt)
                self.assertIn("Cobalt cut runtime by 37 percent.", prompt)
            await self.call("DELETE", f"/api/knowledge/{item['id']}", self.admin)
            self.assertEqual(app.store.one("SELECT count(*) FROM prompt_search WHERE prompt_search MATCH 'Cobalt'")[0], 0)

    async def test_insert_replaces_the_latest_answer(self):
        app = self.service[APP]
        await self.call("POST", "/api/insert", self.admin, {"text": "Too soon."}, status=409)   # No question yet.
        case = (await self.call("POST", "/api/ask", self.admin, {"text": "First?"}))["case_id"]
        await asyncio.gather(*(task for _, task in list(app.answers.values())))
        await self.call("POST", "/api/ask", self.admin, {"text": "How do you add two numbers?"})
        await asyncio.gather(*(task for _, task in list(app.answers.values())))
        await self.call("POST", "/api/insert", self.admin, {"text": "   ", "case_id": case}, status=400)
        result = await self.call("POST", "/api/insert", self.admin, {"text": "I just add them.", "case_id": case})
        first, second = (await self.call("GET", f"/api/cases/{case}", self.admin))["items"]
        self.assertEqual((first["answer"], second["answer"]), ("An answer.", "I just add them."))
        self.assertEqual((second["id"], second["done"], second["error"]), (result["id"], 1, ""))
        # Program code is kept line for line in a fenced block, so every window shows it as code.
        code = "def add(a, b):\n    return a + b\n"
        await self.call("POST", "/api/insert", self.admin, {"text": code})
        last = (await self.call("GET", f"/api/cases/{case}", self.admin))["items"][-1]
        self.assertEqual(last["answer"], "```\ndef add(a, b):\n    return a + b\n```")
        # Another account's case is not found.
        member = await self.member()
        await self.call("POST", "/api/insert", member, {"text": "Mine.", "case_id": case}, status=404)

    async def test_insert_stops_an_answer_being_written(self):
        app = self.service[APP]
        started = asyncio.Event()

        async def model_stream(user, model, messages, notes=False):
            yield "Half an ans"
            started.set()
            await asyncio.sleep(60)
            yield "wer."

        with patch.object(app, "model_stream", model_stream):
            case = (await self.call("POST", "/api/ask", self.admin, {"text": "Slow?"}))["case_id"]
            await asyncio.wait_for(started.wait(), 2)
            await self.call("POST", "/api/insert", self.admin, {"text": "Fast.", "case_id": case})
        self.assertEqual(app.answers, {})
        [turn] = (await self.call("GET", f"/api/cases/{case}", self.admin))["items"]
        self.assertEqual((turn["answer"], turn["done"], turn["error"]), ("Fast.", 1, ""))

    async def test_a_new_question_stops_the_answer_being_written(self):
        """Another answer asked for while one is written (a new question, Generate Answer or Ask) stops the first:
        what it wrote so far is kept, marked as stopped, and the new answer is written. Other cases go on."""
        app = self.service[APP]
        started = asyncio.Event()

        async def model_stream(user, model, messages, notes=False):
            asked = messages[-1]["content"]
            yield "Half an ans" if asked == "Slow?" else "Answer to " + asked
            started.set()
            if asked in ("Slow?", "Elsewhere?"):
                await asyncio.sleep(60)
            yield "."

        with patch.object(app, "model_stream", model_stream):
            other = (await self.call("POST", "/api/ask", self.admin, {"text": "Elsewhere?"}))["case_id"]
            await asyncio.wait_for(started.wait(), 2)
            case = (await self.call("POST", "/api/cases", self.admin, {}))["case_id"]
            started.clear()
            await self.call("POST", "/api/ask", self.admin, {"text": "Slow?", "case_id": case})
            await asyncio.wait_for(started.wait(), 2)
            await self.call("POST", "/api/ask", self.admin, {"text": "Next?", "case_id": case})
            for _ in range(100):
                items = (await self.call("GET", f"/api/cases/{case}", self.admin))["items"]
                if items[-1]["done"]:
                    break
                await asyncio.sleep(0.02)
            first, second = items
            self.assertEqual((first["answer"], first["done"], first["error"]),
                             ("Half an ans", 1, "Stopped for the next question"))
            self.assertEqual((second["answer"], second["error"]), ("Answer to Next?.", ""))
            self.assertEqual([cid for cid, _ in app.answers.values()], [other], "the other case's answer goes on")
            app.cancel_answers(other)

    def test_code_is_told_from_speech(self):
        for code in ["def add(a, b):\n    return a + b", "for (let i = 0; i < n; i++) {\n  sum += i;\n}", "x = 5",
                     'print("hi")', "SELECT id, name FROM users WHERE id = 1;", "const f = (a) => a * 2;",
                     "import os\nimport sys\n\nprint(os.getcwd())", "if x > 3:\n    y = 2\nelse:\n    y = 1"]:
            self.assertTrue(looks_like_code(code), code)
        for speech in ["I would use a for loop here.", "Hello, my name is Luca.", "For example, the cache keeps ten items.",
                       "I think we should retry the request.\nThen we check the status field.", "Sure: I can start on Monday.",
                       "I led a team of five engineers (two seniors).", "import costs went up last year"]:
            self.assertFalse(looks_like_code(speech), speech)
        self.assertEqual(inserted_answer("  Plain words.  "), "Plain words.")
        self.assertEqual(inserted_answer("```js\nx = 1\n```"), "```js\nx = 1\n```")   # Already fenced.

    async def test_learning_refuses_what_it_cannot_learn(self):
        member = await self.member()
        await self.learn(self.admin, "  ", status=400)
        result = await self.learn(self.admin, "http://127.0.0.1:9/secret", status=400)
        self.assertIn("Private", result["error"])
        await self.learn(self.admin, "http://169.254.169.254/latest", status=400)
        await self.learn(self.admin, files=[("tool.exe", b"MZ", "application/octet-stream")], status=400)
        await self.learn(self.admin, files=[("big.png", b"x" * (5 * 1024 * 1024 + 1), "image/png")], status=400)
        result = await self.learn(member, "Facts", model="claude-code:claude-opus-5-5", status=502)
        self.assertIn("CLAUDE_CODE_OAUTH_TOKEN", result["error"])
        await self.learn(member, "Facts", model="claude-code:unknown", status=400)
        await self.call("POST", "/api/knowledge", self.admin, {"text": "json"}, status=400)
        self.assertEqual((await self.call("GET", "/api/knowledge", self.admin))["items"], [])
        self.assertEqual(list((Path(self.dir.name) / "uploads").iterdir()), [])
        # A name that resolves to a private address is refused when it is fetched.
        await self.learn(self.admin, "http://localhost:9/secret")
        [item] = await self.learned(self.admin)
        self.assertEqual(item["status"], "failed")
        self.assertIn("not a public address", item["error"])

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
        member = await self.member()
        with patch.dict(os.environ, CLAUDE_CODE_OAUTH_TOKEN="test-token"), patch("server.CLAUDE_BIN", str(fake)), \
                patch("server.CLAUDE_DIR", path / "claude-code"):
            model = "claude-code:claude-haiku-5-5"
            for selection in (model, ""):
                if not selection:
                    await self.call("PUT", "/api/models", self.admin, {"llm": model})
                await self.learn(member, files=[("red.png", b"\x89PNGred", "image/png")], model=selection)
                item = (await self.learned(member))[0]
                self.assertEqual((item["status"], item["title"], item["summary"], item["model"]),
                                 ("ready", "Red square", "A red square.", model), item)
            self.assertEqual(await self.learned(self.admin), [])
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

    async def test_older_notes_are_retrievable_within_the_answer_budget(self):
        store, uid = self.service[APP].store, (await self.call("GET", "/api/me", self.admin))["id"]
        for n in range(8):
            kid = store.write("INSERT INTO knowledge(owner,created,kind) VALUES (?,?,'text')", (uid, n)).lastrowid
            store.save_analysis(kid, f"Item {n}", "s", f"fact{n} " + "x" * 2900)
        items = (await self.call("GET", "/api/knowledge", self.admin))["items"]
        used = [i["title"] for i in items if i["used"]]
        self.assertEqual(used, [f"Item {n}" for n in reversed(range(8))])
        text = store.knowledge(uid, learning.PROMPT_BUDGET)
        self.assertLessEqual(len(text), learning.PROMPT_BUDGET)
        self.assertIn("fact7", text)
        self.assertNotIn("fact3", text)
        text = store.knowledge(uid, learning.PROMPT_BUDGET, 'What is "fact3"? OR *')
        self.assertIn("fact3", text)
        self.assertNotIn("fact7", text)
        other = await self.member()
        other_uid = (await self.call("GET", "/api/me", other))["id"]
        self.assertEqual(store.knowledge(other_uid, learning.PROMPT_BUDGET, "fact3"), "")
        store.write("DELETE FROM knowledge WHERE owner=? AND title='Item 3'", (uid,))
        self.assertNotIn("fact3", store.knowledge(uid, learning.PROMPT_BUDGET, "fact3"))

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
