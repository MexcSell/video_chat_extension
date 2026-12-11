"""ChatGPT-plan GPT models through the site's dedicated Codex CLI login."""
import asyncio
import base64
import contextlib
import json
import os
import re
import shutil
import signal
import tempfile
from pathlib import Path

PREFIX = "codex:"
# Sign-ins keep the token in the home's auth.json, the file a replacement moves into place.
FILE_STORE = ("-c", 'cli_auth_credentials_store="file"')
SETUP = "Connect ChatGPT in the administrator's Models card."
# Subnet Scout's answer-only CLI settings. No host tools are needed for Q&A or Learning.
TOOLS_OFF = ("shell_tool", "unified_exec", "code_mode_host", "apps", "plugins", "hooks", "multi_agent",
             "browser_use", "browser_use_external", "in_app_browser", "computer_use", "image_generation",
             "view_image", "goals", "tool_suggest", "skill_search", "sleep_tool", "shell_snapshot",
             "workspace_dependencies", "memories", "daemon_auto_start")


async def stop(proc):
    if proc and proc.returncode is None:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGKILL)
        await proc.wait()


class CodexProvider:
    def __init__(self, data_dir):
        self.home = (Path(data_dir) / "codex").resolve()
        # A sign-in runs in its own home. Its token replaces the one in use only once it has finished.
        self.staging = (Path(data_dir) / "codex-login").resolve()
        self.cli = shutil.which(os.getenv("CODEX_CLI", "codex"))
        self.env = {"CODEX_HOME": str(self.home), "HOME": str(self.home), "PATH": os.defpath + ":/usr/local/bin",
                    "NO_COLOR": "1", "LANG": "C.UTF-8"}
        self.turns = asyncio.Semaphore(2)
        self.login_lock = asyncio.Lock()
        self.login_proc = None
        self.code = ""

    async def start(self, *args, cwd=None, stdin=asyncio.subprocess.DEVNULL, home=None):
        if not self.cli:
            raise ValueError("Install the Codex CLI for the website service and restart it.")
        home = home or self.home
        env = {**self.env, "CODEX_HOME": str(home), "HOME": str(home)}
        return await asyncio.create_subprocess_exec(self.cli, *args, cwd=cwd or home, env=env,
            stdin=stdin, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, start_new_session=True)

    async def signed_in(self, home):
        """Whether the CLI in this home is signed in with a ChatGPT plan."""
        if not self.cli or not home.is_dir():
            return False
        proc = None
        try:
            proc = await self.start("login", "status", *FILE_STORE, home=home)
            output, _ = await asyncio.wait_for(proc.communicate(), 5)
            return not proc.returncode and b"logged in using chatgpt" in output.lower()
        except (OSError, TimeoutError):
            return False
        finally:
            await stop(proc)

    async def models(self):
        if not await self.signed_in(self.home):
            return []
        names = [PREFIX + "default"]
        try:
            cache = json.loads((self.home / "models_cache.json").read_text())
            for model in cache["models"]:
                if isinstance(model, dict) and model.get("visibility") == "list":
                    slug = model.get("slug")
                    if isinstance(slug, str) and re.fullmatch(r"[a-zA-Z0-9][\w.-]*", slug):
                        names.append(PREFIX + slug)
        except (OSError, ValueError, TypeError, KeyError):
            pass
        return list(dict.fromkeys(names))

    async def login(self, begin, replace=False):
        """Report or start a ChatGPT device sign-in. "signed_in" marks the answer that installed a new token.

        replace starts a new sign-in even while a token works. That token stays in use until the new sign-in
        finishes, so an abandoned or failed one changes nothing."""
        async with self.login_lock:
            proc = self.login_proc
            if proc and proc.returncode is None:
                return {"connected": False, "code": self.code}
            if proc:   # A sign-in ended since the last answer: install its token if it finished.
                self.login_proc, self.code = None, ""
                installed = not proc.returncode and await self.install()
                shutil.rmtree(self.staging, ignore_errors=True)
                if installed:
                    return {"connected": bool(await self.models()), "signed_in": True}
                return {"connected": bool(await self.models()), "failed": True}
            connected = bool(await self.models())
            if not begin or (connected and not replace):
                return {"connected": connected}
            shutil.rmtree(self.staging, ignore_errors=True)
            self.staging.mkdir(mode=0o700, parents=True)
            proc = await self.start("login", "--device-auth", *FILE_STORE, home=self.staging)
            try:
                async with asyncio.timeout(25):
                    async for line in proc.stdout:
                        clean = re.sub(rb"\x1b\[[0-9;]*m", b"", line).strip()
                        if re.fullmatch(rb"[A-Z0-9]{4,8}-[A-Z0-9]{4,8}", clean):
                            self.code = clean.decode()
                            self.login_proc = proc
                            return {"connected": False, "code": self.code}
                raise ValueError("OpenAI device sign-in could not start. Try connecting again.")
            finally:
                if proc is not self.login_proc:
                    await stop(proc)
                    shutil.rmtree(self.staging, ignore_errors=True)

    async def install(self):
        """Move a finished sign-in's token over the one in use. Other CLI state in the home is kept."""
        token = self.staging / "auth.json"
        if not token.is_file() or not await self.signed_in(self.staging):
            return False
        self.home.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.replace(token, self.home / "auth.json")   # Both are under the data folder: one atomic rename.
        return True

    async def close(self):
        await stop(self.login_proc)
        shutil.rmtree(self.staging, ignore_errors=True)

    async def reply(self, name, messages, timeout, effort="low"):
        if name not in await self.models():
            raise ValueError("This GPT model is unavailable. " + SETUP)
        async with self.turns, asyncio.timeout(timeout):
            with tempfile.TemporaryDirectory(prefix="video-chat-gpt-") as tmp:
                folder = Path(tmp)
                work = folder / "work"
                work.mkdir()
                instructions = folder / "instructions.txt"
                instructions.write_text(messages[0]["content"], encoding="utf-8")
                args = ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config",
                        "--ignore-rules", "-s", "read-only", "-c", "web_search=disabled", "-c",
                        f"model_reasoning_effort={json.dumps(effort)}", "-c", "model_instructions_file=" + json.dumps(str(instructions))]
                for feature in TOOLS_OFF:
                    args.extend(("--disable", feature))
                if name != PREFIX + "default":
                    args.extend(("-m", name.removeprefix(PREFIX)))
                prompt = messages[-1]["content"]
                if isinstance(prompt, list):
                    texts = []
                    for i, part in enumerate(prompt):
                        if part["type"] == "text":
                            texts.append(part["text"])
                        elif part["type"] == "image_url":
                            url = part["image_url"]["url"]
                            header, _, data = url.partition(",")
                            mime = re.fullmatch(r"data:image/(png|jpeg|gif|webp);base64", header)
                            if not mime:
                                raise ValueError("Unsupported image format")
                            path = folder / f"image-{i}.{mime[1]}"
                            path.write_bytes(base64.b64decode(data, validate=True))
                            args.extend(("--image", str(path)))
                    prompt = "\n".join(texts)
                if len(messages) > 2:
                    history = json.dumps(messages[1:-1], ensure_ascii=False)
                    prompt = f"Earlier conversation:\n{history}\n\nCurrent question:\n{prompt}"
                proc = await self.start(*args, "-", cwd=work, stdin=asyncio.subprocess.PIPE)
                try:
                    output, _ = await proc.communicate(prompt.encode())
                finally:
                    await stop(proc)
            answer, error, done = "", "", False
            for line in output.split(b"\n"):
                try:
                    event = json.loads(line)
                except (ValueError, UnicodeError):
                    continue  # The CLI can also print startup diagnostics.
                if not isinstance(event, dict):
                    continue
                kind, item = event.get("type"), event.get("item") or {}
                if kind in ("item.started", "item.updated", "item.completed"):
                    if item.get("type") not in ("agent_message", "reasoning", "error"):
                        raise ValueError("GPT attempted a tool action during a text-only request.")
                    if kind == "item.completed" and item["type"] == "agent_message":
                        answer = item.get("text", "")
                elif kind == "turn.failed":
                    raise ValueError("GPT: " + str((event.get("error") or {}).get("message") or "request failed")[:400])
                elif kind == "error":
                    error = str(event.get("message") or "")[:400]
                elif kind == "turn.completed":
                    done = True
            if proc.returncode or not done or not answer:
                raise ValueError("GPT: " + (error or "The CLI ended without an answer. Check the service login."))
        yield answer
