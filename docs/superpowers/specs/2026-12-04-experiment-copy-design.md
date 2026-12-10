# Experiment copy: design

**Intent.** A separate working copy of the whole project for an experiment that may be merged back into `main` later. The live service on port 8790 and its data must stay untouched, and the experiment runs as its own server that is started separately.

**Approaches.**
- **A: git worktree on branch `experiment` (chosen).** It shares the repository with `main`, so merging back is a normal `git merge experiment`.
- B: a full independent copy with its own history. Rejected because merging back means syncing two repositories.

**Setup as built**
- Worktree: `/home/luca/video_chat_extension-exp`, branch `experiment`, started from `9e33e53 release`. The 16 files that were uncommitted when we planned this had already been committed on `main` in that commit, so no extra snapshot commit was needed.
- Untracked parts copied from the live folder: `.env`, `extension/vendor`, `extension/models`, and `server/data`. The database was copied with SQLite's online backup and passed `integrity_check`.
- `server/.venv` was rebuilt from `server/requirements.txt`.
- Port **8792**. 8791 was the original plan, but the desktop audio helper already uses it (`helper/desktop_audio.py`, `extension/offscreen.js`). Tests use 18790 and 18795.
- `extension/config.json` points to `http://localhost:8792`. **Revert this before merging into `main`.**
- systemd unit `/etc/systemd/system/video-chat-assistant-exp.service`: runs as `luca`, `PORT=8792`, writes only to its own `server/data`, and is **disabled at boot**. It shares the live service's model cache (`HF_HOME=/var/cache/video-chat-assistant/huggingface`), which holds downloaded models only.

**Use**
```
sudo systemctl start video-chat-assistant-exp     # open http://<host>:8792/
sudo systemctl stop video-chat-assistant-exp
journalctl -u video-chat-assistant-exp
```
Load the extension from `/home/luca/video_chat_extension-exp/extension` so it talks to 8792.

**Merging back:** in the worktree, revert `extension/config.json` to 8790. Then, in the live folder, run `git merge experiment` and `sudo systemctl restart video-chat-assistant`. Data is not merged: the experiment's database stays separate.

**Removing it:**
```
sudo systemctl stop video-chat-assistant-exp
sudo rm /etc/systemd/system/video-chat-assistant-exp.service
sudo systemctl daemon-reload
git worktree remove --force ../video_chat_extension-exp
git branch -D experiment
```
