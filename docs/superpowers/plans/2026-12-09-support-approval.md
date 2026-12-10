# Start support approval Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Per-account "Start support: Automatic / Admin approval", and drop First/Last seen columns.

**Architecture:** The capture socket's password gate (`confirm_password`) gains a wait for an in-memory
support ask when the account needs approval; the console answers it; the extension shows the wait.

**Tech Stack:** aiohttp + sqlite server, Chrome MV3 extension, vanilla JS console, Playwright e2e.

**Spec:** docs/superpowers/specs/2026-12-09-support-approval-design.md

## Global Constraints
- Copy: "Waiting for the administrator to allow Start support…", "Wants to start support",
  "The administrator did not allow Start support.", "No answer from the administrator. Press Start support to ask again."
- Default *Automatic*; admin never asked; wait limit SIGN_IN_WAIT (600 s).
- Nothing recorded and no case made before `confirmed`.

## Review Focus
- Client closes the socket while waiting → ask disappears from the row, nothing recorded. → Task 1 test.
- Admin answers an ask that already went away → 404, no crash. → Task 1 test.
- Two Start supports in a row → two separate asks; an Allow covers only its own. → Task 1 test.
- Setting switched to Automatic while an ask waits → that ask still needs its answer (no surprise start). → ruling, documented.
- Popup closed while waiting → support starts later on Allow, popup shows the state when reopened. → Task 2.

---

### Task 1: Server — setting, support asks, answer route
**Files:** Modify `server/storage.py` (column), `server/server.py`; Test `server/test_server.py`
**Interfaces — Produces:** column `users.support_approval INTEGER NOT NULL DEFAULT 0`;
`PUT /api/admin/users/{id} {"support_approval": bool}` (400 "Choose automatic or approval" otherwise, 404 unknown);
users list `support_approval: bool`, `support_asks: [{id, since}]`; `PUT /api/admin/support-asks/{id} {"allow": bool}`
(404 "This request is no longer waiting"); capture socket sends `{"type":"waiting","message":...}` then
`confirmed` or closes 1008 with the deny / timeout copy.
- [ ] Tests (RED): `test_support_approval_setting_and_list`, `test_support_waits_for_allow`,
  `test_support_deny_closes_with_reason`, `test_support_ask_dropped_when_socket_closes`,
  `test_support_answer_after_gone_is_404`, `test_support_wait_times_out`, `test_admin_never_waits_for_support`.
- [ ] Implement; full suite green; commit.

### Task 2: Extension — show the wait
**Files:** `extension/offscreen.js`, `extension/popup.js`
**Consumes:** Task 1 `waiting` message. **Produces:** status `supportWaiting: bool`.
- [ ] offscreen: on `waiting` set `supportWaiting=true`, sendStatus; clear on confirmed/close/stop.
- [ ] popup: while the dialog is open and `supportWaiting`, #startMsg shows the waiting copy; Cancel sends stop.
  Popup reopened while waiting shows the copy in its message line.
- [ ] Commit (covered by Task 3 e2e).

### Task 3: Console, e2e, README
**Files:** `server/static/console.html|js`, `tests/e2e.mjs`, `README.md`
- [ ] e2e (RED): Phoenix set to Admin approval → right password → popup shows waiting copy → row shows
  "Wants to start support" → Deny → popup shows deny copy; again → Allow → Listening; headers have no First/Last seen.
- [ ] Console: column "Start support" (select Automatic / Admin approval + waiting asks with Allow/Deny);
  remove First seen / Last seen headers and cells.
- [ ] README; e2e headless + headed green; commit.
