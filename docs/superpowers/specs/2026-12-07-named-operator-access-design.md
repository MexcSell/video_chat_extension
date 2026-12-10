# Named-operator access — design

**Date:** 2026-12-07
**Status:** implemented on `demo` (2026-12-07…09); see the plan for commits and verification
**Supersedes:** `docs/superpowers/specs/2026-12-07-device-auth-design.md` — this removes the device-based access model (shared service password + `device_id` + Automatic/Manual approval) entirely and replaces it with per-operator named builds.

## Decisions after builder check (authoritative — override any looser wording below)

1. **Recording scope — always-on (whole session):** the extension auto-logs-in at startup and records keyboard + clicks **whenever it is connected/signed in**, in every tab, not only during a support capture. Call **audio** is still captured only between Start and Stop. This is the existing `recorder.js` behavior (gated on `signedIn` + `record_input`), so no gate change is needed — but it must be **honestly disclosed**: the on-page badge shows whenever recording is active, and the popup note states recording happens whenever the extension is connected (not merely "during support"). The admin `record_input` off-switch still stops it at once.
2. **Operator identity:** the admin-entered name is a **free-text display name** (spaces allowed, e.g. "Reception PC"), stored on the account and enforced **unique, case-insensitive** ("one registration per name"). The **login username is a generated stable id** (e.g. `op_<token_hex>`), embedded in the build with the token. **Renaming changes only the display name** and does not break a deployed build; only Rotate invalidates a build.
3. **Operator build is the only build, No-STT edition.** The operator build is the **No-STT edition**: the service device transcribes, with **no bundled in-browser speech models**. The **Small-STT edition and the in-browser Whisper/Vosk + desktop-helper paths are removed**; the console's generic "No STT / Small STT" download buttons are removed. Operators are **server-side STT + this-tab audio**. An unstamped build (no `name`/`token` in `config.json`) shows "This build is not provisioned — ask your administrator," and nothing else.
4. **Operator marker:** operator accounts carry a marker (an `operator` flag) so **Rotate / rename / delete target operators only** and cannot clobber a human or Windows account. "Create operator" refuses a duplicate display name.
5. **Account delete** generalizes to any non-admin account (so operators can be deleted); the admin-row guard (409) stays.
6. **Teardown:** remove `POST /api/device/start`, the `service_password` setting + hashing path, the `device_approval` setting and branch, and the device-scoped approve/decline/revoke additions; `GET /api/models` stops returning `service_password_set` / `device_approval`. Delete leftover device rows. **`/api/login` refuses an empty `verifier`** so a device-style row can never be logged into with an empty password.
7. **Create & download** = an **admin-authed `POST`** that provisions the operator (creates the account + token) and streams the stamped zip in one step; the token is embedded once and never returned again. A lost response is recovered with **Rotate** (re-issues the token, invalidates the prior build). Token-bearing downloads are admin-only.
8. **Rotate** resets the token and signs the operator out; the old build's auto-login then gets 401 and the popup shows "This build was revoked — get a new one from your administrator" (it does **not** retry-loop).
9. **Preserved:** `approve_each` stays for human accounts and is hidden for operators; `/api/login`, `/api/signup`, and website/Windows accounts remain; the console lists operators and human accounts together, with operators marked.
10. **Amendment 2026-12-09 — website accounts download their own build.** Accounts made by website sign-up had no way to use the extension (only the administrator could make builds, and only for operators). A signed-in, approved, non-operator account now downloads a build stamped for itself (`POST /api/me/extension`, from the website only, never ?as=). This narrows decision 7: operator builds stay admin-only; an account's own build is self-service. Its token is separate from the password (`users.ext_verifier`), signs in only `client:"extension"`, and survives a password reset. Downloading again replaces it and ends only that build's sessions (`sessions.build=1`); the website stays signed in. `approve_each` still applies: the extension shows "waiting" and polls `/api/login/wait`; a refusal shows "denied" with no retry. Disclosure is unchanged.

## Intent / why

Support operators should not log in, enter a password, or wait for approval. The administrator provisions **one extension build per operator**, stamped with that operator's **name**, a secret **token**, and the **service URL**. On launch the extension auto-authenticates under that name, shows one minimal screen, and begins support: it streams the call's audio to the service for transcription and records the operator's keyboard and click input (disclosed). The administrator identifies and manages each operator by name from the console.

The point is zero operator friction with a real credential behind it, and a single identity system shared with the existing accounts (so the console, the recorded-input view, and the Windows desktop app all keep working).

## Goals

- Install a provisioned build → it works immediately, under a known operator name, with no prompt, no sign-up window, no approval step.
- The administrator creates and manages operators by name, one registration per name.
- Registration is **not forgeable**: a per-name secret token is the credential, not the name alone.
- Input recording stays **disclosed and user-viewable** (on-page badge, popup note, password-field skip, operator self-view).
- Reuse the existing account system (`users` + `/api/login`); do not add a parallel identity. The Windows desktop client's own account flow is unchanged.

## Non-goals / anti-goals

- No operator-facing password entry, sign-up window, or approval gate.
- **No covert mode.** The disclosure elements are mandatory; a build that records input without the badge/note/self-view is out of scope and will not be produced. (This supersedes the `release(crack)` covert variant that was found on and removed from `main`.)
- No cursor-movement/mouse-position tracking — "mouse" means **clicks**, as captured today.
- No change to how the Windows desktop app authenticates.

## Constraints

- Chrome MV3 extension; Python aiohttp + sqlite server.
- The embedded token **is** the account password; auth reuses `POST /api/login` (`username` + `password` + `client`), which verifies a scrypt `verifier` and requires `status = 'approved'`.
- Operator accounts are created **approved** (no approval step).
- Fixed capture method in the operator build: **server-side transcription + this-tab audio**; the transcription/audio/model/helper pickers are hidden.
- Disclosure invariant stays ON in `extension/recorder.js` (password-skip + badge), `extension/popup.html` (note), and the self-view.

## Approaches considered

1. **Name-only identity (no secret).** Simplest, but anyone who installs the extension — or sends one crafted request — can register as any name, impersonate an operator, or flood fake names. Rejected on security.
2. **A separate operator identity system** (new table/endpoints distinct from accounts). Rejected: it duplicates the existing `users`/login/record-view/Windows plumbing for no benefit and splits the console in two.
3. **Chosen — name = an auto-provisioned account + embedded token-as-password.** "Create operator" makes a `users` row (`username` = name, `status = 'approved'`, `verifier` = scrypt hash of a generated strong token). The console packages the extension with `{serverUrl, name, token}`. The extension auto-logs-in via `/api/login`. One account per username = one registration per name. Everything downstream (console list, recorded-input view, record_input off-switch, Windows app) already works against accounts.

## The how (decided)

### Identity and provisioning (server)

- **Create operator (admin-only):** generate a strong token (e.g. `secrets.token_urlsafe(32)`), create a `users` row with `username = <name>`, `verifier = password_hash(token)`, `status = 'approved'`, `admin = 0`. Reject a name that already exists (one per name) unless the call is an explicit **rotate** (below). The token is returned **once**, only to the admin, for embedding — never stored in the clear, never returned again.
- **Download the build:** extend the existing extension-download path (`download_extension` → the zip writer that today writes `config.json = {"serverUrl"}`, server.py:1952) so a per-operator download embeds `config.json = {serverUrl, name, token}`. The natural flow is a single admin action, "**Create & download** operator build," that provisions the account and streams the stamped zip in one step.
- **Rotate / re-provision:** regenerating a build for an existing operator **resets the token** (new `verifier`), which invalidates the old build. Signs the operator out.
- **Delete operator:** reuse account deletion (removes the account and its recorded data), as the console already does.

### Removed (device-auth teardown)

- Endpoints/settings: `POST /api/device/start`, the `service_password` setting + its hashing path in `configure`, the `device_approval` setting and its branch, and the device-scoped approve/decline/revoke additions. `GET /api/models` stops returning `service_password_set` / `device_approval`.
- Columns `device_id`/`device_info`/`label`/`first_seen`/`last_seen` and the `users_device` unique index are no longer used by the auth path. (Leaving the columns in place is acceptable; a cleanup migration is optional and left to the builder.)
- The operator's display name is the account `username`; the `label` device field is not used for naming any more.

### Extension

- `config.json` gains `name` and `token` beside `serverUrl`.
- **Auto-login on launch** (in the offscreen/background session owner): `POST /api/login {username: name, password: token, client: "extension"}`, obtain the session token, open the events socket, begin. No `device_id`, no unlock/service-password flow — both removed.
- **Popup — one screen** (matching the supplied image), shown once the session is live:
  - header: "Video Chat Assistant" + live dot; operator **name** + **Sign out**;
  - status line (e.g. "Listening to this tab · Opus audio, sent at once");
  - **Show profile**;
  - **Answer generation** select;
  - **Start / Stop support** (primary; red while capturing);
  - **Show overlay Q&A**; **Open in own window**; **Panel transparency**.
  - **Disclosure (added to the image, required):** a **compact one-line recording note** under the status line, and a **"Show recorded input"** button beside **Show profile** (the operator self-view, reusing the `records-get` relay and `GET /api/records`).
  - Hidden/removed: the transcription, audio-source, model, and helper-token controls (method is fixed to server STT + tab audio), the Service-URL advanced section, and the password/unlock form.
- **Sign out** ends the current session and stops support; reopening the popup **auto-logs-in again** from the embedded token (no prompt).
- **Capture:** keyboard + clicks, unchanged, disclosed. The admin `record_input` off-switch and its server gate stay.

### Console

- Replace the **Service access** card (service password + Automatic/Manual approval) with an **Operators** area:
  - "**Add operator**": enter a name → **Create & download** the stamped build.
  - The existing user list becomes the operators list: per row — view recorded input (existing **View**), rename (updates the account name), **Rotate build** (regenerate token + re-download), delete, and the `record_input` toggle. Online/last-seen as available.
- Remove the shared-password field and the approval-mode toggle.

## What's left to the builder

- Token format/length and the exact storage call (reuse `storage.password_hash`, scrypt `salt.key`).
- Exact packaging mechanics for injecting `{serverUrl, name, token}` into the zip (extend the existing `config.json` write).
- Whether "rename" changes `username` in place (and the impact on a build already stamped with the old name — likely a rename does **not** re-stamp existing builds; document it).
- Minor UI copy and layout within the single screen.
- Optional schema cleanup of the now-unused device columns.

## Migration / compatibility

- This branch already merged the device-auth model. Teardown removes those endpoints/settings/UI; any device rows created during testing can be deleted via the existing account/device delete. No production data migration is expected on this experiment branch.
- `/api/login`, `/api/signup`, `approve_each`, and the Windows desktop client's account flow are **kept** unchanged.
- Disclosure guards must remain enabled throughout (`recorder.js`, popup note, badge, self-view).
