# Approved Devices, Start-Support Password and Console Tidy-up — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every non-admin sign-in is checked against the account's approved devices (website + extension in one Chrome = one device); Start support re-asks the account password, enforced by the server; the console gets icons, a device list, a header download button, a Save-as-text button, and loses the profile.

**Architecture:** A `devices` table (hashed device IDs) per account, checked in `/api/login`; unknown devices reuse the existing waiting-sign-in flow (`app.sign_ins`, `/api/login/wait`, Allow/Deny), whose Allow now records the device. Sessions remember their device, so deleting a device ends exactly its sessions. The extension owns a device ID and swaps it with the assistant site's `localStorage` through a content script that runs only on the configured server origin. Start support sends the account's own password as the capture socket's first message; the server checks it against `users.verifier` before accepting audio.

**Tech Stack:** Python aiohttp + sqlite (`server/`), Chrome MV3 (`extension/`), vanilla JS console (`server/static/`), Windows app (`windows/voice_core.py`), Playwright e2e (`tests/e2e.mjs`).

**Spec:** `docs/superpowers/specs/2026-12-09-devices-and-console-tidy-design.md` — §7 is the how, §9 the owner-checked calls. Read both.

## Global Constraints

- No IP address stored, shown, or used for identity anywhere (remove `address` from sign-in asks and from the console tooltip).
- Device IDs: `^[A-Za-z0-9_-]{16,128}$`; only `digest(id)` is stored. Builds are never stamped with a device ID.
- Admin account: no device check. Operators and build-token sign-ins: checked.
- No `device` (or malformed) at `/api/login` → **400 "This app is out of date — download it again."**
- `approve_each` is removed (setting, endpoint branch, console control).
- Start support: the account's own password (`users.verifier`, never a build token, nothing new issued) is the first message on `/ws/audio`/`/ws/text`; **5** wrong tries per account per **600 s** → refused. The password is never stored by the extension.
- Operators: build token lives in `users.ext_verifier`; `verifier` is an administrator-set password (`''` until set → "Ask your administrator to set your password").
- Device "connected": an open socket of one of its sessions, or activity within **30 s**.
- Disclosure invariant unchanged (recorder badge, popup note, self-view, password skip).
- Tests: `cd server && .venv/bin/python -m unittest test_server`; `cd tests && node e2e.mjs`; `xvfb-run -a node e2e.mjs --headed`. Never restart :8790; :8792 only when asked.

## Review Focus

- **Same Chrome, website approved first, extension loaded after:** extension waits at most until the site is opened/reloaded, then connects with the site's ID — no second approval. → pinned in Task 5 (unit-level message test) and Task 10 (e2e).
- **Device deleted while the extension is mid-call:** its sessions end, capture stops, next sign-in waits; other devices of the same account stay signed in. → Task 1 test `test_delete_device_ends_only_its_sessions`.
- **Wrong password at Start support repeated:** 5 tries then refused with a clear message; the popup shows it and does not start capture. → Task 3 tests + Task 6 step.
- **Capture socket that never confirms (old or tampered extension):** closed with a reason, nothing recorded. → Task 3 `test_capture_socket_needs_the_password_first`.
- **Two Chrome profiles on one PC:** separate devices, each waits once. → Task 10 e2e.

---

## File Structure

- `server/storage.py` — schema/migrations (`devices`, `sessions.device`, `users.signup_device`, `users.signup_info`, operator token move), device store methods, profile→lesson migration.
- `server/server.py` — login/signup/approve/sign-in-answer device logic, device delete route, users-list status, support confirm + tickets, capture-socket gate, operator password, profile removal, `public_user.operator`.
- `server/static/console.html|js|css` — header button, device list + icons, sign-in device ID, operator password field, no profile/extension card/approve_each.
- `extension/site.js` (new) + `manifest.json` — device-ID hand-off on the server origin only.
- `extension/background.js`, `offscreen.js`, `popup.html|js` — device ID, login body, 400 handling, Start-support password dialog, profile removal.
- `extension/panel-ui.js` — Save as text (used by the console card, `/panel` and the overlay).
- `windows/voice_core.py` — device ID file, login body.
- `tests/e2e.mjs`, `README.md`.

---

### Task 1: Server — approved devices in sign-in

**Files:** Modify `server/storage.py`, `server/server.py`; Test `server/test_server.py`

**Interfaces:**
- Produces (storage): `Store.device_row(owner:int, device_id:str) -> Row|None`; `Store.add_device(owner:int, device_id:str, info:str) -> int` (idempotent on `(owner,digest)`); `Store.devices(owner:int) -> list[dict{id,info,first_seen,last_seen}]` (never the digest); `Store.delete_device(owner:int, device:int) -> bool`.
- Produces (server): `device_param(data) -> str` (400 copy above); `device_info(user_agent:str, client:str) -> str` like `"Chrome 131 · Windows 11 · extension"`; `session(request, user, client, build=False, device:int|None=None)`; sign-in asks gain `device` (digest) and `info`, lose `address`; route `DELETE /api/admin/users/{id}/devices/{device}`; users list rows gain `devices` (list from `Store.devices`).

- [ ] **Step 1: Make the test helpers device-aware.** `member(username, password, device=None)` signs up with `device=device or f"dev-{username}-0000000000"`, approves, and logs in with that device. Add `creds(username, password, client="extension", device=...)`. Update every direct `/api/login` call in the suite to pass a device (operators included). Delete the `approve_each` tests and rewrite `test_build_sign_in_still_waits_when_approve_each_is_on` as an unknown-device test.
- [ ] **Step 2: Write failing tests:**
  - `test_known_device_connects_unknown_waits`: login with signup device → 200; with `"dev-other-00000000000"` → 202 `waiting` + ticket.
  - `test_allow_adds_device_deny_does_not`: allow → `/api/login/wait` 200, and the next login from that device → 200; deny on another → 403 and its next login → 202 again.
  - `test_signup_device_approved_with_account`.
  - `test_admin_has_no_device_check`: admin login with no `device` → 200.
  - `test_login_without_device_is_out_of_date`: non-admin, no/short device → 400 with the exact copy.
  - `test_operator_and_build_token_sign_ins_are_checked`: both → 202 from an unknown device.
  - `test_delete_device_ends_only_its_sessions`: two devices allowed; delete one → its session `/api/me` 401 and its socket closed; the other still 200; deleted device's next login → 202.
  - `test_no_ip_anywhere`: `/api/admin/users` JSON contains no `address` key and no `127.0.0.1`.
  - `test_users_list_shows_devices`: entries have `id, info, first_seen, last_seen` and no `digest`.
  - `test_deleting_account_deletes_its_devices`.
- [ ] **Step 3: Run — expect failures.** `.venv/bin/python -m unittest test_server`
- [ ] **Step 4: Implement.** Schema: `devices(id INTEGER PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id), digest TEXT NOT NULL, info TEXT NOT NULL DEFAULT '', first_seen REAL NOT NULL, last_seen REAL NOT NULL, UNIQUE(owner,digest))`; `sessions.device INTEGER`; `users.signup_device TEXT NOT NULL DEFAULT ''`, `users.signup_info TEXT NOT NULL DEFAULT ''`. In `login`: after the credential check and approval-status check, non-admins need `device_param`; known device → `session(..., device=id)` and refresh `info`/`last_seen`; unknown → waiting ask (replacing the `approve_each` branch, keep the 4-per-account cap). `sign_in_answer` Allow → `add_device` then release; `login_wait` passes the device id to `session`. `approve` to `approved` adds `signup_device` (then clears it). Remove `approve_each` (handler branch, `users` list field, endpoint). Account delete also deletes `devices`.
- [ ] **Step 5: Run the full suite — expect green.**
- [ ] **Step 6: Commit** `feat(server): approved devices per account replace approve-each`.

### Task 2: Server — connection status per client kind and device

**Files:** Modify `server/server.py`; Test `server/test_server.py`

**Interfaces:**
- Consumes: `sessions.device`, `Store.devices` (Task 1).
- Produces: `App.device_active: dict[int, float]` (device id → last request time), set in `authenticate` from the session's device; users-list rows: `website: bool` (a `console` socket open), `extension: "listening"|"connected"|"offline"` (unchanged), each `devices[i].connected: bool` (open socket of one of its sessions, or `device_active` within 30 s). `DEVICE_ACTIVE = 30`.

- [ ] **Step 1: Write failing tests** `test_status_per_kind_and_device`: no sockets → `website False`, `extension "offline"`, device `connected False`; open `/ws/events` (console) → `website True`; `?client=extension` → `"connected"`; device of that session → `connected True`; a plain `GET /api/me` from a desktop-client session with no socket → its device `connected True` (patch `time.time` +31 s → `False`).
- [ ] **Step 2: Run — expect failures.**
- [ ] **Step 3: Implement** (select `s.device` in the `authenticate` query; keep `last_seen` DB writes to sign-in only).
- [ ] **Step 4: Full suite green.**
- [ ] **Step 5: Commit** `feat(server): website, extension and per-device connection status`.

### Task 3: Server — password at Start support; operator passwords

**Files:** Modify `server/server.py`, `server/storage.py`; Test `server/test_server.py`

**Interfaces:**
- Produces: on `/ws/audio` and `/ws/text` from an **extension** session, the first client message must be JSON `{"type":"confirm","password":str}`; checked with the same `matches(users.verifier, password)` as `/api/login`; success → server sends `{"type":"confirmed"}` and capture proceeds as today; failure → close 1008 with `"Incorrect password"`, or `"Too many wrong passwords. Try again in a few minutes."` after the limit, or `"Ask your administrator to set your password"` when `verifier` is empty; no first message within 10 s, or anything else first → close 1008 `"Confirm your password to start support"`. Console/website and Windows (`voice`) sockets unchanged. `App.confirm_fails: dict[int, list[float]]`; constants `CONFIRM_LIMIT = 5`, `CONFIRM_WINDOW = 600`, `CONFIRM_WAIT = 10`.
- Produces (operators): migration `UPDATE users SET ext_verifier=verifier, verifier='' WHERE operator=1 AND ext_verifier=''`; `Store.add_operator(name, password:str|None=None)`; `rotate_operator` writes `ext_verifier`; `POST /api/admin/operators {name, password?}`; Reset password allowed on operator rows. `login`: build-token path applies to operators too (drop `not user["operator"]`); an empty `verifier` still never hashes.

- [ ] **Step 1: Write failing tests:**
  - `test_capture_starts_after_the_account_password` (right password first → `confirmed`, audio accepted).
  - `test_capture_socket_needs_the_password_first` (extension session: wrong password / audio first / silence 10 s (patch `CONFIRM_WAIT`) → closed 1008 with the copy, no case or turn created; a console session's socket works as today).
  - `test_build_token_is_not_the_support_password`.
  - `test_five_wrong_passwords_then_refused` (6th → refused even with the right password; +601 s → works).
  - `test_operator_has_password_and_token` (create with password: build login works, confirm with password works; without password → 409 copy; reset password on operator → confirm works and build still signs in; rotate leaves password alone; an existing pre-migration operator row keeps signing in with its old token).
- [ ] **Step 2: Run — expect failures.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Full suite green.**
- [ ] **Step 5: Commit** `feat(server): Start support checks the account password; operators get a password`.

### Task 4: Server — profile removed, kept as a lesson

**Files:** Modify `server/server.py`, `server/storage.py`; Test `server/test_server.py`

**Interfaces:**
- Produces: `GET/PUT /api/profile` → 404; answer prompt has no `{profile}` and no "Use the profile" wording (keeps learned passages); one-time migration (settings flag `profile_to_lesson_v1`) turns each non-empty `users.profile` into a ready Learning entry titled `"Profile"` whose passages are searchable for that account, without an LLM call; `public_user` gains `operator: bool`.

- [ ] **Step 1: Write failing tests:** `test_profile_api_is_gone`; `test_profile_becomes_a_lesson` (seed a profile, re-open the store → `/api/knowledge` lists "Profile" and an answer request's prompt contains its text when the question matches); `test_prompt_has_no_profile_section`; `test_me_reports_operator`. Remove/adjust existing profile tests (incl. legacy `profile.txt`).
- [ ] **Step 2: Run — expect failures.**
- [ ] **Step 3: Implement** using the existing lesson storage path (`knowledge` + `knowledge_prompts` + `prompt_search`).
- [ ] **Step 4: Full suite green.**
- [ ] **Step 5: Commit** `feat(server): drop the profile; saved profiles become a Learning entry`.

### Task 5: Extension — device ID and site hand-off

**Files:** Create `extension/site.js`; Modify `extension/manifest.json`, `extension/background.js`, `extension/offscreen.js`

**Interfaces:**
- Consumes: `/api/login` `device` (Task 1); 400 copy.
- Produces: `chrome.storage.local.deviceId` (created once by `background.js`, 128-bit base64url); `site.js` content script (`<all_urls>`, `document_start`, top frame) that exits unless `location.origin === new URL(serverUrl).origin` (from `chrome.storage.local.serverUrl`), then: site has valid `localStorage.vcaDevice` ≠ ours → `chrome.runtime.sendMessage({to:"bg", type:"adopt-device", id})`; site has none → write ours to `localStorage.vcaDevice`. Background validates the regex, stores it, and if the offscreen is not signed in, triggers `autoLogin(true)`. `doLogin` sends `device` and, on 400, sets `error` to the server message with **no** retry. While `loginState === "waiting"` the popup adds "Open the website in this Chrome to use its approval."

- [ ] **Step 1:** Implement the above; `node --check` each file.
- [ ] **Step 2:** Self-review: the ID is never sent anywhere but `/api/login`, never published to another origin, never logged.
- [ ] **Step 3: Commit** `feat(extension): device ID shared with the assistant site`.

### Task 6: Extension — password at Start support; no profile

**Files:** Modify `extension/popup.html`, `extension/popup.js`, `extension/offscreen.js`

**Interfaces:**
- Consumes: the capture socket's confirm message (Task 3).
- Produces: popup `<dialog id="startDialog">` with `#startPassword` (type password, autocomplete off), `#startCancel`, `#startGo`, `#startMsg`; `start(msg)` takes `msg.password`, sends it as the capture socket's first message, waits for `confirmed` before streaming, and drops the reference right after sending; the close reason is returned to the popup as the error. Remove `#profile`, `#profileDialog`, `profile-get/save`.

- [ ] **Step 1:** Every Start support click opens the dialog; Start begins capture with the password; the server's close reason (wrong password, too many tries, no password set) shows in `#startMsg`; the password field is cleared on close; Stop support unchanged.
- [ ] **Step 2:** `node --check`; self-review no password in `chrome.storage`, logs, or status.
- [ ] **Step 3: Commit** `feat(extension): confirm the password at Start support; remove profile`.

### Task 7: Console — header button, devices, icons, operator password

**Files:** Modify `server/static/console.html`, `console.js`, `console.css`

**Interfaces:**
- Consumes: Tasks 1–4 responses.
- Produces: `#downloadMine` inside `.identity`, before `#who`, hidden for `me.operator`, no explanation text (status via `title`/brief inline note); `#extension` and `#profileCard` removed; sign-in/sign-up send `device` = `localStorage.vcaDevice` (created if absent, regex-valid) — read at submit, after `site.js` had its chance; per account row: globe icon (website), puzzle icon (extension; listening shown in its tooltip), and a device list (computer icon green/red, `info`, first/last seen, **Delete** with confirm) — icons inline SVG with `aria-label`/`title` "Website: connected|not connected" etc.; `.ok` green, `.off` red; no `approve_each` control; waiting sign-ins show the device `info`; operator create has `#operatorPassword`; Reset password offered on operator rows.

- [ ] **Step 1:** Implement; `node --check console.js`; every `$("id")` exists in the HTML.
- [ ] **Step 2: Commit** `feat(console): device list and status icons; header download; no profile`.

### Task 8: Save conversation as text

**Files:** Modify `extension/panel-ui.js`

**Interfaces:**
- Produces: a **Save as text** button in the panel foot (console card, `/panel`, overlay); `conversationText(state) -> string` = header `"<title or Case N> — <YYYY-MM-DD>"`, blank line, then per turn `"Q: <question>\nA: <answer>\n"` in order (unfinished answer → `"A: (no answer yet)"`); downloads `conversation-<case id>-<YYYY-MM-DD>.txt` as `text/plain;charset=utf-8`; disabled when there are no turns.

- [ ] **Step 1:** Add a `node --test` unit in `tests/conversation.test.js` for `conversationText` (two turns, one unfinished, unicode) by exporting it the way `segmenter`/`humantype` tests load their modules.
- [ ] **Step 2:** Run `node --test tests/conversation.test.js` — fail, implement, pass.
- [ ] **Step 3: Commit** `feat: save the conversation as a text file`.

### Task 9: Windows app — device ID

**Files:** Modify `windows/voice_core.py`; Test `windows/test_voice_core.py`

**Interfaces:** `device_id(path=APP_DIR / "device.json") -> str` (created once, never in the zip); `Client.login` sends `device` and a `User-Agent` like `VideoChatAssistant-Windows/<platform.release()>`; the server's 400 message is shown as-is.

- [ ] **Step 1:** Test: two calls return the same ID; a fresh dir creates a new one; login body carries it (fake transport).
- [ ] **Step 2:** Implement; run `python -m unittest test_voice_core` (from `windows/`, same venv the existing test uses).
- [ ] **Step 3: Commit** `feat(windows): device ID for approved-device sign-in`.

### Task 10: e2e and docs

**Files:** Modify `tests/e2e.mjs`, `README.md`, `server/test_server.py` (only if fallout)

- [ ] **Step 1:** Reconcile existing flows: operator "luca" created with a password; every Start support fills the dialog; first extension sign-ins now wait → allow via admin API; remove profile and approve-each steps.
- [ ] **Step 2: New assertions:** website signed in & approved first, extension loaded after → after reloading the site the extension connects with no second Allow; second Chrome profile waits; admin deletes a device → that extension shows waiting again, the other device stays; status icons go red→green→red via `aria-label`; header button downloads the build; Start support with wrong password shows the copy and does not capture; 6th try → the too-many copy; Save as text file content matches the turns; no IP string in the console DOM.
- [ ] **Step 3:** `node e2e.mjs` and `xvfb-run -a node e2e.mjs --headed` → PASS; server suite and `npm run unit` green.
- [ ] **Step 4:** README: devices, icons, Start-support password, Save as text, profile gone, operator password.
- [ ] **Step 5: Commit** `test(e2e)+docs: devices, start password, save as text`.

## Self-review notes

- Spec coverage: §7.1 → T1/T5/T7/T9; §7.2 → T2/T7; §7.3 → T4(`operator`)/T7; §7.4 → T4/T6/T7; §7.5 → T8; §7.6 → T3/T6/T7; migration (§7.1) → T1, (§7.4) → T4, operators → T3.
- Names used across tasks: `device_param`, `device_info`, `session(..., device=)`, `Store.add_device/device_row/devices/delete_device`, `App.device_active`, `App.confirm_fails`, the capture socket's `confirm`/`confirmed` messages, `localStorage.vcaDevice`, `chrome.storage.local.deviceId`, `adopt-device`, `conversationText`.
