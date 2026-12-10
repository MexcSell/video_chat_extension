# Combine key-dev (excluding input recording) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Produce a review branch `key-dev-norecord` whose tree equals `key-dev` with the keyboard/clipboard/click input-recording and monitoring feature fully removed, suite green, `main` and the live service untouched.

**Architecture:** Snapshot `key-dev`'s tree onto a new branch in its own worktree, then surgically excise the input-recording feature across server, extension, console, and tests. The feature that merely *shares the name* — `app.recordings`, the live **audio** capture (Start support / call transcript) — is kept. No three-way merge (main and key-dev share no base); this is snapshot + removal.

**Tech Stack:** Python/aiohttp (server), SQLite (storage.py), vanilla JS MV3 extension, Node test runner + Playwright (tests).

**Spec:** docs/superpowers/specs/2026-12-10-combine-key-dev-norecord-design.md

## Global Constraints
- Do not touch `main`, do not push, do not restart the live `:8790` service.
- Do not touch any live `assistant.sqlite3`; no DB migration to drop `records`/`record_input` (old DBs keep them as inert orphans).
- Keep ALL non-recording key-dev features: device auth, approved-devices, operators, Start support approval, admin console (device mgmt, view-as, answer length, depth of thinking), native Q&A desktop window, Codex provider, humantype/typing, learning/knowledge, Q&A cases+turns.
- KEEP the audio-capture machinery: `app.recordings`, the `recording` event + `listening` flag, `stopped()`, `roll_if_stale()`, `CASE_MAX_AGE`, case "being recorded now" delete guards.
- All work on branch `key-dev-norecord` only.

## Review Focus
- **Server boots against a live-shaped DB** (old `records` table + `record_input` column still present): must start cleanly and not re-reference them → test in Task 2.
- **Extension service worker loads with no `recorder.js`**: no missing-file or missing content-script error; sign-in + connect still work → e2e in Task 5.
- **Start support / audio capture unbroken** (the kept `recordings` dict): start/stop capture + `listening` status still work → server test in Task 2.
- **Deleting a case still works** without the removed `records` cascade/count → server test in Task 2.
- **Q&A overlay `listening` toggles** (`panel-ui.js` consumes the kept `recording` event) → e2e in Task 5.

---

### Task 1: Establish the review branch (baseline)

**Files:**
- Worktree: `/home/luca/video_chat_extension_norecord` (new), branch `key-dev-norecord` from `key-dev` (`9c84a43`).
- Add: `docs/superpowers/specs/2026-12-10-combine-key-dev-norecord-design.md`, `docs/superpowers/plans/2026-12-10-combine-key-dev-norecord.md` (copy from scratchpad).

**Interfaces:**
- Produces: the worktree path, a working `server/.venv`, and `tests/node_modules` that later tasks run the suite in.

- [ ] **Step 1:** Create the worktree and branch (via superpowers:using-git-worktrees): `git worktree add -b key-dev-norecord /home/luca/video_chat_extension_norecord key-dev`.
- [ ] **Step 2:** Copy the design doc and this plan into `docs/superpowers/{specs,plans}/` in the worktree.
- [ ] **Step 3:** Set up deps in the worktree: `python -m venv server/.venv && server/.venv/bin/pip install -r server/requirements.txt`; `cd tests && npm install && npx playwright install chromium`.
- [ ] **Step 4: Baseline suite (green before any removal).**
  - Run: `cd server && .venv/bin/python -m unittest test_server` → Expected: PASS (or record which pre-existing tests fail, so regressions are distinguishable later).
  - Run: `cd tests && node --test` → Expected: PASS.
  - Run: `cd tests && node e2e.mjs` → Expected: PASS (headless; it still tests recording at this point).
- [ ] **Step 5: Commit** the spec + plan: `git add docs/superpowers && git commit -m "docs: spec and plan for combining key-dev without input recording"`.

---

### Task 2: Remove input recording from the server (server.py, storage.py)

**Files:**
- Modify: `server/server.py` (record ingest, `/records` endpoints, input emits, `record_input`, typed-logging, records count).
- Modify: `server/storage.py` (`records` table + index + `tag` migration + `add_record`/`records`/`delete_record`/`records_between`).
- Test: `server/test_server.py` (remove recording cases; add absence + regression assertions).

**Interfaces:**
- Consumes: Task 1 worktree + venv.
- Produces: a server with no `records` table/endpoints and no `record_input` field; `app.recordings` (audio) unchanged; `app.state(case)` no longer returns a `"records"` key.

- [ ] **Step 1: Write/adjust failing tests** in `test_server.py`:
  - `test_records_endpoint_gone`: `POST /api/records` → 404 (route removed).
  - `test_admin_user_has_no_record_input`: admin users listing rows have no `record_input` key.
  - `test_set_record_input_gone`: the admin update path rejects / ignores `record_input` (no `set_record_input`).
  - `test_boots_on_legacy_db`: open a `Store` on a DB pre-seeded with a `records` table + `record_input` column (simulating the live shape) → `make_app`/`Store` init succeeds and basic sign-in works.
  - `test_start_support_capture_still_works`: the kept audio-capture path (`recordings`, start/stop, `listening`) still functions.
  - `test_delete_case_still_works`: deleting a case succeeds with no `records` dependency.
  - Remove existing recording-specific tests (record ingest, record_input toggle, records browsing, "Show recorded input").
- [ ] **Step 2: Run** `cd server && .venv/bin/python -m unittest test_server` → Expected: FAIL on the new absence tests (code still present).
- [ ] **Step 3: Implement the removal** in `server.py` and `storage.py` per the spec's "Approach" + "KEEP" list. Remove `record()`, `/records`, `admin_user_records`, `set_record_input`, `record_span`, `record`/`record_setting` emits, the `record()`-internal case roll, `RECORD_LIMIT/CONTEXT/TAG`, the `record_input` serialization + admin update, the Typing-flow `app.record(..., "typed", ...)` call, the records-row count in the case-list query, and the `"records"` key from the per-case response. In `storage.py` remove the `records` table/index/`tag` migration and the four record methods. Keep everything in the KEEP list untouched.
- [ ] **Step 4: Run** `cd server && .venv/bin/python -m unittest test_server` → Expected: PASS.
- [ ] **Step 5: Commit**: `git commit -am "feat(server): remove input recording; keep audio capture and auth"`.

---

### Task 3: Remove input recording from the extension

**Files:**
- Delete: `extension/recorder.js`.
- Modify: `extension/manifest.json` (drop the `recorder.js` content-script entry; drop any permission left unused; rewrite the description so it no longer claims to record keyboard/clipboard/click).
- Modify: `extension/background.js` (the `record` relay + `recordInput` storage mirror), `extension/offscreen.js` (`record_input` state + mirror), `extension/popup.html`/`popup.js`/`popup.css` (disclosure note, show-recorded-input UI, handlers, styles).
- Test: `tests/*.test.js` where applicable (unit tests don't cover recorder; see e2e in Task 5).

**Interfaces:**
- Consumes: Task 1 worktree.
- Produces: a loadable MV3 extension with no recorder content script and no record messaging.

- [ ] **Step 1:** Delete `extension/recorder.js`; remove its `content_scripts` entry in `manifest.json`; verify which permissions (if any) only `recorder.js` used and drop those; rewrite the manifest `description`.
- [ ] **Step 2:** Remove the `record`/`recordInput`/`record_input` code from `background.js`, `offscreen.js`, `popup.js`, and the disclosure/self-view markup from `popup.html` and styles from `popup.css`. Grep to confirm zero residual references: `git grep -nE "recorder|record_input|recordInput|recnote|\"record\"" extension/` → Expected: no matches.
- [ ] **Step 3: Run** `cd tests && node --test` → Expected: PASS.
- [ ] **Step 4: Commit**: `git commit -am "feat(extension): remove input recording (recorder.js and wiring)"`.

---

### Task 4: Remove the "Recorded input" console UI

**Files:**
- Modify: `server/static/console.html` (the `#records` "Recorded input" section), `server/static/console.js` (fetch/render/delete of records; the `record_input` admin toggle + its `records` hidden-gating), `server/static/console.css` (record styles if any).

**Interfaces:**
- Consumes: Task 2 (server no longer serves records).
- Produces: a console with no recorded-input UI and no record_input toggle.

- [ ] **Step 1:** Remove the `#records` section and its JS (`recDate`/`recSession`/`recSearch`/render/delete) and the `record_input` admin toggle from `console.html`/`console.js`, and related CSS. Confirm: `git grep -nE "record" server/static/` → Expected: no matches (or only unrelated words — verify each).
- [ ] **Step 2: Run** `cd server && .venv/bin/python -m unittest test_server` → Expected: PASS (console is static; this confirms nothing server-side broke).
- [ ] **Step 3: Commit**: `git commit -am "feat(console): remove Recorded input UI and record_input toggle"`.

---

### Task 5: Excise recording from e2e and run the full suite

**Files:**
- Modify: `tests/e2e.mjs` (remove the recorder-on-a-page scenario, the disclosure checks, the recording-off switch, "Show recorded input", and the recording mentions in the header comment; keep auto-login, popup screens, tab capture start/stop, Operators card, overlay `listening`, build rotation, privacy checks).

**Interfaces:**
- Consumes: Tasks 2–4.
- Produces: an e2e run that reflects a recording-free build.

- [ ] **Step 1:** Remove the recording scenarios and assertions from `e2e.mjs`; keep and still assert: sign-in + connect with no `recorder.js` error, tab-capture start/stop, the overlay `listening` toggle, operator/build flows.
- [ ] **Step 2: Run** `cd tests && node e2e.mjs` → Expected: PASS (headless).
- [ ] **Step 3: Full suite:** `cd server && .venv/bin/python -m unittest test_server` and `cd tests && node --test` and `node e2e.mjs` → Expected: all PASS.
- [ ] **Step 4:** Final grep across the tree: `git grep -niE "recorder\.js|record_input|recordInput|recnote|recorded input" -- . ':!docs/'` → Expected: no matches.
- [ ] **Step 5: Commit**: `git commit -am "test(e2e): drop recording scenarios; recording-free build"`.

---

### Final: whole-branch review
Handled by the execution skill: a fresh reviewer reads the whole `key-dev-norecord` diff against `key-dev` and against the spec's anti-goals (no residual recording path; auth/audio/Q&A intact). Then hand the branch to the user for review. Do NOT land on `main`.
