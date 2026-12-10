# Named-Operator Access Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace device-based access (shared service password + `device_id` + Automatic/Manual approval) with per-operator named builds: the admin provisions one extension build per operator, stamped with a display name + a secret token + the service URL; the extension auto-logs-in under that identity with no prompt and presents one minimal screen.

**Architecture:** An operator is a regular `users` account, auto-approved, flagged `operator=1`, with a free-text display name (in `label`) and a generated stable login username (`op_<hex>`); the embedded token is the account password (scrypt `verifier`). The console provisions and manages operators; the extension auto-authenticates via the existing `/api/login`. Input recording is always-on whenever the extension is signed in, and stays disclosed.

**Tech Stack:** Python aiohttp + sqlite3 server; Chrome MV3 extension (offscreen/background/popup/content); Playwright e2e.

**Spec:** `docs/superpowers/specs/2026-12-07-named-operator-access-design.md` (read it, especially "Decisions after builder check" — those are authoritative).

## Global Constraints

- **Disclosure invariant, non-negotiable:** `extension/recorder.js` password-skip (`isPassword`) and disclosure badge (`setBanner`) stay enabled; the popup keeps a recording note; the operator self-view ("Show recorded input") stays. Never produce a build that records input without these. Password fields are never recorded.
- **Recording scope — always-on:** the extension auto-logs-in at startup and records keyboard + clicks **whenever it is connected/signed in**, in every tab (not only during a support capture); audio is captured only between Start and Stop. This is the existing `recorder.js` gate (`signedIn` + `record_input`) — keep it; no capturing-gate is added. It must be honestly disclosed: the badge shows whenever recording is active, and the popup note states recording happens whenever the extension is connected. The admin `record_input` off-switch still stops it immediately.
- **Auth:** the embedded token **is** the account password. The extension authenticates with `POST /api/login` `{username: <op_id>, password: <token>, client: "extension"}`; login requires `status == 'approved'`. `/api/login` must **refuse an empty `verifier`**.
- **Operator identity:** display name is free text (spaces allowed), stored in `users.label`, unique **case-insensitive** among operators ("one per name"). Login username is generated `op_<secrets.token_hex(8)>`. Operators are created `status='approved'`, `operator=1`. **Rename changes only the display name** (never the username) and must not break a deployed build.
- **Operator build only, No-STT edition:** the operator build is the **No-STT edition** — the service device transcribes, with **no bundled in-browser speech models**. Operators use **server-side STT + this-tab audio**; the transcription/audio/model/helper pickers, the Service-URL section, and the password/unlock form are removed from the popup. The **Small-STT edition and the in-browser Whisper/Vosk + desktop-helper paths are removed**, as are the console's generic "No STT / Small STT" download buttons. An unstamped build (`config.json` without `name`+`token`) shows "This build is not provisioned — ask your administrator" and nothing else.
- **Management scoping:** Rotate / rename / delete act on operator rows only (guarded) and never clobber a human or Windows account; the admin row is never deletable (409). "Create operator" refuses a duplicate display name (case-insensitive).
- **Preserved:** `/api/login`, `/api/signup`, `approve_each` (for human accounts; hidden for operators), and the Windows desktop client's account flow are unchanged.
- **Tests:** server — `cd server && .venv/bin/python -m unittest test_server` (in-process `TestClient`, no server restart). Browser — `cd tests && node e2e.mjs` (Chromium). **Do not restart the live `:8790`/`:8792` services.**

## Review Focus

- **Unprovisioned build** (`config.json` missing `name`/`token`): the popup shows the "not provisioned" message, does not crash, shows no unlock/pickers, and makes no login attempt. → pinned in Task 5, exercised in Task 8.
- **Rotated/revoked build** (old token after Rotate): auto-login gets 401, the popup shows "build revoked — get a new one", and it does **not** retry-loop or silently reconnect. → pinned in Task 4, exercised in Task 8.
- **Duplicate operator name** (case-insensitive, e.g. "Anna" vs "anna"): Create refuses with a clear error and creates no row. → pinned in Task 1.
- **Admin recording-off while connected**: the server still drops `POST /api/records` and the client stops, even though the operator is signed in and recording is otherwise always-on. → pinned in Task 6/Task 1 (server gate already exists; keep it).
- **Sign out then reopen**: the extension auto-logs-in again from the embedded token with no prompt, and recording resumes (always-on) once connected; Sign out stops it. → pinned in Task 8.
- **Empty-verifier login** (a leftover device row, `verifier=''`): `/api/login` returns 401, never a session. → pinned in Task 1.

---

## File Structure

- `server/storage.py` — add `operator` column + migration; `create_operator`, `rotate_operator`, operator-scoped helpers; generalize delete.
- `server/server.py` — login empty-verifier guard; teardown of device endpoints/settings; `POST /api/admin/operators` (create & download), `POST /api/admin/operators/{id}/rotate`; extend the extension-zip writer to embed `name`/`username`/`token`; remove generic download buttons' backing.
- `server/test_server.py` — operator tests; remove/replace device-auth tests.
- `extension/offscreen.js` — auto-login from config; remove `device_id`/unlock; keep the `record_input` mirror; revoked/unprovisioned handling. (The existing `status.capturing` — support-audio Start/Stop state for the popup button — stays; no `capturing`→`chrome.storage.local` recorder gate is added.)
- `extension/background.js` — launch-time auto-login trigger; mirror `capturing` to `chrome.storage.local`.
- `extension/popup.html` / `popup.js` / `popup.css` — single-screen UI, fixed method, disclosure, Sign out, states.
- `extension/recorder.js` — keep the always-on gate (`signedIn` + `record_input`) and the privacy guards (`isPassword`, `setBanner`) ON; no `capturing` gate.
- `extension/config.json` — dev placeholder documenting the `{serverUrl,name,username,token}` shape.
- `server/static/console.html` / `console.js` / `console.css` — Operators UI; remove Service access + generic downloads.
- `tests/e2e.mjs` — provision an operator and load the stamped build; assert the full flow.

---

## Task 1: Server — operator accounts (identity, create, rotate, delete, login guard)

**Files:**
- Modify: `server/storage.py`
- Modify: `server/server.py` (the `login` verifier check; a `delete` generalization used later)
- Test: `server/test_server.py`

**Interfaces:**
- Produces: `storage.add_operator(display_name) -> {"id", "username", "token"}` — generates `username = "op_" + secrets.token_hex(8)`, `token = secrets.token_urlsafe(32)`, stores `verifier = password_hash(token)`, `label = display_name`, `operator = 1`, `status = 'approved'`, `admin = 0`. Raises a value error / returns a sentinel the handler maps to 409 if `lower(label)` already exists among `operator=1` rows.
- Produces: `storage.rotate_operator(id) -> token` — new token, updates `verifier`, returns the plaintext once.
- Schema: `users.operator INTEGER NOT NULL DEFAULT 0` (migration adds it if missing).

- [x] **Step 1: Write failing tests** in `test_server.py`:
  - `test_operator_login_with_token`: create an operator (via the storage call or a helper), then `POST /api/login {username: op_id, password: token, client:"extension"}` → 200 with a token; `GET /api/me` with it → `status == "approved"`.
  - `test_duplicate_operator_name_refused`: creating two operators whose display names differ only in case ("Anna" / "anna") → the second raises/returns the dup sentinel; only one `operator=1` row exists.
  - `test_login_refuses_empty_verifier`: insert a row with `verifier=''` directly; `POST /api/login {username, password:"", client:"extension"}` → 401, no token.
  - `test_rotate_invalidates_old_token`: create operator, login OK; `rotate_operator`; old token login → 401; new token login → 200.
  - `test_delete_removes_an_operator`: create operator with a case/record; `DELETE /api/admin/users/{id}` (admin) → 200; the row and its cases/records/sessions are gone.
- [x] **Step 2: Run them — expect failures** (`operator` column / helpers absent; empty-verifier currently hashes an empty password).
- [x] **Step 3: Implement** the `operator` column + migration and `add_operator`/`rotate_operator` in `storage.py`; in `server.py` `login`, add `if not user["verifier"]: fail(401, ...)` before the hash compare; generalize the account-delete handler to any non-admin row (keep the admin 409) so it no longer requires `device_id`.
- [x] **Step 4: Run tests — expect pass.** Run the full suite; fix fallout.
- [x] **Step 5: Commit** (`server/storage.py`, `server/server.py`, `server/test_server.py`).

## Task 2: Server — tear down device-based access

**Files:**
- Modify: `server/server.py`, `server/test_server.py`
- Modify: `server/storage.py` (settings seeds; optional device-row cleanup)

**Interfaces:**
- Consumes: Task 1's operator model (login/delete already generalized).
- Produces: `GET /api/models` no longer includes `service_password_set` / `device_approval`; `POST /api/device/start` no longer routed.

- [x] **Step 1: Update/remove device tests.** Delete the device-auth tests that assert the removed behavior (`test_device_start_*`, `test_manual_approval_*`, `test_switching_to_manual_*`, `test_declined_device_*`, `test_restart_same_device_*`, `test_new_device_id_*`, `test_admin_renames_and_deletes_a_device`'s device-start parts, `test_*_device_*` that depend on `/api/device/start`). Keep/adapt any that still apply to operators. Add `test_models_has_no_device_fields`: `GET /api/models` lacks `service_password_set` and `device_approval`; `test_device_start_gone`: `POST /api/device/start` → 404.
- [x] **Step 2: Run — expect the two new asserts to fail** (endpoint + fields still present).
- [x] **Step 3: Implement teardown:** remove the `device_start` handler + its route; remove the `service_password` and `device_approval` branches from `configure` and the two fields from the `/api/models` response; remove the device-scoped `OR (status='approved' AND device_id IS NOT NULL)` clause and the device→approved sign-in-release loop from `approve`; stop seeding `service_password`/`device_approval` settings. Delete leftover `operator=0 AND device_id IS NOT NULL` rows (one-time cleanup) or leave them inert — either is fine, state which.
- [x] **Step 4: Run the full suite — expect green.**
- [x] **Step 5: Commit.**

## Task 3: Server — provisioning endpoints + stamped download

**Files:**
- Modify: `server/server.py` (new endpoints + zip writer), `server/test_server.py`

**Interfaces:**
- Consumes: `storage.add_operator` / `rotate_operator` (Task 1).
- Produces:
  - `POST /api/admin/operators` `{name}` (admin-only) → creates the operator and responds with the **stamped extension zip** (`Content-Type: application/zip`), whose `config.json` = `{serverUrl, name: <display>, username: <op_id>, token: <token>}`. 409 on duplicate name, 400 on empty/oversized name.
  - `POST /api/admin/operators/{id}/rotate` (admin-only) → rotates the token, signs the operator out, responds with the freshly stamped zip.
  - The extension-zip writer takes optional `name`/`username`/`token` and embeds them in `config.json` (default dev values when absent).

- [x] **Step 1: Write failing tests:**
  - `test_create_operator_download_is_a_stamped_zip`: `POST /api/admin/operators {name:"Reception PC"}` (admin) → 200, `application/zip`; unzip in-test, read `video-chat-extension/config.json`, assert it has `serverUrl`, `username` matching `^op_[0-9a-f]{16}$`, a non-empty `token`, and `name == "Reception PC"`; the token logs in.
  - `test_create_operator_requires_admin`: same call with a non-admin token → 403.
  - `test_create_operator_duplicate_name`: second create with the same name (any case) → 409.
  - `test_rotate_returns_new_build_and_signs_out`: create+login; `POST .../rotate`; old token → 401; new `config.json` token → 200.
- [x] **Step 2: Run — expect failures** (routes absent).
- [x] **Step 3: Implement** the two endpoints and extend the zip writer (reuse the existing `config.json` write path). Make the token-bearing download admin-authed. Return the token only inside the zip.
- [x] **Step 4: Run tests — expect pass; full suite green.**
- [x] **Step 5: Commit.**

## Task 4: Extension — config + auto-login session owner

**Files:**
- Modify: `extension/offscreen.js`, `extension/background.js`, `extension/config.json`
- Verify: `node --check` on each; self-review; e2e in Task 8.

**Interfaces:**
- Consumes: `config.json` `{serverUrl, name, username, token}`; `POST /api/login` (Task 1 contract).
- Produces: offscreen `status` now reports `signedIn`, `name`, and a `state` of `"ok" | "unprovisioned" | "revoked"`. Popup/Task 5 consume these. (No `capturing` mirror — recording is always-on when signed in; see Global Constraints.)

- [x] **Step 1:** Replace the `unlock`/service-password flow and `device_id` minting with **auto-login**: at service-worker startup (`chrome.runtime.onStartup` + `onInstalled`, and when the popup/content first messages), `background.js` ensures the offscreen document exists and triggers auto-login. The offscreen reads `config.json`; if `name`+`token` present, `POST /api/login {username, password: token, client:"extension"}`, stores the session token, opens the events socket; exposes `name` in status. This makes the session (and thus recording) available whenever the browser is running — the always-on model.
- [x] **Step 2:** Handle states: missing `name`/`token` → `state:"unprovisioned"` (no login attempt); a 401 from auto-login (rotated/revoked build) → `state:"revoked"`, and do **not** retry-loop.
- [x] **Step 3:** Remove `device_id` generation in `background.js` and the device-start command path in `offscreen.js`; **keep the `record_input` mirror** into `chrome.storage.local` (the recorder reads it). No `capturing` mirror is added.
- [x] **Step 4:** `node --check extension/offscreen.js extension/background.js`; self-review that no `device_id`/unlock remains and the token is only sent to `/api/login`.
- [x] **Step 5: Commit.**

## Task 5: Extension — single-screen popup, fixed method, disclosure

**Files:**
- Modify: `extension/popup.html`, `extension/popup.js`, `extension/popup.css`

**Interfaces:**
- Consumes: offscreen `status` (`signedIn`, `name`, `state`, `capturing`) from Task 4; the `records-get` relay (already present) for self-view.

- [x] **Step 1:** Rebuild the popup to match the spec image: header + live dot; **operator name** + **Sign out**; status line; **Show profile**; **Answer generation** select; **Start/Stop support** (primary; red while capturing); **Show overlay Q&A**; **Open in own window**; **Panel transparency**. Remove the STT/audio/model/helper rows, the Service-URL `<details>`, and the unlock form. Fix method to server STT + this-tab audio in `beginCapture` (no picker reads).
- [x] **Step 2 (disclosure — required):** keep a **compact one-line** recording note under the status line. Wording must reflect **always-on**: recording happens whenever the extension is connected/signed in (not only during a support call). Keep the **"Show recorded input"** self-view button beside **Show profile**.
- [x] **Step 3:** States: `state:"unprovisioned"` → show only "This build is not provisioned — ask your administrator"; `state:"revoked"` → show "This build was revoked — get a new one from your administrator"; neither shows controls. **Sign out** → disconnect + stop; reopening re-runs auto-login.
- [x] **Step 4:** `node --check extension/popup.js`; self-review DOM ids wire to handlers; e2e in Task 8.
- [x] **Step 5: Commit.**

## Task 6: Extension — always-on recording stays correct and disclosed

**Files:**
- Modify (likely minimal): `extension/recorder.js` — keep `isPassword` + `setBanner` ON; keep the enable gate on `signedIn` + `record_input`.

**Interfaces:**
- Consumes: `chrome.storage.local.recordInput` (the admin off-switch mirror, from Task 4) and the signed-in session.

- [x] **Step 1:** Confirm/keep the recorder's enable condition as "**signed in + `record_input`**" (the always-on model) — do **not** add a capturing gate. With auto-login at startup (Task 4), recording is active whenever the browser is running and the operator is signed in. Verify both privacy guards (`isPassword` skip, `setBanner` badge) are present and uncommented, and the badge shows whenever recording is active.
- [x] **Step 2:** Confirm recording **stops** when the admin sets `record_input` off (client mirror + server gate) and on Sign out, and does **not** record the assistant's own site / password fields.
- [x] **Step 3:** `node --check extension/recorder.js`; self-review the guards and the gate; e2e in Task 8.
- [x] **Step 4: Commit.** (If recorder.js needs no change, commit any wording/comment adjustment, or record "no change required" in the task report.)

## Task 7: Console — Operators UI

**Files:**
- Modify: `server/static/console.html`, `server/static/console.js`, `server/static/console.css`

**Interfaces:**
- Consumes: `POST /api/admin/operators`, `POST /api/admin/operators/{id}/rotate`, `GET/PUT/DELETE /api/admin/users` (Tasks 1–3).

- [x] **Step 1:** Replace the **Service access** card with an **Operators** card: an "Add operator" name field + **Create & download** (admin-authed `fetch` → blob → trigger download). Remove the shared-password field and the Automatic/Manual approval control.
- [x] **Step 2:** Make the users list an operators-aware list: for `operator` rows show the display name (rename → `PUT {label}`), **Rotate build** (`POST .../rotate` → blob download), **Delete** (confirm → `DELETE`), **View**, and the `record_input` toggle; keep `approve_each` + Reset password only for human (`operator=0`, non-admin) rows; the admin row unchanged. Remove the generic "No STT / Small STT" download buttons.
- [x] **Step 3:** `node --check server/static/console.js`; self-review every `$("id")` exists in `console.html` and every fetch matches the endpoint contracts; state that UI needs manual acceptance.
- [x] **Step 4: Commit.**

## Task 8: e2e + test reconciliation

**Files:**
- Modify: `tests/e2e.mjs`; `tests/typing.mjs`, `tests/dbg.mjs` (adapt or mark skipped)

**Interfaces:**
- Consumes: the whole feature.

- [x] **Step 1:** Change the default e2e flow: as admin, `POST /api/admin/operators {name:"luca"}`, save the returned zip, unzip, and **load the stamped build** as the extension (reuse the existing unzip-and-load path). Remove the manual `#url` fill + wrong-password unlock steps (that UI is gone).
- [x] **Step 2: Assertions (Review Focus):**
  - the popup auto-shows the operator **name** "luca" and connects with no prompt (auto-login from the stamped build);
  - `#recnote` present and states recording happens whenever the extension is connected; the **Show recorded input** self-view shows an entry recorded **while connected**;
  - recording is **always-on**: an entry recorded while signed in (no support call needed) appears in the self-view; after the admin sets `record_input:false` the next batch is **dropped** (server gate) and extension storage stays clean (keep the existing regression); recording stops on **Sign out**;
  - after `POST .../rotate`, the old build's auto-login gets the **revoked** screen (reload the extension context or assert the offscreen `state`), with no retry loop;
  - an **unstamped** build (no `name`/`token`) shows the **not-provisioned** screen and makes no login attempt;
  - privacy checks (no transcript/token in `chrome.storage`, no outside requests, no page errors) still hold.
- [x] **Step 3:** Update `tests/typing.mjs` / `tests/dbg.mjs` to the operator flow, or mark them skipped with a one-line reason if out of scope.
- [x] **Step 4:** Run `node e2e.mjs` to green; run the server suite once more.
- [x] **Step 5: Commit.**

---

## Self-review notes

- Spec coverage: identity/token (T1), teardown (T2), provisioning/download (T3), auto-login + states (T4), single-screen + disclosure + fixed method (T5), always-on, disclosed recording (T6), console (T7), integration (T8). All design sections map to a task.
- Type/name consistency: `op_<token_hex(8)>` login username; display name in `users.label`; `operator` flag; token = account password via `password_hash`; `config.json` = `{serverUrl,name,username,token}`; offscreen `state ∈ {ok,unprovisioned,revoked}` consumed by the popup.
- Review Focus items each have a pinning test (T1 for name/empty-verifier; T4/T5 for states; T6 for the always-on recording gate (signed in + `record_input`); T8 for the browser-level flows).

## Status (2026-12-09)

All tasks implemented on `demo`: T1 `9add1b0`, T2 `fa85939`, T3 `16a7969`, T4 `8702bf5` + `b344f95`, T5 `1b542ca` + `8311a30`, T6 `738e4fc`, T7 `484655d` + `30e64b2`, T8 `bed07b8` + `f135cb1`; follow-ups `35074ab`, `7da6e7e`.

Verified 2026-12-09 at `7da6e7e`: server suite 77 tests OK; `node e2e.mjs` PASS headless and `xvfb-run -a node e2e.mjs --headed` PASS (real tab audio → server STT → answer). Visual check from screenshots (private server, not :8790/:8792): signed-in popup, revoked and unprovisioned screens, console Operators card and operator rows. Leftover device rows (Task 2 Step 3 choice): kept inert, not deleted. Their sessions end at each server start, login and auth refuse them, and the console offers Delete on every non-admin row (`35074ab`).
