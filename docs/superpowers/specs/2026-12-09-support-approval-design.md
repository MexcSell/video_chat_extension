# Start support approval — short design

Status: approved ("go ahead", 2026-12-09).

## Intent
The administrator decides, per account, whether **Start support** begins at once after the account password,
or also waits for the administrator. The user list also loses its account-level First seen / Last seen columns.

## Goals
- Per-account setting in the user list, column **Start support**: *Automatic* (default, all existing accounts)
  or *Admin approval*. Website accounts and operators alike; the administrator's own account is never asked.
- With *Admin approval*, after the right password the popup shows
  "Waiting for the administrator to allow Start support…" with **Cancel**; the account's row shows
  "Wants to start support" with **Allow** / **Deny**.
- **Allow** starts support. **Deny** stops it with "The administrator did not allow Start support."
  No answer in 10 minutes (SIGN_IN_WAIT) → dropped, support stops with
  "No answer from the administrator. Press Start support to ask again."
  Cancel (or the socket closing) drops the request.
- One answer covers one Start support; each Start support asks again.
- Remove the First seen / Last seen columns. Each device keeps its "since · last" line.

## Non-goals
No change to the password check or its limit, to device approval, or to sign-in.

## Approaches
1. **Chosen: hold the capture socket open after the password** (`{"type":"waiting"}`), and send `confirmed`
   only after Allow. Reuses the existing first-message gate: nothing is recorded before `confirmed`.
2. Separate HTTP ask/poll before opening the socket: Chrome's tab stream must be taken within seconds of the
   click, so the stream would expire while waiting. Rejected.
3. Approve once per session/device: not what was asked (each Start support).

## Known cost
While waiting, Chrome already shows its tab-capture indicator on the user's computer (the stream is held
locally); no audio or text reaches the server before Allow.

## Left to the builder
Wire names: column `support_approval`, `PUT /api/admin/users/{id} {"support_approval": bool}`,
users list fields `support_approval` and `support_asks: [{id, since}]`,
`PUT /api/admin/support-asks/{id} {"allow": bool}`, offscreen status flag `supportWaiting`.
