# Device-based access for the extension — design

**Date:** 2026-12-07
**Branch:** experiment
**Status:** approved for planning (identity model and hashed-password choice confirmed with the owner)

Audience: an engineer who knows this repo well enough to find the files named below. This
document is self-contained; it should not need the brainstorming conversation to implement.

---

## 1. Intent and why

Today a person who wants to use the extension must create an account (Sign up), wait for the
administrator to approve the *account*, then sign in with a username and password. That is more
onboarding than the owner wants.

The new model:

- The extension has **no sign-up and no sign-in window**. On launch it connects to its
  configured service on its own.
- A service has **one shared password**, set by the administrator. Pressing **Start support**
  asks for that password; the correct password on an **approved device** starts the assistant.
- **Identity is the device.** Each device is its own user, with its own Q&A history, profile,
  recorded input, and per-device answer settings. That is how one shared password still yields
  "several users".
- The administrator **views and manages devices** in the web console, and approves them either
  **automatically** (the default) or **manually**, per a service setting.

## 2. Goals

- Remove the sign-up and sign-in UI from the extension; it auto-connects to the configured
  service URL.
- Add a single shared **service password**, stored **hashed** (scrypt, as account passwords are
  today). Verified at Start support; never recoverable or displayed.
- Make the **device** the unit of identity and of stored data.
- Identify a device by **device information** (a generated id plus the browser/OS the browser
  reports), **not by IP address**.
- Give the administrator a device list in the console: view, rename, approve, decline, revoke,
  delete.
- Add a service setting **device approval = automatic (default) | manual**, reusing today's
  "wait for the administrator" flow for the manual case.
- Keep the input-recording **disclosure** (popup note and page badge) intact and the capture
  guards unchanged.

## 3. Non-goals

- No change to the administrator's own login: the admin keeps a username/password login to the
  web console, created at bootstrap exactly as today.
- No reversible password storage, and no console view of the current service password (owner
  chose hashed).
- No true hardware fingerprint (a browser extension cannot read one — see §6).
- No change to transcription, answer generation, typing, learning, or the Windows helper.
- No migration of existing member accounts into devices (see §9).

## 4. Anti-goals (would make this a failure even if it "works")

- Making the extension capture or store the shared password **on the device**. The password is
  entered at Start support and sent to the service; it is not persisted in `chrome.storage`.
- Weakening or hiding the recording disclosure while reshaping the popup.
- Letting an **unapproved** device reach any protected route. The existing middleware gate
  (`status='approved'`) must keep doing this; devices are just rows subject to it.
- Turning the recording capture back into the covert form (the commented-out guards of commit
  82a5d57). The `isPassword` skip and the two other guards stay on.

## 5. Constraints (from the live code)

- The server already keys almost everything by **user id**: `sessions`, `cases`, `turns`,
  `records`, `knowledge`, and the in-memory `sockets`, `recordings`, `answers`, `model_changes`
  maps in `Assistant.__init__` (server/server.py). Making a device a **row in `users`** reuses
  all of it. A separate `devices` table would duplicate this plumbing — see §8.
- The `authenticate` middleware (server/server.py ~173) already:
  - restricts `/api/`, `/ws/`, `/download/` to same-origin or a `chrome-extension://` origin;
  - treats only `/api/signup`, `/api/login`, `/api/login/wait` as public;
  - gates every other protected route on a session whose user is `status='approved'`.
  So "approved devices only" is already enforced once a device is a user row with a `status`.
- The **sign-in wait** machinery (`app.sign_ins`, `login()` 202+ticket, `login_wait()`,
  `PUT /api/admin/sign-ins/{id}` → `sign_in_answer`) is exactly the shape needed for a device
  that is pending manual approval. Reuse it rather than inventing a parallel path.
- Admin service settings are set through `configure()` (server/server.py ~1063), which switches
  on which key is present in the body (`audio_every`, `cps`, `casual`, …). New service settings
  follow the same pattern.
- The extension's session **token lives only in offscreen.js memory** (background.js comment at
  the top of `setSignedIn`): a new browser session starts signed out. The **device id** must
  therefore persist in `chrome.storage.local`, while the session token stays in memory — which
  is why Start support asks for the password again in a fresh browser session. This is the
  intended behavior, not a bug.
- The service may run over plain HTTP (config.json points at `http://…:8792`). The shared
  password is sent in a request body, so over anything wider than localhost/LAN the service
  should be behind HTTPS. Noted as an operational constraint, not something this change can fix.

## 6. Device identity — what is actually available

A Chrome MV3 extension cannot read a MAC address, disk serial, or any stable hardware id.
"Device information" here means, precisely:

- a **random device id** generated once with `crypto.randomUUID()` and stored in
  `chrome.storage.local` (key `deviceId`);
- the **browser and OS** the browser reports, via
  `navigator.userAgentData.getHighEntropyValues(["platform","platformVersion","uaFullVersion"])`,
  falling back to `navigator.userAgent` when `userAgentData` is absent;
- server-stamped **first-seen / last-seen** times.

No IP address is used for identity (the owner asked for this explicitly). Consequence: if the
extension's storage is cleared or it is reinstalled, the `deviceId` is lost and the extension
registers as a **new** device (auto-approved under the default setting; pending under manual).
The admin list should therefore show first/last-seen so stale duplicates are easy to spot and
delete.

## 7. Security note on the default

With **automatic** approval, the shared password is the real gate: any device that presents the
correct password is admitted and begins recording. Device approval then functions mainly as an
audit list plus a **revoke** control. That is the owner's chosen default and is called out here
so it is deliberate. **Manual** approval is the tighter mode: a new device waits until the
administrator approves it, even with the correct password.

## 8. Approaches considered

**A. Device = a row in the existing `users` table, authenticated in one step at Start support
(chosen).**
A device is a `users` row (`admin=0`) keyed by a new unique `device_id`. Registration,
password check, approval, and session issue happen in one new public endpoint called at Start
support. Reuses sessions, the `status='approved'` middleware gate, the sign-in-wait flow, the
admin console, and every per-user map in `Assistant`. Smallest new surface; the approval
semantics already exist.

**B. A separate `devices` table with its own sessions and approval plumbing.**
Conceptually cleaner (devices and accounts never share a table) but every per-user map and query
listed in §5 is keyed by `users.id`; a parallel identity would have to be threaded through
sockets, recordings, emit, cases, records, and knowledge. Large, risky rewrite for no behavior
the owner asked for. **Rejected.**

**C. Two-phase: a password-less "hello" that pre-registers the device (so it appears in the
console before anyone types the password), then the password at Start support.**
Nicer manual-approval UX, but the hello endpoint would create `users` rows from any
extension-origin caller with no secret, inviting junk rows. Approach A already gives manual
approval through the wait flow (the device appears as pending the moment a correct password is
entered). **Rejected** for the extra attack surface and state.

## 9. The design (Approach A)

### 9.1 Data model (server/storage.py)

Reuse the `users` table for devices. Add columns in the existing `ALTER TABLE users` migration
block (the one that already adds `sentences`, `approve_each`, `record_input`, `effort`):

| column        | type                              | meaning |
|---------------|-----------------------------------|---------|
| `device_id`   | `TEXT` (nullable; unique index)   | the extension's generated id; `NULL` for the admin and any legacy account |
| `device_info` | `TEXT NOT NULL DEFAULT ''`        | short browser/OS string, refreshed on each start |
| `label`       | `TEXT NOT NULL DEFAULT ''`        | admin-editable display name; defaults to `device_info` |
| `first_seen`  | `REAL NOT NULL DEFAULT 0`         | first registration time |
| `last_seen`   | `REAL NOT NULL DEFAULT 0`         | most recent start time |

Add `CREATE UNIQUE INDEX IF NOT EXISTS users_device ON users(device_id) WHERE device_id IS NOT NULL`.

The existing `username` column is `NOT NULL UNIQUE`. For a device row set `username = device_id`
(unique, non-null, satisfies the constraint); `label` is what the console shows. `verifier` is
unused for devices — store `''`. `status` carries device approval (`pending`/`approved`/
`declined`), reusing all existing logic. `approve_each` is irrelevant for devices and is left at
its default; the global `device_approval` setting replaces it.

New rows in `settings`:

- `service_password` — scrypt hash (`salt.key`) via `password_hash`; `''` means **unset →
  the service accepts no device starts** (fail closed). Seed with `INSERT OR IGNORE … ''`.
- `device_approval` — `'auto'` (seed default) or `'manual'`.

### 9.2 Server auth flow (server/server.py)

**New public endpoint `POST /api/device/start`** (add its path to the `public` set in
`authenticate`; it stays origin-restricted to same-origin / `chrome-extension://`). Body:
`{device_id, device_info, password, client:"extension"}`.

1. If `service_password` is `''` → `fail(503, "This service is not accepting devices yet.")`.
2. If `password` does not match the stored hash (scrypt + `secrets.compare_digest`, same
   construction as `login()`) → `fail(401, "Incorrect password")`.
3. Validate `device_id` (a UUID) and `device_info` (string, length-capped).
4. Upsert the device row by `device_id`:
   - new device → insert with `status = 'approved' if device_approval=='auto' else 'pending'`,
     `first_seen=last_seen=now`, `label = device_info`, `username = device_id`, `verifier=''`,
     plus the per-user defaults the schema already supplies;
   - existing device → update `device_info`, `last_seen`, (don't touch `label` or `status`).
5. Branch on `status`:
   - `declined` → `fail(403, "This device is not allowed.")`;
   - `pending` → create a `sign_ins` ticket for this device's user id and return
     `202 {waiting:true, ticket, message:"Waiting for the administrator to allow this device…"}`,
     exactly as `login()` does for `approve_each`. The extension polls `POST /api/login/wait`
     (reused unchanged) until the admin approves;
   - `approved` → `return session(request, user, "extension")` (issues the bearer token).

**Admin approval of a pending device** reuses `PUT /api/admin/users/{id}` with
`{status:"approved"}` (the existing `approve` handler) and, so a device that is mid-wait proceeds
immediately, mark its waiting `sign_ins` entry `"allowed"` in that handler — mirror the tail of
`approve_each()`. The real-time `PUT /api/admin/sign-ins/{id}` path also keeps working.

**Keep** `/api/login` and `/api/login/wait` (the admin console still logs in with
username/password). **Remove** `/api/signup`: delete the route and the `signup` handler, since
member self-registration no longer exists. The admin is still created at bootstrap in
`storage.py`.

**`public_user()`** must gain device fields (`label`, `status`, `device_info`) so the extension
can show them; keep it backward-compatible for the admin/website.

### 9.3 Admin settings (server/server.py `configure`)

Extend `configure()` with two keys, following the existing switch:

- `service_password`: validate `1..256` chars, store `password_hash(value)`. Recommended: do
  **not** sign out existing device sessions on reset (a reset should not drop live calls); it
  only affects future Start-support attempts. (Flagged as a builder-settable detail in §11.)
- `device_approval`: accept `"auto"`/`"manual"`, store as-is.

Return both (password only as a boolean "is set", never the value) from the admin config GET
(~1010) so the console can render current state.

### 9.4 Device management in the console (server/static/console.*)

- `GET /api/admin/users` (handler `users`) already lists non-admin rows; extend its projection
  with `device_id, label, device_info, first_seen, last_seen`. Present device rows as a
  **Devices** list: label, browser/OS, status, online/listening (already computed), first/last
  seen.
- Actions reuse `PUT /api/admin/users/{id}`: `{status:"approved"|"declined"|"pending"}` for
  approve / decline / revoke (revoke = set back to `pending`, which `approve` already signs the
  user out for), and a new `{label:"…"}` branch to rename. Keep the existing `record_input`,
  `sentences`, `effort` per-device controls.
- Add `DELETE /api/admin/users/{id}` to remove a device entirely (new route + handler;
  cascades on `cases`→`turns`/`records` are already defined; delete the row and its sessions).
  Guard against deleting an `admin=1` row.
- Add the two service controls (service password set/reset field; approval mode auto/manual
  toggle) to the console settings section, posting through `configure`.

### 9.5 Extension changes

- **popup.html / popup.js:** remove the `#signForm` (URL/username/password/Sign in/Sign up).
  The extension auto-connects to the configured service (config.json `serverUrl`; keep an
  advanced way to change it, e.g. a small field or options page — builder's call per §11).
  The popup shows **"This device: `<label>` · `<status>`"**. **Start support**, when there is no
  live session, reveals a single **service-password** input + Unlock (replacing the old sign-in
  password field); on success it proceeds to start capture, on `pending` it shows the waiting
  message, on `401` an error.
- **background.js:** `deviceId` lives in `chrome.storage.local`; generate on first run. The
  recorder-injection on sign-in (`injectRecorder`) stays, now triggered when the device session
  becomes active.
- **offscreen.js:** replace `connect`/`signup` with a device-start call carrying
  `{device_id, device_info, password}`; keep the `login/wait` polling loop (it already exists for
  `approve_each`). Token stays in memory as today. `status()` reports `label`/`status` instead of
  `username`.
- **Disclosure stays:** the popup `.recnote` text and `recorder.js` `setBanner` badge remain, and
  the capture guards (`isPassword` skip and the two others restored after commit 82a5d57) are not
  touched. The disclosure now appears once the device is connected.

### 9.6 Existing accounts (migration)

Least-destructive and reversible: **leave existing non-admin accounts in place**. The new
extension never calls `/api/login`, so they simply go dormant; their data is untouched and the
admin can delete them from the Devices list if desired. The **admin** account is unchanged. No
data is rewritten. (The live experiment service on :8792 keeps running; the restart to pick up
`server/*.py` changes is the owner's to trigger, per project convention.)

### 9.7 Tests (server/test_server.py)

The suite currently creates members via `/api/signup` and signs them in via `/api/login`. It
must be reworked to the device flow: set a service password as admin, start a device via
`/api/device/start` (auto and manual paths, including the pending→approve→wait resolution),
assert the `status='approved'` gate still blocks a pending/declined device from protected routes,
and cover device rename/revoke/delete. Follow TDD when implementing (write these first).

## 10. End-to-end behavior (acceptance)

1. Admin sets a service password and leaves approval on **automatic**.
2. A fresh browser opens the extension → it auto-connects → popup shows
   "This device: Chrome 142 · Windows · approved" (auto-approved on first start) or
   "… · new" before the first start.
3. Operator clicks **Start support** → enters the service password → support starts; the device
   appears in the admin's Devices list with first/last-seen.
4. Admin switches approval to **manual**; a new device that enters the correct password shows
   "Waiting for the administrator…" and the device appears **pending**. Admin approves → the
   waiting extension proceeds.
5. Wrong password → "Incorrect password", no start. Admin revokes a device → it is signed out and
   must be approved again.
6. Recording disclosure (popup note + page badge) is visible throughout; password fields are
   never captured.

## 11. Left to the builder

- Exact popup layout and wording, and where the advanced "change service URL" control lives
  (small field vs. options page).
- Exact `device_info` string format (e.g. `"Chrome 142 · Windows 11"`).
- Console Devices-panel layout and labels (a visual mockup can be made if wanted).
- Whether resetting the service password also signs out live devices — recommended **no**
  (don't drop calls); confirm if the owner prefers otherwise.
- Whether to offer the admin a one-click "sign out all devices" action (nice-to-have, not
  required).
