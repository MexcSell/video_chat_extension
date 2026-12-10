# Approved devices per account, and console tidy-up — design

**Date:** 2026-12-09
**Branch:** demo (served by the experiment service on :8792)
**Status:** approved by the owner 2026-12-09 (item 6 added at approval)

Audience: an engineer who knows this repo. Self-contained; no need for the conversation.

---

## 1. Intent and why

The owner asked for five changes. Four are small console/extension tidy-ups; one is a project:

1. Put **Download my extension** in the top bar, left of the signed-in name, with no explanation text.
2. Remove the **profile** (console card, popup "Show profile", API, prompt). Learning covers it.
3. Save the conversation (questions and answers) **as a text file download**, from the Questions & answers card and from the Q&A window.
4. **Each account has a list of approved devices.** A sign-in from a device on the list connects at once; from any other device it waits for the administrator. Allowing it adds the device to the list. The administrator can delete devices. Device information never includes the IP address.
5. Show connection status of the **website, extension and devices as icons**: green when connected, red when not.
6. *(Added at approval.)* **Start support in the extension asks for the account's password every time** before it starts.

Why (as far as stated, plus the evident reason): the owner wants to control *where* each account is used — an account's password alone should not let it in from an unknown computer — and wants the account list readable at a glance.

## 2. Decisions made with the owner

- **One computer = one device** (owner's choice B). The website and the extension in the same Chrome are one device.
- **How the two are linked: the extension shares its device ID with the website** (owner's choice 1). Not a hardware fingerprint (identical office PCs would collide; a new monitor would break it).
- **Operators are not exempt**: an operator build's sign-in also goes through the device check.
- **Windows app**: its own device for now. Linking it to the browser's device via the window helper is deferred.

## 3. Goals

- Unknown device → sign-in waits for the administrator; known device → immediate.
- Website + extension in one Chrome profile share one device and one approval.
- Administrator sees each account's devices (name derived from browser/OS, first/last seen, connected or not) and can delete any; deleting ends that device's sessions at once.
- No IP address stored, shown, or used for device identity anywhere (also remove it from the waiting sign-in tooltip).
- Status icons replace the "Online/Offline" and "connected/offline/listening" text.
- Conversation export as plain text. Profile gone without losing anyone's saved profile text.

## 4. Non-goals / anti-goals

- No hardware fingerprinting, no IP-based identity, no geolocation.
- No device check for the **administrator account** (it would lock the owner out; it is the approver). *My call — see §9.*
- Not linking Chrome and Edge (or two Chrome profiles) on one PC: they are separate devices.
- No change to the input-recording disclosure (badge, popup note, self-view, password skip).
- Must not weaken: build-token rules from the 2026-12-07 spec (decision 10), the `?as=` guard, the admin 409 guards.

## 5. Constraints

- Python aiohttp + sqlite server; Chrome MV3 extension; vanilla JS console; Windows app (`windows/voice_core.py`) already handles a waiting sign-in (`/api/login/wait`).
- The existing waiting-sign-in machinery (`app.sign_ins`, `/api/login/wait`, `PUT /api/admin/sign-ins/{id}`, console allow/deny buttons) is reused for "waiting for device approval".
- Tests: `cd server && .venv/bin/python -m unittest test_server`; `cd tests && node e2e.mjs` (and `xvfb-run -a node e2e.mjs --headed`). Never restart :8790; restart :8792 only when asked.

## 6. Approaches considered (device linking)

| | How | Trade-off | Picked |
|---|---|---|---|
| **1. Extension shares its ID** | The extension creates a random device ID; on the assistant's own site a content script hands it to the page; website and extension sign-ins both send it. A browser without the extension uses an ID the site keeps in `localStorage`. | Exact and unforgeable by a similar PC. Chrome vs Edge = two devices; Windows app separate. | **Yes** (owner) |
| 2. Fingerprint from computer details | Hash of OS, cores, memory, screen, time zone. | Identical PCs collide (one approval admits both); hardware changes force re-approval. | No |
| 1 + window helper | Native helper writes a machine-wide ID the Windows app also reads. | Only where the helper is installed; more moving parts. | Deferred |

## 7. The how (decided)

### 7.1 Devices (item 4)

**Data.**
- New table `devices(id INTEGER PK, owner → users(id), digest TEXT NOT NULL, info TEXT NOT NULL DEFAULT '', first_seen REAL, last_seen REAL, UNIQUE(owner,digest))`. `digest` is `digest(device_id)` — the raw ID is never stored. A row exists only for **approved** devices.
- `sessions` gains `device INTEGER` (the `devices.id` the session was started from; NULL for the admin and for sessions that predate this change).

**Device ID.**
- Extension: generated once (`crypto.randomUUID()`-strength, ≥128 bits), kept in `chrome.storage.local.deviceId`, sent as `device` in its `/api/login`.
- Website: the login form sends `device` too. Its value comes from the extension when present, else from `localStorage.vcaDevice` (generated on first use).
- Linking — **the website's ID wins** (settles the usual order: website approved first, extension installed after). A content script, active **only on the origin of the build's `serverUrl`**, reads that origin's `localStorage.vcaDevice` (content scripts share the page origin's `localStorage`):
  - If the site already has an ID and it differs from the extension's, the **extension adopts the site's ID** (stores it in `chrome.storage.local.deviceId`). If the extension was not signed in (waiting, or not yet tried), it signs in again at once with the adopted ID, so an already-approved computer connects with no second approval. If it was already signed in with its own approved ID, it keeps the session and uses the adopted ID from its next sign-in.
  - If the site has no ID yet, the **site adopts the extension's** (the content script writes it to `localStorage.vcaDevice` before the console reads it).
  - The ID is never published to, or read from, any other origin.
  - Consequence (accepted): a freshly loaded extension may send one waiting sign-in under its own new ID before the user opens or reloads the website in that Chrome. While waiting, the popup says so and adds "Open the website in this Chrome to use its approval." The stale waiting ask lapses on its own (`SIGN_IN_WAIT`).
  - Re-downloading a build (new unpacked folder → fresh storage) re-adopts the site's ID the same way, so token rotation does not need a new device approval.
  - Builds are **not** stamped with a device ID: a zip copied to another computer must still be approved there.
- Windows app: generates its own ID once and keeps it in a **separate file** next to the app (e.g. `device.json`) that the downloaded zip never contains, so unzipping an update over it keeps the same device; sends it at login.

**Device info (no IP).** Browser name and major version, OS, and client kind (website / extension / Windows app), derived from the User-Agent (and the Windows app's own platform string). Shown as e.g. "Chrome 131 · Windows 11". Updated on each sign-in; `last_seen` updated on sign-in and while connected.

**Sign-in flow (`/api/login`, all clients, every non-admin account incl. operators and build-token sign-ins).**
1. Password / build token check as today.
2. No `device` (or malformed) → 400 "This app is out of date — download it again." No grace period: on :8792 there are no operators and own builds are a day old. New extension builds show the server's message on the gate and do not retry-loop on 400; the Windows app shows the server's message.
3. `(owner, digest(device))` in `devices` → session at once, `sessions.device` set.
4. Otherwise → the existing waiting flow (202 + ticket), with the ask carrying `device` digest + info. The administrator's **Allow** inserts the `devices` row and releases the session; **Deny** refuses as today.
- `approve_each` is **removed** (setting, column use, console control): the device list replaces it. *My call — see §9.*
- **Sign-up**: `/api/signup` also takes `device` + info; when the administrator approves the account, that device is added to its list, so a new user is not asked twice. *My call.*

**Administrator.**
- Under each account row: its devices — icon + info, first/last seen, green/red connection dot, **Delete**. Waiting sign-ins show the new device's info (not an address) with Allow / Deny, as today.
- `DELETE /api/admin/users/{id}/devices/{device}`: removes the row, ends that device's sessions and closes their sockets. The next sign-in from it waits again.
- Deleting an account deletes its devices.

**Migration.** Existing accounts start with an empty list, so each one's next sign-in from each computer waits once. Existing sessions keep working until they end (they have `device` NULL and are not tied to any row). *My call; alternative: end all sessions at upgrade.*

### 7.2 Status icons (item 5)
- Per account: a **globe** (website), a **puzzle piece** (extension) — each green if a socket of that kind is open, red if not; the extension icon also carries the "listening" state (e.g. pulsing or a small dot) and a tooltip with the text. Per device: a **computer** icon, green if any socket from a session of that device is open **or** a request from one of its sessions arrived in the last 30 s (the Windows app has no lasting socket outside a call; it checks its session every 10 s), red otherwise. Track this as an in-memory "last activity per device", not a DB write per request.
- Inline SVG, with `title` and `aria-label` text so it stays accessible and testable. Colour is not the only signal: tooltip text says "connected"/"not connected".

### 7.3 Download button (item 1)
- Top bar, immediately left of the signed-in name: **Download my extension**. The Chrome extension card is removed (it would be empty). Hidden for operator accounts (add `operator` to `public_user`). Success/failure shows briefly next to the button (tooltip or small status), not a paragraph.

### 7.4 Profile removal (item 2)
- Remove: console "Your profile" card, popup "Show profile" + dialog, `profile-get/save` relays, `GET/PUT /api/profile`, the `{profile}` part of the answer prompt and its "Use the profile…" wording (keep "learned reference passages").
- **No data lost**: once at upgrade, each account's non-empty `users.profile` becomes a Learning entry titled "Profile" (and the legacy `profile.txt` path is retired). Builder picks the cleanest way to create a ready lesson with searchable passages without calling the LLM. The column may stay, unused.

### 7.5 Conversation as text (item 3)
- A **Save as text** button in the Questions & answers card and in the Q&A window (`/panel`). Downloads `conversation-<case title or id>-<date>.txt` of the **currently shown case**: header (case title, date), then each turn as `Q:` / `A:` blocks in order. Client-side from the items already loaded; no new endpoint unless the window lacks the data.

### 7.6 Password at Start support (item 6)
- Every press of **Start support** in the extension opens a small password dialog (masked input, Cancel / Start). Support starts only after the server accepts the password. Stop support needs nothing.
- Server-enforced, not just a popup check, and **the password is the account's own password** (`users.verifier`, the same one used on the website; never the build token). Nothing new is created or issued: no second password, no one-time code. The extension opens the capture socket (`/ws/audio` or `/ws/text`) and sends `{"type":"confirm","password":...}` as its **first message**; the server checks it against `users.verifier` before it accepts any audio or text, then replies `{"type":"confirmed"}`. Wrong → the server closes the socket with "Incorrect password". After 5 wrong tries in 10 minutes for that account → refused with "Too many wrong passwords. Try again in a few minutes." for the rest of the window. A capture socket from an extension session that does not confirm first is closed and records nothing.
- The password is typed in the popup, passed to the offscreen document only for that socket's first message, and never stored (not in `chrome.storage`, not kept in memory after sending).
- **Operators** today have no password (their `verifier` holds the build token). *My call:* move operator tokens to `ext_verifier` (like own builds; one-time migration for existing operators), and give operators a password the administrator sets: **Create & download** gets a password field, and **Reset password** is offered on operator rows too. An operator without a password sees "Ask your administrator to set your password" at Start support. Rotate still replaces only the token.
- The overlay/panel's own start controls (if any start capture) go through the same dialog.

## 8. Tests to add (summary)
- Server: known device connects; unknown waits; allow adds it; deny doesn't; delete ends only that device's sessions; operator and build-token sign-ins also checked; admin exempt; no `device` → 400; signup device added on approval; no IP in any users/devices/sign-ins response; profile API gone and profile migrated to a lesson.
- e2e: website and extension in one Chrome share one device (one approval covers both); a second profile waits; delete device → signed out and waits again; icons green/red; Save as text content; header button downloads the build; no profile UI.

## 9. My calls for the owner to check
1. Administrator account skips the device check.
2. `approve_each` is removed (the device list replaces it).
3. The device used at sign-up is approved together with the account.
4. Existing sessions are left running at upgrade; only new sign-ins are checked.
5. Old clients that send no device ID are refused with "out of date — download it again" (no grace period).
6. Saved profiles move into Learning as a "Profile" lesson.
7. Website ↔ extension linking: the website's existing ID wins; the extension adopts it from the site's own storage. A new extension may wait once until the site is opened in that Chrome.
8. Builds are never stamped with a device ID (a copied zip still needs approval on the new computer).
9. A device counts as connected while it has an open connection or was active in the last 30 s (so the Windows app shows green while signed in, not only during a call). The Windows device ID lives in a file the download never overwrites.

10. Start support asks for the account's own password every time; the server checks it as the capture socket's first message (no ticket, no new password); 5 wrong tries per 10 min then refused.
11. Operators get an administrator-set password (Create & download + Reset password); their build token moves to `ext_verifier`.

## 10. Left to the builder
- Exact content-script hand-off mechanism and the console's wait for it (with a short timeout).
- UA parsing details and icon artwork.
- Lesson creation path for migrated profiles.
- Whether `last_seen` updates on a timer or on events.
