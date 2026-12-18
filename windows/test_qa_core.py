"""Run from windows with: python -m unittest test_qa_core. Needs numpy and websockets. Not part of the download.

ServiceTest runs only when VCA_TEST_SERVICE names a service device to test against, signed in as admin with the
password in VCA_TEST_PASSWORD, whose speech and model are fakes (it loads speech model small.en and points answers
at VCA_TEST_LLM). It signs in, follows events, asks, inserts, and runs Start support (no password) with audio.
"""
import importlib.abc
import importlib.machinery
import json
import os
import queue
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

os.environ.setdefault("VCA_HOME", tempfile.mkdtemp())  # Before voice_core: its settings and device ID go here.

import numpy as np  # noqa: E402

import qa_core  # noqa: E402
from qa_core import Conversation, answer_blocks, conversation_file, conversation_text, inline_spans  # noqa: E402
from voice_core import ServiceClient, ServiceError  # noqa: E402


class Answers(unittest.TestCase):
    def test_markup_and_lists(self):
        blocks = answer_blocks("I check **idempotency** first.\n\n1. **Check:** the `status` field.\n2. Retry.\n"
                               "- *Example*: <img src=x>\n## Next")
        self.assertEqual([b["kind"] for b in blocks], ["p", "ol", "ul", "h"])
        self.assertEqual(blocks[1]["start"], 1)
        self.assertEqual(blocks[1]["items"], ["**Check:** the `status` field.", "Retry."])
        self.assertEqual(inline_spans(blocks[1]["items"][0]),
                         [("Check:", "strong"), (" the ", None), ("status", "code"), (" field.", None)])
        self.assertEqual(inline_spans(blocks[2]["items"][0]), [("Example", "em"), (": <img src=x>", None)])

    def test_fenced_code_is_kept_line_for_line(self):
        code = "def add(a, b):\n    # *not* emphasis, - not a list\n\n    return a + b"
        blocks = answer_blocks("Here:\n```python\n" + code + "\n```\nDone.")
        self.assertEqual([b["kind"] for b in blocks], ["p", "code", "p"])
        self.assertEqual((blocks[1]["text"], blocks[1]["language"]), (code, "python"))
        open_block = answer_blocks("```\nx = 1\n<b>y</b>")  # Never closed: code to the end.
        self.assertEqual(open_block, [{"kind": "code", "language": "", "text": "x = 1\n<b>y</b>"}])

    def test_conversation_as_text(self):
        when = time.mktime((2026, 12, 9, 12, 0, 0, 0, 0, -1))
        text = conversation_text(7, when, [{"question": "Q1", "answer": "A1"}, {"question": "Q2", "error": "Timed out"}])
        self.assertEqual(text, "Case 7 — 2026-12-09\n\nQ: Q1\nA: A1\n\nQ: Q2\nA: (no answer: Timed out)\n")
        self.assertEqual(conversation_file(None, when), "conversation-new-2026-12-09.txt")


class Conversations(unittest.TestCase):
    def test_events_build_the_conversation(self):
        c = Conversation()
        self.assertEqual(c.apply({"type": "state", "case_id": 4, "items": [
            {"id": 1, "question": "Old?", "answer": "Yes.", "done": 1, "error": ""}], "draft": "", "partial": "",
            "listening": False, "mode": "manual", "sentences": 5, "cps": 9}), "all")
        self.assertEqual((c.mode, c.sentences, c.cps), ("manual", 5, 9))
        self.assertEqual(c.apply({"type": "partial", "case_id": 4, "text": "How do"}), "live")
        self.assertEqual(c.apply({"type": "draft", "case_id": 4, "text": "How do you"}), "live")
        self.assertEqual((c.draft, c.partial, c.said), ("How do you", "", "How do you"))
        self.assertIsNone(c.apply({"type": "partial", "case_id": 9, "text": "another case"}))
        c.apply({"type": "question", "case_id": 4, "id": 2, "text": "How do you add?"})
        self.assertEqual(c.said, "")
        c.apply({"type": "question", "case_id": 4, "id": 3, "text": "Typed", "keep_draft": True})
        c.apply({"type": "partial", "case_id": 4, "text": "still"})
        c.apply({"type": "question", "case_id": 4, "id": 4, "text": "Asked", "keep_draft": True})
        self.assertEqual(c.said, "still")
        self.assertEqual(c.apply({"type": "answer_delta", "case_id": 4, "id": 2, "delta": "Use "}), "item")
        c.apply({"type": "answer_delta", "case_id": 4, "id": 2, "delta": "plus."})
        c.apply({"type": "answer_done", "case_id": 4, "id": 2})
        c.apply({"type": "answer_error", "case_id": 4, "id": 3, "error": "Answer interrupted"})
        self.assertEqual([(i["answer"], i["done"], i["error"]) for i in c.items[1:3]],
                         [("Use plus.", True, ""), ("", True, "Answer interrupted")])
        self.assertEqual(c.apply({"type": "recording", "case_id": 4, "listening": True}), "listening")
        self.assertTrue(c.listening)
        self.assertEqual(c.apply({"type": "mode", "mode": "paragraph"}), "settings")
        self.assertEqual(c.apply({"type": "typing_speed", "cps": 0}), "settings")
        self.assertEqual(c.cps, 0)
        c.apply({"type": "state", "case_id": None, "items": []})
        self.assertEqual((c.case_id, c.items, c.listening), (None, [], False))


class Settings(unittest.TestCase):
    def test_saved_without_the_password_and_kept_in_range(self):
        path = Path(tempfile.mkdtemp()) / "qa.json"
        settings = qa_core.load_settings(path)
        settings.update(token="session", opacity=0.05, theme="light", password="never")
        qa_core.save_settings(settings, path)
        saved = json.loads(path.read_text("utf-8"))
        self.assertNotIn("password", saved)
        self.assertEqual(saved["token"], "session")
        again = qa_core.load_settings(path)
        self.assertEqual((again["theme"], again["opacity"]), ("light", qa_core.MIN_OPACITY))

    def test_spacing_is_kept_in_range(self):
        path = Path(tempfile.mkdtemp()) / "qa.json"
        self.assertEqual(qa_core.load_settings(path)["spacing"], 12)
        for saved, loaded in ((20, 20), (500, qa_core.SPACING[1]), (-3, qa_core.SPACING[0]), ("wide", 12)):
            path.write_text(json.dumps({"spacing": saved}), "utf-8")
            self.assertEqual(qa_core.load_settings(path)["spacing"], loaded)

    def test_question_size_and_auto_fit_are_kept(self):
        path = Path(tempfile.mkdtemp()) / "qa.json"
        fresh = qa_core.load_settings(path)
        self.assertEqual((fresh["auto_fit"], fresh["question_size"]), (True, 40))
        for saved, loaded in ((25, 25), (99, qa_core.QUESTION_SIZE[1]), (1, qa_core.QUESTION_SIZE[0]), ("big", 40)):
            path.write_text(json.dumps({"question_size": saved, "auto_fit": False}), "utf-8")
            settings = qa_core.load_settings(path)
            self.assertEqual((settings["question_size"], settings["auto_fit"]), (loaded, False))

    def test_view_gives_the_room_to_the_question_then_the_answer(self):
        conv = qa_core.Conversation()
        self.assertEqual(conv.view, "question")
        conv.apply({"type": "state", "case_id": 1, "items": []})
        conv.apply({"type": "partial", "case_id": 1, "text": "how do you"})
        self.assertEqual(conv.view, "question")
        conv.apply({"type": "question", "case_id": 1, "id": 5, "text": "How do you test it?"})
        self.assertEqual(conv.view, "question", "asked, its answer not here yet")
        conv.apply({"type": "answer_delta", "case_id": 1, "id": 5, "delta": "With"})
        self.assertEqual(conv.view, "answer", "the answer comes: the question is one line")
        conv.apply({"type": "partial", "case_id": 1, "text": "and then"})
        self.assertEqual(conv.view, "answer", "words while the answer is written do not take the room")
        conv.apply({"type": "answer_done", "case_id": 1, "id": 5})
        self.assertEqual(conv.view, "answer")
        conv.apply({"type": "partial", "case_id": 1, "text": "and then"})
        self.assertEqual(conv.view, "answer", "the same words again are not new")
        conv.apply({"type": "partial", "case_id": 1, "text": "and then what"})
        self.assertEqual(conv.view, "question", "new words after the answer: the question takes the room")
        conv.apply({"type": "question", "case_id": 1, "id": 6, "text": "And then what?"})
        conv.apply({"type": "answer_error", "case_id": 1, "id": 6, "error": "Failed"})
        self.assertEqual(conv.view, "answer", "an error is shown as the answer")
        # Restored: an answered question with nothing said shows the answer; with words said after it, the question.
        items = [{"id": 1, "question": "Q?", "answer": "A.", "done": True}]
        conv.apply({"type": "state", "case_id": 2, "items": items})
        self.assertEqual(conv.view, "answer")
        conv.apply({"type": "state", "case_id": 2, "items": items, "partial": "so"})
        self.assertEqual(conv.view, "question")
        conv.apply({"type": "state", "case_id": 2, "items": [{"id": 1, "question": "Q?"}]})
        self.assertEqual(conv.view, "question", "waiting for its answer")

    def test_level_is_only_shown(self):
        self.assertEqual(qa_core.level(np.zeros(1600, "<i2").tobytes()), 0.0)
        self.assertGreater(qa_core.level((np.ones(1600) * 8000).astype("<i2").tobytes()), 0.5)


class FakeSoundcard(importlib.abc.MetaPathFinder, importlib.abc.Loader):
    """`import soundcard` as on Windows: its first import sets up COM on the importing thread itself, and fails with
    "Error 0x100000001" (S_FALSE) when that thread has set it up already. Tracks com_ready per thread."""
    def __init__(self):
        self.com = threading.local()

    def com_ready(self):
        self.com.ready = True

    def find_spec(self, name, path=None, target=None):
        return importlib.machinery.ModuleSpec(name, self) if name == "soundcard" else None

    def create_module(self, spec):
        return None

    def exec_module(self, module):
        if getattr(self.com, "ready", False):
            raise RuntimeError("Error 0x100000001")
        speaker = SimpleNamespace(name="Speakers (Realtek)", player=lambda **_: Stream(play=lambda data: time.sleep(0.01)))
        loopback = SimpleNamespace(name="Speakers (Realtek)", isloopback=True, recorder=lambda **_: Stream(
            record=lambda numframes: (time.sleep(0.01), np.zeros((numframes, 1), np.float32))[1]))
        module.all_speakers = lambda: [speaker]
        module.default_speaker = lambda: speaker
        module.all_microphones = lambda include_loopback=False: [loopback] if include_loopback else []

    def __enter__(self):
        sys.modules.pop("soundcard", None)
        sys.meta_path.insert(0, self)
        self.patch = patch.object(qa_core, "com_ready", self.com_ready)
        self.patch.start()
        return self

    def __exit__(self, *exc):
        self.patch.stop()
        sys.meta_path.remove(self)
        sys.modules.pop("soundcard", None)


class Stream(SimpleNamespace):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class SpeakerSound(unittest.TestCase):
    """The speakers' sound works although each thread sets up COM (it must, on Windows): soundcard is imported first."""
    def in_thread(self, fn):
        result = {}
        thread = threading.Thread(target=lambda: result.update(value=fn()))
        thread.start()
        thread.join(5)
        return result.get("value")

    def test_speakers_are_listed(self):
        with FakeSoundcard():
            self.assertEqual(self.in_thread(qa_core.speaker_names), ["Speakers (Realtek)"])

    def test_speakers_are_captured(self):
        blocks, errors = queue.Queue(), []
        with FakeSoundcard():
            capture = qa_core.SpeakerCapture("", blocks.put, errors.append)
            try:
                block = blocks.get(timeout=5)
            except queue.Empty:
                block = None
            capture.stop()
        self.assertEqual(errors, [])
        self.assertEqual(len(block), qa_core.BLOCK * 2)


@unittest.skipUnless(os.getenv("VCA_TEST_SERVICE"), "set VCA_TEST_SERVICE to test against a service device")
class ServiceTest(unittest.TestCase):
    def setUp(self):
        self.password = os.environ.get("VCA_TEST_PASSWORD", "test-admin")
        self.client = ServiceClient(os.environ["VCA_TEST_SERVICE"])
        self.user = self.client.login("admin", self.password)
        settings = {"speech": "small.en"}
        if os.getenv("VCA_TEST_LLM"):
            settings["endpoint"] = os.environ["VCA_TEST_LLM"]
        self.client.json("PUT", "/api/models", settings)
        self.events, self.statuses, self.ended = queue.Queue(), [], threading.Event()
        self.stream = qa_core.EventStream(self.client, self.events.put, lambda ok, text: self.statuses.append(ok),
                                          self.ended.set)
        self.addCleanup(self.stream.stop)
        self.conv = Conversation()

    def until(self, test, seconds=10):
        """Apply events until test(event) is true; return that event."""
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            try:
                ev = self.events.get(timeout=max(0.01, end - time.monotonic()))
            except queue.Empty:
                break
            self.conv.apply(ev)
            if test(ev):
                return ev
        self.fail("no such event")

    def support(self):
        result, done = {}, threading.Event()
        support = qa_core.Support(self.client, lambda text: result.setdefault("waiting", text),
                                  lambda case_id: (result.__setitem__("ready", case_id), done.set()),
                                  lambda error: (result.__setitem__("end", error), done.set()))
        self.assertTrue(done.wait(15))
        return support, result

    def test_questions_answers_and_support(self):
        self.until(lambda ev: ev["type"] == "state")
        self.assertIn(True, self.statuses)
        self.client.json("POST", "/api/cases", {})
        case = self.until(lambda ev: ev["type"] == "state")["case_id"]
        self.client.json("POST", "/api/ask", {"text": "How do you add?", "case_id": case})
        tid = self.until(lambda ev: ev["type"] == "question")["id"]
        self.until(lambda ev: ev["type"] == "answer_done" and ev["id"] == tid)
        self.assertEqual(self.conv.item(tid)["answer"], "You use the **plus** sign.")

        # Insert: code becomes a fenced block, and the whole case comes again.
        self.client.json("POST", "/api/insert", {"text": "x = a + b\nprint(x)", "case_id": case})
        self.until(lambda ev: ev["type"] == "state")
        [block] = answer_blocks(self.conv.items[-1]["answer"])
        self.assertEqual((block["kind"], block["text"]), ("code", "x = a + b\nprint(x)"))

        # Start support asks no password (the sign-in had it), and opens a new case, as the extension's does; the
        # window follows it.
        support, result = self.support()
        self.assertIsInstance(result.get("ready"), int)
        self.until(lambda ev: ev["type"] == "state" and ev["case_id"] == result["ready"])
        self.until(lambda ev: ev["type"] == "recording" and ev["listening"])
        # Only one call per account: a second Start support (the extension's, say) is refused.
        second, refused = self.support()
        self.assertEqual(refused.get("end"), "Support is already running for this account")
        tone = (np.sin(np.arange(RATE := 16000) / RATE * 2 * np.pi * 220) * 0.3 * 32767).astype("<i2")
        silence = np.zeros(RATE, "<i2")
        for second_of_audio in (tone, tone, silence, silence, silence):
            for at in range(0, RATE, qa_core.BLOCK):
                support.send(second_of_audio[at:at + qa_core.BLOCK].tobytes())
                time.sleep(0.1)  # As it is captured: in real time.
        heard = self.until(lambda ev: ev["type"] == "question", 20)
        self.assertEqual(heard["text"], "How do you add two numbers?")
        ended = threading.Event()
        support.on_end = lambda error: (result.__setitem__("end", error), ended.set())
        support.stop()
        self.assertTrue(ended.wait(10))
        self.assertEqual(result["end"], "")
        self.until(lambda ev: ev["type"] == "recording" and not ev["listening"])

        # Signing out ends the stream, and says so.
        self.client.logout()
        self.assertTrue(self.ended.wait(10))


if __name__ == "__main__":
    unittest.main()
