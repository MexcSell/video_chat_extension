# Device-based Extension Access Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the extension's account sign-up/sign-in with one shared, hashed service password and device-based identity, where the admin approves devices automatically or manually.

**Architecture:** A device is a row in the existing `users` table keyed by a generated `device_id`. One new public endpoint `POST /api/device/start` checks the shared password, upserts the device, and either issues a session (auto-approval) or waits for the admin (manual-approval), reusing the existing sessions, `status='approved'` middleware gate, and sign-in-wait machinery. The admin console gains device management and two service settings.

**Tech Stack:** Python 3.12 / aiohttp / sqlite3 (server, `unittest.IsolatedAsyncioTestCase`); vanilla JS (extension MV3, console); Playwright for e2e.

**Spec:** [docs/superpowers/specs/2026-12-07-device-auth-design.md](../specs/2026-12-07-device-auth-design.md)

## Global Constraints

- Service password: a string of **1–256 characters**; stored as a scrypt hash via `storage.password_hash` (format `salt.key`); an empty stored value means the service is **closed** and `/api/device/start` returns **503**.
- `device_approval` setting is one of `"auto"` (default) or `"manual"`; seed `"auto"`.
- A device is identified by `device_id` (a `crypto.randomUUID()` persisted in `chrome.storage.local`, key `deviceId`) plus `device_info` (browser/OS string). **No IP address is used for identity.**
- The `authenticate` middleware's `status='approved'` gate must keep blocking `pending`/`declined` devices from every protected route; do not weaken it.
- The admin keeps its username/password login (`/api/login`); the `admin=1` row is never a device and is never deletable.
- This change is **additive**: `/api/signup`, `/api/login`, `approve_each`, and the existing account-based tests all stay (the spec's §9.2 removal is superseded by a pre-flight ruling, because the Windows desktop client in §3 needs accounts). The extension simply uses the device path; the console user list shows both account-members and devices.
- Resetting the service password does **not** sign out live device sessions.
- Recording stays disclosed: the popup `.recnote` note and `recorder.js` `setBanner` badge remain, and the capture guards (`isPassword` skip and the two others restored after commit 82a5d57) stay ON.
- Extension requires `minimum_chrome_version` 116 (manifest), so `navigator.userAgentData` is available.
- Server tests run from `server/` with `.venv/bin/python -m unittest test_server`; they use `TestClient` in-process (no server restart). The live `:8792` service restart for manual acceptance stays the owner's to trigger.

## Review Focus

- **Re-registration after cleared storage:** a new `device_id` from the same machine creates a **new** device row; the old row remains (Task 3 test `test_new_device_id_is_a_separate_device`).
- **Approval mode changed after devices exist:** switching `auto`→`manual` leaves already-approved devices working and makes only new devices wait (Task 3 test `test_switching_to_manual_only_affects_new_devices`).
- **Duplicate start from one device:** a second `/api/device/start` with the same `device_id` updates the existing row instead of creating a duplicate (Task 3 test `test_restart_same_device_updates_not_duplicates`).
- **Malformed registration input:** non-UUID `device_id`, empty or oversized `device_info` → 400 and no row created (Task 3 test `test_device_start_rejects_bad_input`).
- **Admin "view as" a device:** `GET /api/me?as=<device user id>` still resolves for the admin, so support tooling keeps working (Task 4 test `test_admin_can_view_as_a_device`).

---

## Task 1: Storage — device columns and service settings

**Files:**
- Modify: `server/storage.py` (the `ALTER TABLE users` migration block ~86-92 and the `settings` seeding block ~110-124)
- Test: `server/test_server.py` (new `StorageTest(unittest.TestCase)` near `LocalSizeTest`)

**Interfaces:**
- Produces: `users` columns `device_id TEXT` (unique where not null), `device_info TEXT NOT NULL DEFAULT ''`, `label TEXT NOT NULL DEFAULT ''`, `first_seen REAL NOT NULL DEFAULT 0`, `last_seen REAL NOT NULL DEFAULT 0`; `settings` rows `service_password`→`''`, `device_approval`→`'auto'`.

- [ ] **Step 1: Write the failing test**

```python
class StorageTest(unittest.TestCase):
    def test_device_schema_and_settings_defaults(self):
        with tempfile.TemporaryDirectory() as d:
            store = Store(Path(d), "stt", "http://llm", "model")
            cols = {r["name"] for r in store.db.execute("PRAGMA table_info(users)")}
            self.assertLessEqual({"device_id", "device_info", "label", "first_seen", "last_seen"}, cols)
            self.assertEqual(store.one("SELECT value FROM settings WHERE key='service_password'")[0], "")
            self.assertEqual(store.one("SELECT value FROM settings WHERE key='device_approval'")[0], "auto")
            store.db.execute("INSERT INTO users(username,verifier,speech,llm,device_id) VALUES ('d1','','s','l','x')")
            with self.assertRaises(sqlite3.IntegrityError):   # device_id is unique
                store.db.execute("INSERT INTO users(username,verifier,speech,llm,device_id) VALUES ('d2','','s','l','x')")
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd server && .venv/bin/python -m unittest test_server.StorageTest -v`
Expected: FAIL (missing columns / settings).

- [ ] **Step 3: Implement the migration**

Add the four non-key columns to the existing `for column, kind in (...)` tuple. After the loop add `self.db.execute("CREATE UNIQUE INDEX IF NOT EXISTS users_device ON users(device_id) WHERE device_id IS NOT NULL")`. In the settings block add `INSERT OR IGNORE INTO settings VALUES ('service_password','')` and `INSERT OR IGNORE INTO settings VALUES ('device_approval','auto')`.

- [ ] **Step 4: Run to verify it passes**

Run: `cd server && .venv/bin/python -m unittest test_server.StorageTest -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/storage.py server/test_server.py
git commit -m "feat(server): device columns and service settings in storage"
```

---

## Task 2: Server — service-password and approval-mode admin settings

**Files:**
- Modify: `server/server.py` (`configure` ~1063; the admin config GET that returns `audio_every`/`cps`/`casual` ~1010)
- Test: `server/test_server.py` (`AssistantTest`)

**Interfaces:**
- Produces: `PUT /api/models {"service_password": str}` stores `password_hash(str)`; `PUT /api/models {"device_approval": "auto"|"manual"}` stores the value; the admin config GET returns `"service_password_set": bool` (never the value) and `"device_approval": str`.

- [ ] **Step 1: Write the failing test**

```python
async def test_admin_sets_service_password_and_approval_mode(self):
    cfg = await self.call("GET", "/api/models", self.admin)
    self.assertEqual(cfg["service_password_set"], False)
    self.assertEqual(cfg["device_approval"], "auto")
    await self.call("PUT", "/api/models", self.admin, {"service_password": ""}, status=400)
    await self.call("PUT", "/api/models", self.admin, {"service_password": "x" * 257}, status=400)
    await self.call("PUT", "/api/models", self.admin, {"device_approval": "sometimes"}, status=400)
    await self.call("PUT", "/api/models", self.admin, {"service_password": "service-pass"})
    await self.call("PUT", "/api/models", self.admin, {"device_approval": "manual"})
    cfg = await self.call("GET", "/api/models", self.admin)
    self.assertEqual((cfg["service_password_set"], cfg["device_approval"]), (True, "manual"))
    self.assertNotIn("service-pass", json.dumps(cfg))
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd server && .venv/bin/python -m unittest test_server.AssistantTest.test_admin_sets_service_password_and_approval_mode -v`
Expected: FAIL.

- [ ] **Step 3: Implement**

Add two `elif` branches to `configure` matching the existing switch style: `"service_password"` (validate `isinstance(str)` and `1 <= len <= 256` else `fail(400, ...)`, then `UPDATE settings SET value=? WHERE key='service_password'` with `await asyncio.to_thread(password_hash, value)`); `"device_approval"` (accept `"auto"`/`"manual"` else `fail(400, ...)`, store as-is). In the admin config GET dict, add `"service_password_set": bool(app.setting("service_password"))` and `"device_approval": app.setting("device_approval")`.

- [ ] **Step 4: Run to verify it passes** — Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add server/server.py server/test_server.py
git commit -m "feat(server): admin can set hashed service password and approval mode"
```

---

## Task 3: Server — `POST /api/device/start` (core auth) + device test helper

**Files:**
- Modify: `server/server.py` (`authenticate` `public` set ~180; new `device_start` handler; route table ~1984; `users` projection ~789; `public_user`; the `approve` handler ~800 to mark a waiting ticket allowed when a device becomes approved)
- Test: `server/test_server.py` (add `self.service_set` and `self.device` helpers; new tests)

**Interfaces:**
- Consumes: `session(request, user, client)`, `digest`, `app.sign_ins`, `/api/login/wait`, `password_hash`, `secrets.compare_digest` (all existing).
- Produces:
  - `POST /api/device/start {device_id, device_info, password, client:"extension"}` → `200 {token, user}` (approved), `202 {waiting:true, ticket, message}` (pending), or `fail` 503/401/403/400.
  - `users` rows (GET `/api/admin/users`) gain `device_id, label, device_info, first_seen, last_seen`; ordered `status='pending' DESC, last_seen DESC, username`.
  - `public_user(user)` gains `label, status, device_info`.
  - Test helpers: `await self.service_set(password="service-pass", mode="auto")`; `await self.device(device_id=None, info="Chrome 142 · Linux", password="service-pass") -> token`.

- [ ] **Step 1: Write the failing tests**

```python
async def service_set(self, password="service-pass", mode="auto"):
    await self.call("PUT", "/api/models", self.admin, {"service_password": password})
    if mode != "auto":
        await self.call("PUT", "/api/models", self.admin, {"device_approval": mode})

async def device(self, device_id=None, info="Chrome 142 · Linux", password="service-pass"):
    device_id = device_id or secrets.token_hex(8)
    body = {"device_id": device_id, "device_info": info, "password": password, "client": "extension"}
    res = await self.call("POST", "/api/device/start", data=body, status=200)
    return res["token"], device_id

async def test_device_start_closed_then_wrong_then_ok(self):
    body = {"device_id": secrets.token_hex(8), "device_info": "Chrome 142 · Linux", "client": "extension"}
    await self.call("POST", "/api/device/start", data={**body, "password": "service-pass"}, status=503)
    await self.service_set()
    await self.call("POST", "/api/device/start", data={**body, "password": "nope"}, status=401)
    res = await self.call("POST", "/api/device/start", data={**body, "password": "service-pass"})
    self.assertIn("token", res)
    me = await self.call("GET", "/api/me", res["token"])            # token works on a protected route
    self.assertEqual(me["status"], "approved")
    users = (await self.call("GET", "/api/admin/users", self.admin))["users"]
    dev = next(u for u in users if u["device_id"] == body["device_id"])
    self.assertEqual((dev["status"], dev["device_info"]), ("approved", "Chrome 142 · Linux"))
    self.assertTrue(dev["last_seen"] > 0)

async def test_manual_approval_waits_then_proceeds(self):
    await self.service_set(mode="manual")
    body = {"device_id": secrets.token_hex(8), "device_info": "Chrome 142 · Linux",
            "password": "service-pass", "client": "extension"}
    res = await self.call("POST", "/api/device/start", data=body, status=202)
    ticket = res["ticket"]
    users = (await self.call("GET", "/api/admin/users", self.admin))["users"]
    dev = next(u for u in users if u["device_id"] == body["device_id"])
    self.assertEqual(dev["status"], "pending")
    await self.call("POST", "/api/login/wait", data={"ticket": ticket}, status=202)   # still waiting
    await self.call("PUT", f"/api/admin/users/{dev['id']}", self.admin, {"status": "approved"})
    self.assertIn("token", await self.call("POST", "/api/login/wait", data={"ticket": ticket}))

async def test_declined_device_is_refused(self):
    await self.service_set()
    token, device_id = await self.device()
    uid = next(u["id"] for u in (await self.call("GET", "/api/admin/users", self.admin))["users"]
               if u["device_id"] == device_id)
    await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"status": "declined"})
    await self.call("POST", "/api/device/start",
                    data={"device_id": device_id, "device_info": "x", "password": "service-pass",
                          "client": "extension"}, status=403)

async def test_restart_same_device_updates_not_duplicates(self):
    await self.service_set()
    token, device_id = await self.device(info="Chrome 1 · Linux")
    await self.device(device_id=device_id, info="Chrome 2 · Linux")
    rows = [u for u in (await self.call("GET", "/api/admin/users", self.admin))["users"]
            if u["device_id"] == device_id]
    self.assertEqual(len(rows), 1)
    self.assertEqual(rows[0]["device_info"], "Chrome 2 · Linux")

async def test_new_device_id_is_a_separate_device(self):
    await self.service_set()
    await self.device()
    await self.device()
    count = sum(1 for u in (await self.call("GET", "/api/admin/users", self.admin))["users"] if u["device_id"])
    self.assertEqual(count, 2)

async def test_switching_to_manual_only_affects_new_devices(self):
    await self.service_set()
    old_token, _ = await self.device()
    await self.call("PUT", "/api/models", self.admin, {"device_approval": "manual"})
    self.assertEqual((await self.call("GET", "/api/me", old_token))["status"], "approved")   # still works
    await self.call("POST", "/api/device/start",
                    data={"device_id": secrets.token_hex(8), "device_info": "x",
                          "password": "service-pass", "client": "extension"}, status=202)

async def test_device_start_rejects_bad_input(self):
    await self.service_set()
    for bad in ({"device_id": "not a uuid!!", "device_info": "x"},
                {"device_id": secrets.token_hex(8), "device_info": ""},
                {"device_id": secrets.token_hex(8), "device_info": "y" * 400}):
        await self.call("POST", "/api/device/start",
                        data={**bad, "password": "service-pass", "client": "extension"}, status=400)
    self.assertFalse([u for u in (await self.call("GET", "/api/admin/users", self.admin))["users"] if u["device_id"]])
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd server && .venv/bin/python -m unittest test_server.AssistantTest -k device -v` (and `-k manual`, `-k switching`)
Expected: FAIL (endpoint missing).

- [ ] **Step 3: Implement**

- Add `"/api/device/start"` to the `public` tuple in `authenticate`.
- Write `async def device_start(request):` — read body; if `app.setting("service_password")` is `""` → `fail(503, "This service is not accepting devices yet.")`; validate `device_id` against `re.fullmatch(r"[0-9a-fA-F-]{8,64}", device_id)` (accepts hex tokens and UUIDs) and `device_info` is a str with `1 <= len <= 256` else `fail(400, ...)`; verify password with `secrets.compare_digest(stored, await asyncio.to_thread(password_hash, password, stored.split(".")[0]))` → else `fail(401, "Incorrect password")`. Look up the device by `device_id`. If absent, insert with `status = 'approved' if app.setting('device_approval')=='auto' else 'pending'`, `username=device_id`, `verifier=''`, `label=device_info`, `device_info`, `first_seen=last_seen=now`, plus the schema defaults. If present, `UPDATE users SET device_info=?, last_seen=?` (leave `label`, `status`). Re-read the row. Branch on `status`: `declined` → `fail(403, "This device is not allowed.")`; `pending` → create a `sign_ins` entry keyed `digest(ticket)` with `owner=user.id`, `client="extension"`, `state="waiting"` (mirror `login()`), return `202 {"waiting": True, "ticket": ticket, "message": "Waiting for the administrator to allow this device…"}`; `approved` → `return session(request, user, "extension")`.
- Register `web.post("/api/device/start", device_start)` in the route table.
- In the `approve` handler, where it sets a device `status` to `approved`, after the UPDATE mark any waiting `sign_ins` entry for that `uid` `"allowed"` (copy the loop from the `value` branch of `approve_each`).
- In the `users` query, add `device_id, label, device_info, first_seen, last_seen` to the SELECT and change `ORDER BY status='pending' DESC, last_seen DESC, username`.
- Extend `public_user(user)` to also include `"label"` and `"device_info"` (`id`, `status`, `record_input` are already returned).

- [ ] **Step 4: Run to verify they pass**

Run: `cd server && .venv/bin/python -m unittest test_server.AssistantTest -k device -v` then the `manual`/`switching` ones.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/server.py server/test_server.py
git commit -m "feat(server): device/start endpoint with auto and manual approval"
```

---

## Task 4: Server — device management (rename, delete, view-as)

**Files:**
- Modify: `server/server.py` (`approve` handler: add a `{"label": ...}` branch; new `delete_device` handler + `web.delete("/api/admin/users/{id}", delete_device)` route)
- Test: `server/test_server.py`

**Interfaces:**
- Produces: `PUT /api/admin/users/{id} {"label": str}` renames a device; `DELETE /api/admin/users/{id}` removes a device (and its cases/records via cascade) and its sessions; refuses the admin row.

- [ ] **Step 1: Write the failing tests**

```python
async def test_admin_renames_and_deletes_a_device(self):
    await self.service_set()
    token, device_id = await self.device()
    uid = next(u["id"] for u in (await self.call("GET", "/api/admin/users", self.admin))["users"]
               if u["device_id"] == device_id)
    await self.call("PUT", f"/api/admin/users/{uid}", self.admin, {"label": "Reception PC"})
    users = (await self.call("GET", "/api/admin/users", self.admin))["users"]
    self.assertEqual(next(u for u in users if u["id"] == uid)["label"], "Reception PC")
    await self.call("DELETE", f"/api/admin/users/{uid}", self.admin)
    self.assertFalse([u for u in (await self.call("GET", "/api/admin/users", self.admin))["users"] if u["id"] == uid])
    await self.call("GET", "/api/me", token, status=401)            # its session is gone

async def test_admin_row_cannot_be_deleted(self):
    me = await self.call("GET", "/api/me", self.admin)   # the admin's own id
    await self.call("DELETE", f"/api/admin/users/{me['id']}", self.admin, status=409)

async def test_admin_can_view_as_a_device(self):
    await self.service_set()
    token, device_id = await self.device()
    uid = next(u["id"] for u in (await self.call("GET", "/api/admin/users", self.admin))["users"]
               if u["device_id"] == device_id)
    me = await self.call("GET", f"/api/me?as={uid}", self.admin)
    self.assertEqual(me["id"], uid)
```

- [ ] **Step 2: Run to verify they fail** — `cd server && .venv/bin/python -m unittest test_server.AssistantTest -k "rename or view_as or cannot_be_deleted" -v` → FAIL.

- [ ] **Step 3: Implement**

In `approve`, add `if "label" in data:` → validate str `1..64` chars, `UPDATE users SET label=? WHERE id=? AND admin=0`, `fail(404)` if no row. Add `async def delete_device(request):` using `admin_target(request)`; `fail(409, "The administrator account cannot be deleted")` if `user["admin"]`; delete the row (cascade removes cases→turns/records) and `DELETE FROM sessions WHERE owner=?`, then `await app.sign_out(user["id"])`. Register the DELETE route.

- [ ] **Step 4: Run to verify they pass** — Expected: PASS. Then run the full suite once: `cd server && .venv/bin/python -m unittest test_server`.
- [ ] **Step 5: Commit**

```bash
git add server/server.py server/test_server.py
git commit -m "feat(server): rename and delete devices in the console API"
```

---

## Task 5: Console — Devices view and service controls

**Files:**
- Modify: `server/static/console.html`, `server/static/console.js`, `server/static/console.css`

**Interfaces:**
- Consumes: `GET /api/admin/users` (now with device fields), `PUT /api/admin/users/{id}` (`status`, `label`, `record_input`, `sentences`, `effort`), `DELETE /api/admin/users/{id}`, `PUT /api/models` (`service_password`, `device_approval`), the admin config GET (`service_password_set`, `device_approval`).

- [ ] **Step 1: Build the Devices section**

Render the existing user rows as **Devices**: show `label` (editable → PUT `{label}`), `device_info`, `status` with Approve/Decline/Revoke buttons (PUT `{status}`), the online/listening indicator (already provided), and `first_seen`/`last_seen` (format as dates). Add a Delete button (DELETE, with a confirm). Keep the existing per-device `record_input`, `sentences`, `effort` controls. Drop the now-unused `approve_each` control for devices.

- [ ] **Step 2: Build the service controls**

Add a "Service access" block: a password field + Save that PUTs `{service_password}` (show "Set"/"Not set" from `service_password_set`, never a value); an approval toggle (Automatic / Manual) that PUTs `{device_approval}`, initialised from the config GET.

- [ ] **Step 3: Verify**

No console unit-test harness exists. Verify by:
Run: `node --check server/static/console.js`
Expected: no syntax error.
Then manual acceptance against a private server (own PORT/DATA_DIR, as `tests/e2e.mjs` sets up): set a password, flip approval mode, approve/rename/revoke/delete a device started from Task 6's extension, and confirm the list reflects each change. The underlying endpoints are already covered by Tasks 2–4.

- [ ] **Step 4: Commit**

```bash
git add server/static/console.html server/static/console.js server/static/console.css
git commit -m "feat(console): device management and service access controls"
```

---

## Task 6: Extension — auto-connect, device id, and Start-support password

**Files:**
- Modify: `extension/popup.html`, `extension/popup.js`, `extension/background.js`, `extension/offscreen.js`
- Modify (verification): `tests/e2e.mjs`

**Interfaces:**
- Consumes: `POST /api/device/start`, `POST /api/login/wait` (existing poll loop), the device fields in `status()`.
- Produces: `chrome.storage.local.deviceId` (a `crypto.randomUUID()`); a popup with no sign-in form; Start support gated on the service password.

- [ ] **Step 1: Device id + device info**

In `background.js`, add a helper that reads `chrome.storage.local.deviceId`, generating and storing `crypto.randomUUID()` if absent. In `offscreen.js`, build `device_info` from `await navigator.userAgentData.getHighEntropyValues(["platform","platformVersion","uaFullVersion"])` (fallback to `navigator.userAgent`), formatted like `"Chrome 142 · Windows"` (builder's exact format).

- [ ] **Step 2: Replace connect/signup with device start**

In `offscreen.js`, replace the `connect`/`signup` message handling with a `start` path that POSTs `{device_id, device_info, password, client:"extension"}` to `/api/device/start`, keeps the existing `login/wait` polling for the `202 waiting` case, stores the returned `token` in memory (as today), and sets `label`/`status` on the status object instead of `username`. No password is written to `chrome.storage`.

- [ ] **Step 3: Rework the popup**

In `popup.html`/`popup.js`: remove `#signForm` (URL/username/password/Sign in/Sign up). On open, auto-connect to `config.json` `serverUrl` and show **"This device: `<label>` · `<status>`"**. Make **Start support**, when there is no live session, reveal a single service-password input + Unlock that calls the device-start path; on `202` show the waiting message, on `401` show "Incorrect password". Keep an advanced control to change the service URL (small field or link to an options page — builder's call). Keep the `.recnote` disclosure visible once connected; do not touch `recorder.js` or its guards.

- [ ] **Step 4: Update and run the e2e**

Update `tests/e2e.mjs`: after starting the private server, have the admin set a service password (`PUT /api/models {service_password}`), and change the popup driving from sign-in to "click Start support → type the service password → Unlock". Keep `PASSWORD`/admin bootstrap as-is for the console side.
Run: `cd tests && node e2e.mjs` (needs `npm install && npx playwright install chromium`; downloads a sample clip, so needs network — if unavailable in CI, record that it was run locally).
Expected: the run reaches "support started" and the manual-mode and transcription assertions pass.
Also run the unaffected unit tests: `cd tests && node --test segmenter.test.js humantype.test.js` → PASS.

- [ ] **Step 5: Commit**

```bash
git add extension/popup.html extension/popup.js extension/background.js extension/offscreen.js tests/e2e.mjs
git commit -m "feat(extension): device-based access with service password at Start support"
```

---

## Notes for the executor

- Server `*.py` changes do not reach the live `:8792` service until it is restarted; all server tests run in-process, so no restart is needed for the plan. Manual acceptance (Tasks 5–6) runs against a private server on its own port/data dir — never restart `:8790` or `:8792` without the owner asking.
- After all tasks, run the full server suite (`cd server && .venv/bin/python -m unittest test_server`) and the JS unit tests once more before the branch review.
