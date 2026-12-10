# Design: Combine `key-dev` into main, excluding input recording/monitoring

Date: 2026-12-10

## Intent and why
Bring the work on `key-dev` (77 commits ahead of `release_123`: device auth, operator
accounts, admin console, native Q&A desktop window, Codex provider, typing-rhythm work)
into the main line of `video_chat_extension`, **but leave out the keyboard/clipboard/click
input recording and monitoring feature ("group 1")**. The user considers only that
monitoring feature "security-related"; the auth/access-control features stay.

The result is delivered on a **review branch**, as a **single combined state (no preserved
history)**. `main` and the live `:8790` service are not touched, and the service is not
restarted.

## Goals
- Review branch whose tree == `key-dev`'s tree, minus all input-recording/monitoring code.
- All kept features intact: device auth, approved-devices, operators, "Start support"
  approval, admin console (device mgmt, view-as, answer length, depth of thinking), native
  Q&A desktop window (`window-helper/`, `windows/`, `desktop-window.js`), Codex provider,
  humantype/typing improvements, learning/knowledge, Q&A cases + turns.
- Full test suite green on the review branch (server tests + JS unit tests + e2e), with
  recording-specific tests removed, not left failing.
- Clean, reviewable final diff.

## Non-goals
- Not landing on `main`, not pushing, not restarting the live service.
- Not touching the live `assistant.sqlite3` data.
- Not preserving `key-dev`'s commit history on the review branch.
- Not re-disclosing or re-enabling recording in any form (the old `release(crack)` covert
  changes do not come along; the whole feature is removed).

## Anti-goals (would make this a failure)
- Any residual code path that records keyboard, clipboard, clicks, or autocomplete values,
  or any server endpoint that still ingests/stores/serves such records.
- Breaking device auth / operator sign-in / the Q&A flow while removing recording.
- Removing the `cases`/`turns`/`knowledge` Q&A machinery (recording *reuses* `cases`, but
  cases are the Q&A context and must stay).

## Constraints
- `main` is now a single parentless commit holding `release_123`'s tree; `key-dev` is on the
  old history at `9c84a43`. The two share no git merge-base, so this is a tree snapshot +
  surgical removal, not a three-way merge.
- Live service runs from the main checkout on `:8790`; the review branch lives in its own
  worktree so the live checkout is never touched.

## Approach (chosen: snapshot + surgical excision)
1. New worktree + review branch off `key-dev`'s tree (isolated from the live main checkout).
2. Remove the recording/monitoring feature across these touchpoints:
   - **Delete** `extension/recorder.js`.
   - **manifest.json**: drop the `recorder.js` content-script entry; drop any permission left
     unused once recorder is gone (verified, not assumed); rewrite the description so it no
     longer claims to record keyboard/clipboard/click input.
   - **extension/background.js**: remove the `record` message relay to the server and the
     `recordInput` storage mirror.
   - **extension/offscreen.js**: remove `record_input` state handling and the storage mirror.
   - **extension/popup.{html,js,css}**: remove the recording disclosure note, the
     show-recorded-input UI, and related styles/handlers.
   - **server/server.py**: remove `record()` (input-ingest), the `/records` HTTP endpoint,
     `admin_user_records`, `set_record_input`, `record_span`, the `record`/`record_setting`
     **input** emits, the input-driven case rolling *inside* `record()`, the
     `RECORD_LIMIT/CONTEXT/TAG` constants, the `record_input` field in the user serialization
     + admin update path, the `app.record(uid, "typed", text)` call in the Typing-button flow
     (~line 1734), and the `records`-row count in the case-list query. Also remove the
     `"records"` key returned by the per-case endpoint / `app.state(case)`.
     - **KEEP (not input recording — shares the name):** `app.recordings` (owner →
       `(case_id, Recording)` live **audio** capture from `speech.py`), the `recording`
       event and its `listening` flag, `stopped()`, `roll_if_stale()` + `CASE_MAX_AGE` (the
       call-capture 6-hour roll, used by Start support), the case "being recorded now"
       delete guards, and `admin_users`' `listening` status. These power Start support, the
       call transcript and the Q&A overlay — removing them is an anti-goal.
   - **server/storage.py**: remove the `records` table, its index, the `tag` migration, and
     `add_record` / `records` / `delete_record` / `records_between`. Keep `cases`, `turns`,
     `sessions`, `devices`, `knowledge`.
   - **server/static/console.{html,js,css}**: remove the "Recorded input" section and its
     fetch/render/delete logic and the `record_input` admin toggle.
   - **tests**: remove recording assertions/cases from `server/test_server.py` and
     `tests/e2e.mjs`; keep everything else.
3. Keep `cases` created on demand for Q&A; keep `roll_if_stale()`/`CASE_MAX_AGE` (call
   capture). Drop only the input-driven roll inside the removed `record()`.
4. Run the full suite until green, including a check that the server boots cleanly against an
   **upgraded** DB that still has the old `records` table and `record_input` column (the
   live DB's shape), as well as a fresh DB. Leave the result on the review branch. Do not
   land on `main`, do not restart the service.

### Why not the alternatives
- **Revert the recording commits**: recording was added interleaved with other features in
  shared commits (e.g. "Administrator features: user management, disclosed input recording"),
  so reverting can't isolate it without collateral damage.
- **Cherry-pick wanted features onto release_123**: 77 tangled commits, recording woven into
  feature commits — impractically conflict-prone.

## Calls made by the builder (not the user's to decide)
- Remove the `record_input` user column handling and admin toggle entirely (meaningless once
  recording is gone). New DBs won't create the column; old DBs keep it as an inert orphan —
  no migration to drop it, and code never references it.
- The Typing-button feature stays; only its `app.record(..., "typed", ...)` logging to the
  removed store goes. The feature no longer records what it typed (there's nowhere to record).
- Keep `cases`/`turns` Q&A and the audio-capture rolling; drop only input-record rolling.
- Decide per-permission in `manifest.json` what is now unused, by checking actual use.

## Open for the user
1. **Existing recorded data.** This change is scoped to a review branch and does not touch
   any live DB (a non-goal). On old DBs, the `records` table and its already-stored
   keystroke/clipboard/click rows would remain on disk but become unreachable (no endpoint,
   no UI). Default: leave them (no migration). If you'd rather, I can later run a one-off
   purge of recorded data against a specific DB — but as a separate, explicit step, not part
   of this change. Which do you want?
2. **Review branch name** (default: `key-dev-norecord`).
3. After review, how it reaches `main` is a separate, later step (not in this change).

## Left to the builder / plan
- Exact edits per file; which manifest permissions are now unused; which individual tests to
  drop vs. adjust. These go in the implementation plan (writing-plans) after approval.
