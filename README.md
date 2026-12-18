# Video Chat Assistant

**Version 3.0.0** · Chrome extension `3.0.0` · 2026-12-10

Run `server/run.sh`, then open `http://localhost:8790/`. The extension listens to the other side of a call, turns their speech into text, and streams a suggested reply from an OpenAI-compatible LLM.

The extension does not record what you do in the browser: no keyboard input, clipboard, clicks or autofilled values. It sends the call tab's audio while **Start support** is on, the questions you type into its question box, and what it needs to sign in.

## What's new in 3.0.0

- **Input recording is removed.** The extension no longer records keyboard input, copied or pasted text, clicks or autofill. The popup's **Show recorded input**, the console's **Recorded input** card, the operators' **Recording: on/off** switch and the server's recorded-input endpoints are gone. Databases from earlier versions keep their old recorded rows on disk, but nothing reads or shows them any more.
- **Console pages.** Administrators move between three pages with the tabs in the top bar: **Home** (Questions & answers, Learning), **Models** (Models, Windows app) and **Accounts** (Accounts, Operators). The **Accounts** tab counts what is waiting for an answer.
- **Permissions.** The Accounts list has a **Permission** column instead of **Status**: the administrator makes an approved person a **User** or an **Administrator**.
- **Change password.** Every account changes its own password next to its name in the top bar.
- **Several extensions per account.** Every **Download my extension** makes a new build, and the builds downloaded before keep working, so an account can use the extension in several browsers at once. **Revoke** in the **Extensions** column stops them all.
- **Device approval.** A sign-in from a computer an account has not used before waits for the administrator (see [Devices](#accounts-and-cases)).
- **Operators.** The administrator creates named operators, each with their own stamped extension build. Website accounts download their own build with **Download my extension**.
- **Start support approval.** Per account, **Start support** can go ahead at once or wait for the administrator.
- **View** lets the administrator work inside another account's **Questions & answers**.
- **Depth of thinking**, per account, with **Answer length** under **Settings** in Questions & answers.
- **ChatGPT (Codex)** as an answer and learning model, the desktop Q&A window helper, and the Windows app.

Earlier releases: `v1.0.0` (extension 1.2.0) and `2.0.0`, both on the old history.

The speech can become text in two places. The extension build an administrator gives an operator always transcribes on the service. The in-browser rows are kept for reference: the operator build has no **Transcription** control and ships no browser speech runtime.

| Transcription | Where speech becomes text | What the extension sends | Engine |
| --- | --- | --- | --- |
| On the service device | Server | Call audio, as Opus, at once or in chunks of up to 3 seconds | faster-whisper, model chosen in the console |
| In this browser · Whisper | Chrome, on your computer | Text only | Whisper (`tiny.en`, `base.en`) on WebAssembly |
| In this browser · Vosk | Chrome, on your computer | Text only | Vosk small English |

In every method the server writes the answer and sends it back to the overlay. You can run speech recognition and an OpenAI-compatible LLM on your own machines. Claude is an optional hosted model. The extension never captures your microphone, and it keeps no transcript on your computer. It stores settings only. The separate [Windows app](#windows-app) is different: it listens to your own microphone, because its job is to translate what you say.

## What travels between the extension and the server

- **Audio, service-device method.** The extension compresses the call with Opus, set to 24 kbit/s, about a tenth of uncompressed audio. **Send call audio every (ms)** in the console’s **Models** card sets how much audio it gathers before sending, from 0 to 3000 ms. The default, 0 ms, sends the audio as soon as it is compressed, with no added delay. A longer interval sends fewer messages, and the server hears speech up to that much later. A change applies from the next **Start support**.
- **Text, browser methods.** The call audio goes to the recognizer uncompressed and never leaves the computer. The overlay shows the recognized text as soon as it is ready, and the extension sends it to the server at once.
- **Text from the server.** Questions, answer text and status reach the extension and the console as they happen. Answers stream as they are written.
- **Stop.** **Stop support** tells the server first, and the server reports the call as stopped at once. The last few seconds of audio, or the last sentence, still follow and are answered. You can start again right away.

On the service machine, systemd starts `video-chat-assistant.service` at boot. Use `systemctl status video-chat-assistant` to check it and `journalctl -u video-chat-assistant` to read its logs. From another computer, use the machine’s address on port 8790 in both the browser and the extension. For encrypted access over SSH, run `ssh -N -L 18790:127.0.0.1:8790 luca@SERVER_IP` on that computer and open `http://127.0.0.1:18790/` there.

## Install the in-browser speech runtime

The browser methods need a speech runtime and models inside the extension. They are not in the repository. Download them once on the service machine:

```
python3 server/fetch_assets.py
sudo systemctl restart video-chat-assistant
```

`server/run.sh` runs the download itself the first time. The systemd service does not, so run the command above.

The script downloads pinned releases of Transformers.js with ONNX Runtime Web, vosk-browser, two Whisper models and one Vosk model (190 MB) into `extension/vendor` and `extension/models`. It verifies the runtimes and the Vosk model against checksums and takes the Whisper models from a fixed repository revision. Operator builds never include the runtime or the models; they stay in the repository's `extension/` folder for anyone loading it from a checkout. To change the set:

```
python3 server/fetch_assets.py --whisper tiny.en base.en small.en   # small.en adds 250 MB
python3 server/fetch_assets.py --no-vosk
```

Without the download the browser methods are not installed. The operator extension build never includes them and always uses the service-device method.

The browser methods recognize English. For other languages, use the service-device method with a multilingual model and an empty `STT_LANGUAGE`.

## Accounts and cases

Sign in with the supplied **admin** credentials. New users sign up in the console.

The console has three pages for administrators, chosen with the tabs in the top bar: **Home** holds **Questions & answers** and **Learning**, **Models** holds the **Models** and **Windows app** cards, and **Accounts** holds the **Operators** and **Accounts** cards. The page is part of the address (`#home`, `#models`, `#accounts`), so a reload or Back keeps it. A number on the **Accounts** tab, and in the browser tab's title, counts what waits for the administrator: accounts to approve, sign-ins from new computers, and Start support requests. Users have only **Home**, with no tabs.

Every account can change its own password with **Change password**, next to its name in the top bar. It asks for the current password and the new one twice. The browser where it was changed stays signed in, and so do the account's extensions; other sign-ins with the old password end. Wrong current passwords count toward the same limit as sign-in. Operators have no **Change password**: the administrator sets their password.

On the **Accounts** page the administrator approves or declines registrations: an account waiting for approval carries an **Awaiting approval** tag, a declined one a **Declined** tag. The **Permission** column shows whether an account is a **User** or an **Administrator**, and for an approved person the administrator changes it there. An administrator sees the **Models** and **Accounts** pages and manages every account; there can be several. Nobody changes their own permission, so there is always an administrator. An operator is always a user. A changed account is signed out and signs in again with its new permission. An administrator's own row is tagged **You**. Icons show each account's connections: a globe for the website and a puzzle piece for the extension, green while connected and red when not. The extension's icon pulses while it listens to a call. The **Accounts** list shows human accounts and operators together; operator rows carry an **Operator** tag.

**Operators** are the named people who use the extension. In the **Operators** card, type a name and, if the operator will use **Start support**, a password, then click **Create & download**: the service makes an operator account for that name and downloads a Chrome extension zip stamped with the operator's sign-in. Names are unique, ignoring case. In the list, the operator's name can be edited (press Enter; it only changes what is displayed, and the build keeps working). **Rotate build** downloads a new stamped build and makes all the operator's earlier builds stop working, signing the operator out. **Delete** removes the operator with their questions and answers. Delete is offered for every account except the administrator, which is also how a leftover account from the removed device sign-in is removed: those accounts keep their data, cannot sign in, and are never deleted automatically. **Cancel** undoes an approval or a decline: the account awaits approval again, and an approved one is signed out at once. **View** opens that account's **Questions & answers** in the console. A banner names the account, and every button acts on it, until **Return to my account**. **Reset password** sets a new password for another account and signs it out, so the account uses the new password next time.

The **Extensions** column counts each account's extension builds. **Revoke** stops all of them at once, for a lost or shared build, and signs them out; the website and the Windows app stay signed in. The account can download a new build afterwards, and for an operator **Rotate build** sends one.

**Devices.** Each account has a list of the computers it signs in from, shown in its **Devices** column: the browser and system (for example "Chrome 159 · Linux" or "Windows app · Windows 11"), when it was first and last seen, and a computer icon, green while that device is connected. No IP address is kept or shown. A sign-in from a listed device goes straight in. A sign-in from any other computer, on the website, in the extension or in the Windows app, waits: it shows "Waiting for the administrator to allow this sign-in…", and the account's row shows "New device wants to sign in" with **Allow** and **Deny**. Allow adds the device to the list. A sign-in that is not answered within 10 minutes, or whose app stops waiting, is dropped. The computer an account signed up from is added when the account is approved. **Delete** next to a device removes it and signs that device out at once, so its next sign-in waits again. Operators are checked the same way. The administrator's own account is never asked.

The website and the extension in one Chrome count as one device. When the extension sees the assistant's website open in its Chrome, it takes the website's device ID, so a computer allowed for the website needs no second **Allow** for the extension. An extension waiting for approval says so: "Open the website in this Chrome to use its approval." The Windows app keeps its own device ID in `device.json` next to its settings.

Each account has its own generation mode, learned material and Q&A history. **Start support** continues the case open in Questions & answers, the one **Video chat case** shows, every time: it never makes a new case while there is one, and makes one only for an account that has none yet. To start afresh, press **New** first; Start support then goes on in that case. A capture that keeps running opens a fresh case six hours after the current one began and goes on transcribing into it. Stopping capture saves the final transcript. Pick a case under **Video chat case**, in the case bar of Questions & answers, to review or delete it. You can also type a question there. **New**, in the case bar, starts a new conversation. It is refused while support is running, because the running call already has its own case. Every card in the console has a **–** button that minimizes it to its title, and **+** opens it again. The browser remembers which cards are minimized. The server saves transcripts and answers in SQLite under `server/data/`. Audio is processed in memory. There is no profile any more: what it held belongs in **Learning**. On upgrade, each account's saved profile becomes a ready **Learning** item titled "Profile", so its answers keep using it.

**Save as text**, in the case bar of Questions & answers, downloads the open conversation as a plain text file (`conversation-<case>-<date>.txt`), one `Q:` and `A:` pair per question.

**Depth of thinking**, under **Settings** with **Answer length**, sets how much the model thinks before answering: **Low** (the default) answers at once, **Medium** and **High** think first and answer later. It belongs to the account and applies everywhere it is signed in.

Generated replies are written as natural, conversational speech that can be read aloud immediately. They lead with the main point, use short paragraphs and selective bold emphasis, and reserve lists for questions that genuinely need several points or steps.

Questions & answers looks and works the same everywhere: the website's Home page, the extension's overlay and **Open in own window**, the desktop window, the console's **Open window**, and the [Windows app](windows/README-QA.txt), whose window is the model for the others. The bar at the top shows the connection, or that support is running, with **Hide conversation** and **Settings**. Under it, the case bar has **Video chat case**, **Save as text** and **New**, with **Delete case** apart on the right. **Video chat case** lists the account's cases, newest first, with when each began, how many questions it has, and which one support is listening in. The case on screen is the one **Start support** continues, every time, so one meeting can go on over several runs; Start support makes no new case. Picking another opens it in every window of the account (the website, the extension, Open window, the Windows app), and questions and Start support go to it. The picker marks that case "Start support continues it", and the extension's popup names it. The Windows app starts support in the case on its own screen. When a window shows a case only for itself (picked while support ran, or with View as), the picker says which case Start support continues instead; pick the case from the list to open it. **New** starts a fresh case. While support runs, a picked case is only shown in that window and support goes on in its own case; after support stops, pick it again to open it. The pick is kept by the service while it runs; restarting the service forgets it, and Start support begins a new case again. With **View as**, an administrator's pick only shows the case in their own window and never moves the account's. Then come **Transparency**, **Text size** and **Spacing** (the overlay and windows; the Home page has Text size and Spacing). **Settings** has the same choices everywhere, in the same order: **Answer generation**, **Answer length** and **Depth of thinking** (the account's own, so a change shows in every window), then **Theme**, **Capture** and **Fit question and answer automatically**. Every window has the one layout, the question and its answer with the conversation beside them; there is no **Layout** to choose. What only one window can do stays its own: **Select text** in the browser windows, and in the Windows app **Always on top**, **Call audio from**, its keys and **Sign out**. In a small panel, under 420 px high or 560 px wide, they move under **Settings** so the answer keeps its room. On the left are the question and, under it, its answer. While the other person speaks, their words show in the question view as they are recognized, in italics with a cursor, until they become the question. A line divides the question from its answer; drag it to give either more room. With **Fit question and answer automatically** (under **Settings**, on unless switched off), the question view has the room while the other person speaks and while their question waits for its answer; once the answer comes, the question is one line and the answer has the rest. When the other person talks again, even while an answer is still being written, their words take the question view and the room back at once. The answer goes on being written, and saved, in **Conversation**. When their words become the next question, or **Generate Answer** or **Ask** asks one, the answer still being written stops. It keeps what it wrote, marked "Stopped for the next question", and the new answer is written. A dragged line stays where it was put until the view changes; with the setting off, it stays there. Answers can use paragraphs, highlighted terms, lists, inline code and code blocks. **Conversation**, on the right, lists every question and answer of the case. Click a question to read it again; **Back to the latest** returns. Drag the divider at the conversation's left edge to make it wider or narrower, as the Windows app's divider; each window remembers the width. On narrow screens, **History** opens the conversation. The answer and the conversation always show their scroll bars. At the bottom are the question box, **Ask**, **Typing**, **Insert** and **Generate Answer**. A window shows only the buttons it can use.

## Learning

The **Learning** card, under **Questions & answers**, holds what the assistant has learned. Every answer is based on it. Each account learns for itself.

Type or paste into the box at the bottom of the card, or drop files on it. **Add files** chooses them. Pasted pictures are added as files. Then choose the **Analysis model** and click **Learn**. As soon as text is extracted, the server saves it as searchable prompt passages and marks the item **Ready for answers**. The selected model adds a title, summary and up to 3,000 characters of reference notes. If analysis times out, the saved text stays available. Pictures need successful model analysis before they can be used. Uploaded files are deleted after processing. **Delete** removes the item and its prompts.

| You give it | How it is read |
| --- | --- |
| Text | As typed. Up to 200,000 characters at once. |
| Web address, alone on a line | The server fetches the page and reads its text. A link to a PDF, document or picture is read as one. Up to 10 at once. Addresses on private networks are refused, including after redirects. A video page, such as YouTube, gives only its page text. Upload the video instead. |
| Pictures (PNG, JPEG, GIF, WebP, up to 5 MB) | The analysis model looks at the picture. It needs a model that accepts images: Claude Code does, and so do vision models on an OpenAI-compatible endpoint. |
| Documents (PDF, Word (.docx and .doc), PowerPoint, Excel, OpenDocument, text, Markdown, CSV, JSON, HTML, subtitles) | Their text. A scanned PDF has no text: learn its pages as pictures. PDF needs `pypdf` (in `requirements.txt`). Legacy .doc needs LibreOffice Writer on the server. |
| Videos and recordings (MP4, WebM, MKV, MOV, MP3, WAV, M4A and more, up to 200 MB) | The loaded speech model transcribes the first 30 minutes of the sound, in 30-second pieces so a running call can use the model in between. Learning never loads a model. It needs a speech model loaded under **Models**. |

The analysis model reads at most 40,000 characters of each source. **Same model as answers** uses the **LLM model**. The list offers the endpoint models and any Claude models enabled for your account. SQLite stores model-independent text prompts containing source passages of up to 1,200 characters or the analysis notes. The server retrieves matching prompts from the signed-in account, with recent material as a fallback, and sends up to 6,000 characters of references per answer. Older items remain searchable. The assistant treats notes as reference material.

## Models

The console shows the **Models** card to the administrator only, on the **Models** page. Its speech model, LLM model and audio interval apply to every account. On the first start after this change, every account takes the models the administrator had selected.

The speech selector lists the models supported by the installed faster-whisper package. It applies to the service-device method. **Load model** downloads missing files and loads the selection. Calls already running on the service device switch to it from their next sentence. **Unload** releases the model and turns off server speech for everyone. It is refused while a call uses the model. Typed questions and the browser methods still work.

The selector names each model and shows its ID and size, for example **Whisper Large V3 · large-v3 · 3.1 GB · downloaded**. A downloaded model shows its size on disk. Any other shows its download size, which the server asks Hugging Face for once. Without internet access, only downloaded models show a size. **Whisper Large V3** (`large-v3`) and **Whisper Large V3 Turbo** (`large-v3-turbo`) are the most accurate, and they are already downloaded on the service machine. The service machine has no GPU. Measured there with the server’s settings, a 6-second sentence takes about 4.3 s with Large V3, 3.6 s with Large V3 Turbo, and 1 s with the default `small.en`. Answers arrive later by about the same amount. The other person’s words appear as live text less often while the model is busy.

The operator build has no speech-model choice: the service transcribes with the model above.

The administrator can change the shared OpenAI-compatible API base URL, and choose the model from the **LLM model** list, which shows every model the endpoints offer, grouped by where it answers from. **Automatic** selects the first model returned by the endpoint. Changing the endpoint resets the model ID to automatic selection.

Approved accounts share the Claude models already configured on the service. The administrator chooses Claude Opus, Sonnet or Haiku under **Models → LLM model** for everyone's answers. Each approved user can also select Claude under **Learning → Analysis model**. Requests use the service's Claude Code subscription and each account has its own history, learning notes and Claude working directory.

On a new installation, install Claude Code for the service user, run `claude setup-token`, set `CLAUDE_CODE_OAUTH_TOKEN` in the project root's `.env`, and restart the service. The token stays on the server. The server runs `claude -p` with tools disabled and session persistence off.

To connect GPT through a ChatGPT plan, the administrator clicks **Models → Connect ChatGPT**, opens OpenAI's device sign-in page and enters the displayed code. The service keeps its login in `DATA_DIR/codex`. Once connected, the same button reads **Replace GPT token**: it opens ChatGPT's device sign-in in a new tab and signs in again in `DATA_DIR/codex-login`. Only when that sign-in finishes does its `auth.json` replace the token in use, so an abandoned or refused sign-in leaves GPT working. Approved accounts can use that plan for Learning. The administrator can select **ChatGPT (Codex) → GPT · account default** and click **Save model** for shared answers. The console checks the connection with a short GPT request and refreshes the available models from the CLI's account-specific catalog. Each request runs as an ephemeral, text-only Codex turn with the website's prompt and any attached learning image. The final reply appears when the turn completes.

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `HOST`, `PORT` | `0.0.0.0`, `8790` | Listen address |
| `DATA_DIR` | `server/data` | Persistent database |
| `ADMIN_PASSWORD` | Supplied administrator password | Optional override on first initialization |
| `LLM_URL` | `http://172.17.0.1:18100/v1` | Initial LLM endpoint |
| `LLM_MODEL` | First model from the endpoint | Initial model ID |
| `LLM_EXTRA` | None | More OpenAI-compatible endpoints, separated by commas, such as Ollama's `http://127.0.0.1:11434/v1`. The **LLM model** list offers their models as `host:port - model`, for example `127.0.0.1:11434 - qwen3.8:27b`. These requests turn thinking off, or set it to low for gpt-oss, which cannot turn it off, and allow 400 tokens so that thinking leaves room for the reply. |
| `CLAUDE_CODE_OAUTH_TOKEN` | None. Read from `.env` | Enables the service's Claude models for answers and learning across approved accounts |
| `CLAUDE_BIN` | `claude` on `PATH`, else `~/.local/bin/claude` | The Claude Code executable |
| `CODEX_CLI` | `codex` on the service's `PATH` | OpenAI Codex CLI executable used for ChatGPT device sign-in and GPT requests |
| `CLAUDE_DIR` | `$CACHE_DIRECTORY/claude-code`, else `~/.cache/video-chat-assistant/claude-code` | Claude Code's own settings directory for the assistant |
| `STT_MODEL`, `STT_LANGUAGE` | `small.en`, `en` | Initial server speech model on a new installation, and the language. Use an empty language for autodetection. |
| `TRANSLATE_MODEL` | `large-v3` | Initial translation model of the Windows app on a new installation |
| `KOKORO_DIR` | `$CACHE_DIRECTORY/kokoro`, else `~/.cache/video-chat-assistant/kokoro` | Where the Kokoro 82M files are kept. Under systemd that is `/var/cache/video-chat-assistant/kokoro`. |
| `SILENCE_END` | `0.7` seconds | Pause for the current answer method, in every transcription method |

Use HTTPS when connecting across an untrusted network so passwords, session credentials, and call data are encrypted in transit.

## Chrome extension

There are two ways to get a build. Each is the extension already holding the service URL and one account's sign-in:

- **A website account downloads its own.** Anyone who signed up on the website (and was approved) signs in to the console and clicks **Download my extension**, at the top of the page next to their name. The build signs in as that account, with no password. Every account downloads its own, so several people can each use the extension under their own name. Every download is a new build, and the builds downloaded before keep working, so the account can use the extension in several browsers or on several computers at the same time. They all show the same questions and answers. Start support runs one call per account at a time: while one extension listens to a call, another extension of the same account is told "Support is already running for this account". The administrator's **Revoke** stops every build of the account; a revoked build shows "revoked". The build's token is not the website password; it signs in only the extension, and a password reset does not change it. Loaded in the Chrome where the website was already allowed, the extension signs in once the website is open in that Chrome; in another Chrome it waits for the administrator like any new device.
- **An operator's, from the administrator** (below).

1. The administrator creates the operator in the console (**Operators** card, **Create & download**) and sends the downloaded zip to that person. The zip is the extension, already holding the service URL and that operator's sign-in. It is a secret: send it only to that operator. To replace a lost or exposed build, use **Rotate build**; the old one stops working. Unzip it, then at `chrome://extensions` enable **Developer mode**, click **Load unpacked**, and select the extracted `video-chat-extension` directory. To update an existing copy, replace its files and click **Reload**.
2. There is nothing to sign in to. The extension signs in by itself under the operator's name when Chrome starts and shows that name in its popup. If the build was not stamped, the popup says "This build is not provisioned — ask your administrator." If the administrator rotated or deleted the operator, or the account downloaded a newer build of its own, it says "This build was revoked — download a new one from the website, or ask your administrator." and does not retry.
3. The service computer transcribes the call tab's audio (Meet, Zoom, Teams or Discord in the tab). The popup has no **Transcription**, **Speech model** or **Call audio** controls.
4. Choose an answer mode before starting support. The first sign-in sets it to **Manual**; a choice made after that is kept. **Current method** answers after a short pause. **Sentence / paragraph** waits for a longer pause. **Manual** collects speech until you click **Generate Answer** at the bottom of the Q&A overlay.
5. On the call tab, click **Start support** and **Show overlay Q&A**. **Panel transparency** controls how much of what is behind the panel shows through it, text included: 0 % is solid and 80 % the most see-through. The panel's own **Transparency** slider, under its bar, does the same. Drag the overlay to move it (or tick **Select text** to select and copy instead), and its edges to resize it. Type a question in the box at the bottom of the overlay and press Enter or **Ask** to get an answer without anyone saying it. Keys typed in the box are not passed on to the call page, so most of its keyboard shortcuts do not fire. A page that listens for keys before the overlay sees them can still react. **–** in the overlay's bar minimizes it to the bar; **Pop out** opens it in its own window and **Hide** closes it. The console's **Open window** has the same question box.

**Settings** in the bar opens a second row: **Answer generation**, **Answer length** (how many sentences an answer has, 1 to 30), **Depth of thinking**, **Theme** (dark or light), **Capture** and **Fit question and answer automatically**. **Text size** (12 to 40 px) is never made smaller to fit: a long question, a long answer or a long conversation scrolls. **Spacing** (0 to 40 px, 12 unless changed) is the space between the question and its answer, and between the questions and answers of the conversation. The number of sentences belongs to your account: it applies to every window and app signed in to it, from the next answer on (3 unless changed). The console sets it in the same **Settings**. Every answer has exactly that many sentences, short questions included: when the direct answer is shorter, the model goes on with detail, a reason, an example or a follow-up. Each bullet or numbered step counts as one sentence. The **Question and answer** layout (the default) is the one described above. **List** shows every question and answer side by side; drag the divider to change the split. The overlay, **Open in own window** and the desktop window share their settings; the console's **Open window** and the Home page each keep their own in the browser.

### See another app through the Q&A window

Install the window helper once on the computer running Chrome. The operator build includes it. Click **Open in own window** and expand **Set up desktop transparency** to see the install command for your extension ID. Run that command from the extracted `video-chat-extension/window-helper` folder. For a source checkout, use the repository’s `window-helper` folder. The installer needs Python and downloads PySide6. On Linux the desktop also needs compositing enabled. [Window setup instructions](window-helper/README.txt)

Set **Panel transparency** above 0 % and click **Open in own window** again. The desktop window opens at the saved transparency and shows whatever is behind it. Change the slider in the extension or the window's own **Transparency** for an immediate update. As in the Windows app, 0 % is solid and 80 % is the most see-through, so the panel can always be found again.

The console’s **Open window** always opens its own browser window on the computer showing the website, not on the computer where the extension is installed. Allow pop-ups for the site if the browser blocks it. Its **Hide conversation** is the same choice as the Home page's: pressing either one changes both, and the browser remembers it.

The question box takes several lines: Shift+Enter starts a new line, and the box grows to eight lines, then scrolls. Enter asks. **Insert** puts the box's text in as the answer to the latest question, in place of the model's answer.

Pictures, recordings and videos can go in the question with its text, everywhere Questions & answers is. Each shows above the box with a small picture or a sign and its name, and **×** takes it out again. A question carries up to 10 files; **Ask** waits until they are uploaded, and a question can be files alone. Pictures (PNG, JPEG, GIF or WebP, up to 5 MB) go to the model as pictures. A recording reaches it as what was said in it, written out by the loaded speech model. A video reaches it as what was said in it and four still pictures spread over it. The question keeps their names, as `[Picture: …]`, `[Recording: …]` and `[Video: …]`. Files wait on the service for two hours; one taken out, or asked with, is deleted. Under the buttons on the right of the box are **Add file** (several at once), **Capture-Image**, **Capture-Audio** and **Capture-Video**. In the browser a file can also be pasted into the box or dropped on it. The Windows app pastes copied pictures and files with Ctrl+V.

The capture buttons capture the computer where the extension or the Windows app runs:
- **Capture-Image** puts in a picture of one program, or of its screen.
- **Capture-Audio** records its sound.
- **Capture-Video** records one program, or its screen, with the sound.

**Settings → Capture** chooses what Capture-Image and Capture-Video take: **One program** (the standard) or **Entire screen**. Each window remembers the choice; the extension's windows share theirs, and so do the website's Home page and its Open window.

Press a recording button to start; it turns red and shows **Stop** and the time. Press it again to put the recording in the question. A recording stops by itself after 2 minutes.

The extension:
- Each capture opens a small window. Chrome first asks what to share; nothing is captured without that choice. With **One program**, Chrome offers only program windows and browser tabs: pick the program (or the tab) to capture. With **Entire screen**, it offers only screens. A web page cannot pick the program for you; Chrome always asks. While it records, the window says so and has its own **Stop**.
- For sound, share the entire screen with **Share system audio** (Windows) or a tab with **Share tab audio**. Chrome shares no sound with a program's window, so Capture-Video of a program's window has no sound; a tab, or **Entire screen**, gives a video with sound. Capture-Audio always offers screens and tabs, with their sound. Chrome shares no system sound on Linux.
- **Capture-Audio** pressed in the extension while support runs records the call's sound directly, without asking. Pressed on the website, it asks like the other buttons.
- On the website's Home page and its **Open window**, the buttons ask the extension signed in to the same account, as Typing does. Chrome's choice then appears on that computer. Capturing never works for an account opened with **View as**.

The Windows app:
- With **One program**, Capture-Image and Capture-Video take the program last used: the window of another program you clicked in last (the one Typing types into), never the Questions & answers window. It is taken as the program draws itself, also where other windows cover it. A minimized program is not taken; show it first. If that program is closed during a video, the video ends and keeps what was recorded. With **Entire screen**, they take every screen, and the window steps out of the picture for a moment.
- **Capture-Audio** and **Capture-Video** record what the speakers play (the **Call audio from** device), never the microphone.
- A recording runs beside Start support and does not change what support sends.

**Typing** (F8) types what is in the question box at that moment into the page, like a person, at the typing speed the administrator sets in the console under **Models → Windows app → Typing speed**: keys per second, from 0 to 30, 12 unless changed. The Windows app follows the same setting. At 0 the whole text goes in at once, as a paste would put it. Otherwise it stops when it is done, and: words come in quick bursts, it pauses between phrases and before each new sentence, and now and then it hits a wrong key, erases it and types it correctly. It types as a keyboard does, wherever the focus is on the page (the box you clicked last, also inside an iframe): every character is sent as key events and, where the focus takes text, as text. It does not check what has the focus. It stops at once when the focus moves, you press a key, or you move the mouse on the page; F8 again and Esc stop it too. Press Typing again with the same question on the same page and it goes on from where it stopped, first erasing a slip it had not yet corrected. When the whole text is typed, the question box empties and, if you pressed Typing from it, takes the keys again, so the next question goes into the box and not into the page. Lines are typed with Shift+Enter, so a chat box does not send them; it never sends Enter on its own. **Generate Answer** is F9. The keys show on the buttons. **Type casually**, under the typing speed in the console, makes Typing write as people do in a chat. Each message picks a few habits at random, so some messages stay as written: a sentence starts lowercase, "I" becomes "i", apostrophes are left out ("dont", "im", "thats"), the last period and periods that end lines are left out, and the comma after "yeah", "so" or "well" is left out. It always leaves out the ** and ` marks of bold and code. Words and their order never change. It is off unless the administrator turns it on, and applies to the extension's Typing at once. The console's question box has a **Typing** button too (F8 on the console page; F8 again or Esc stops it). In the console and its **Open window**, Typing goes through this service to the extension signed in to the same account, which types into the web page in front in its browser, in the box that has the focus there. Move to another site, put the focus in its box, and Typing goes there. The extension's **Open in own window** types the same way. The service's own pages (the console and its window) are never typed into. If one of them is in front, Typing goes to the web page that was in front just before. On a page opened before the extension was installed or updated, Typing adds itself to the page the first time; no reload is needed.

The same steps work in any call that runs in a Chrome tab: Google Meet, Zoom in the browser, Microsoft Teams on the web, and Discord on the web.

**Start support** in the extension first asks for the account's own password, the one used on the website. The Windows program (Questions & answers) does not ask: its sign-in always takes the password, so the service knows its session and lets it start without one. Admin approval still applies to it. For an operator it is the password the administrator set in the **Operators** card (or later with **Reset password**); an operator without one is told to ask the administrator. The password is checked by the service when the call connection opens and is not kept. Wrong passwords at Start support and at sign-in count together: after five in ten minutes, both refuse even the right password for a while. An extension build signing in with its own token is not affected. The **Start support** column in the user list decides what happens after the right password: **Automatic** (the default) starts support at once; **Admin approval** makes it wait. The popup then says "Waiting for the administrator to allow Start support…", and the account's row shows "Wants to start support" with **Allow** and **Deny**. Allow starts support. Deny stops it with "The administrator did not allow Start support." With no answer in 10 minutes it stops, and **Cancel** in the popup withdraws the request. Each Start support asks again. Chrome already marks the tab as captured while it waits, but nothing reaches the service before Allow. The administrator's own account never waits. If the connection to the service drops during a call, support stops and asks to be started again. Telling the other participants that the call is transcribed, where the law requires it, is up to you. While a call is being transcribed, the panel's bar shows **Support running · listening to the call** with a red dot, and Chrome marks the tab as captured.

**Call audio.** Chrome silences a tab while it is captured. The extension plays the call back to you at your device’s normal quality, so the call sounds the same. Stopping support returns the tab to normal.

**Storage.** The first Vosk start unpacks its model into the extension’s own browser storage (about 70 MB) so later starts are fast.

## Windows app

Every account downloads the Windows app with **Download for Windows** in the console's top bar, to the left of **Download my extension**. The zip holds only the app and the service's address, never a sign-in, and any approved account can sign in to the app. The **Windows app** card, with the app's models and typing speed, is shown to the administrator only, on the **Models** page.

You speak. The app turns your speech into English while you speak, then works in one of two modes:

- **Typing.** As you speak, it types the English text into the box that has the keyboard focus, in any Windows app. It enters one character at a time, like a person, at the typing speed in keys per second, and pauses briefly after punctuation; at speed 0 it enters the whole text in one go. The administrator sets the speed in the console (0 to 30, 12 unless changed). The app follows that setting. Line breaks are typed as spaces, so a chat box is never sent by accident. A hotkey, Ctrl+Alt+Space by default, starts and stops listening, so you do not have to click the app and take the focus away from the box. The app never types into its own window, and it stops typing if another window takes the focus.
- **Speech.** As you speak, it reads the English text aloud with Kokoro 82M. Text that became final while the voice was speaking is read next. While the voice plays, **Ignore the microphone while the voice plays** discards what the microphone hears, including your own words. With headphones or a virtual cable, turn it off. You choose the voice, its speed and the output device. For the people in a call to hear it, play it on a virtual audio cable and select that cable as the microphone in the meeting app.

**I speak** chooses the spoken language, Japanese by default. The text and the voice are always English, because Whisper translates into English only. Choose your language rather than **Detect automatically**: detection takes about twice as long.

**Process on** chooses where the work runs:

| Process on | Speech → English text | English text → English voice | Install |
| --- | --- | --- | --- |
| Service device (default) | Whisper Large V3 on the server | Kokoro 82M on the server | `install.bat` |
| This computer | faster-whisper on the PC: Large V3, Medium or Small | Kokoro 82M on the PC | `install.bat`, then `install-local.bat` |

Nothing waits for a pause, and nothing detects speech: no silence detection, no level threshold and no voice activity detection. On the service device, the app streams the microphone to `/ws/voice` as 16 kHz PCM in 100 ms blocks while it records. The server translates all the audio it holds, again and again, one pass at a time. A word is final once two passes in a row agree on it, and it goes back to the app at once, which types or speaks it. The words that may still change go back too, and the app shows them in grey. Once the server holds 10 seconds, it lets go of the audio of finished sentences. At 20 seconds it makes every word final, so the audio stays inside Whisper's 30-second window. **This computer** works the same way, on the PC. The server keeps none of the audio or text.

Measured on the service machine's processor, one pass takes about 1.1 s with Whisper Small, 2.7 s with Medium and 5 s with Large V3. Text appears one to two passes after it is spoken. From Japanese the wait is sometimes much longer. The word order differs from English, so as more is heard Whisper rewrites the start of the English sentence, and nothing becomes final until two passes agree. In a test with a synthesized Japanese recording and Whisper Small, the text sometimes trailed by 8 to 14 seconds. Each pass decodes once, without Whisper's retries at higher temperatures, so a pass never takes several times longer than the last.

Without voice detection, Whisper also writes text for silence and room noise. A few sentences it writes for silence are dropped: segments that are exactly "Thank you for watching!", "You" and the like. Other invented sentences are typed. In a test of 60 seconds of quiet room noise, "I'm sorry, but I'm sorry." was typed several times. Use the hotkey to stop listening while you are not speaking.

Connecting takes the service device URL, your name and your password. The download fills in the URL. The app keeps the session for 7 days and never saves the password. It checks the service device every 10 seconds. The status line is green while connected, amber when the service device has the model this mode needs turned off, and red when the service device cannot be reached or the session has ended.

While listening, the app shows the final English text as it comes. If the microphone sends only silence for 3 seconds, the app says so. Windows does that when desktop apps may not use the microphone, under **Privacy & security > Microphone**. The microphone meter only shows the level. It decides nothing.

After updating, restart the service so that it has `/ws/voice`, and run `install.bat` again on the PC: the app now needs the `websockets` package. An app connected to a service that has not been restarted says that the service does not translate live yet. `POST /api/voice/translate` still serves older copies of the app.

In the **Windows app** card, under **On the service device**, the administrator chooses the translation model, loads or unloads Kokoro, and sets the **Typing speed** in keys per second, from 0 to 30 (12 unless changed; 0 enters the text all at once). The Windows app and the extension's Typing both follow it. Only multilingual Whisper models are offered: the English-only, Turbo and Distil-Whisper models cannot translate. Both models load on first use. Turning one off makes the app report that it is off, and **This computer** still works.

The app is Python with tkinter. It needs Python 3.10 to 3.13 from python.org (the embeddable Python has no tkinter, and kokoro-onnx does not yet support 3.14). Unzip the download, run `install.bat`, then `start.bat`. `README.txt` in the download explains each setting.

The app has hardly been run on Windows. Everything except the Windows calls was tested on Linux: live translation, typing pace, settings, both processing places with the real models, and the window with stand-in audio devices, including the status line and the silence warning. These are untested: typing into other apps with `SendInput`, the hotkey, real microphones and output devices, and the `.bat` files.

| Check on Windows | Expect |
| --- | --- |
| Run `install.bat`, then `start.bat`. Connect. | The status shows **Connected as** your name. |
| Typing mode, typing speed 0. Click into Notepad, press Ctrl+Alt+Space, say a Japanese sentence. | The English text appears in Notepad at once. |
| Typing speed 3 keys per second. | The text appears letter by letter. Clicking another window stops it. |
| Speech mode. **Test voice**. | You hear the English voice on the chosen device. |
| Speech mode with a virtual cable as the meeting's microphone. | The other person hears the English voice. |
| `install-local.bat`, then **This computer**. | The first sentence downloads the models, then works without the service device. |

## Desktop meeting apps (helper, not in the operator build)

Chrome can capture only its own tabs. The repository's `helper` folder holds `desktop_audio.py`, a small program that copies what the speakers play so a desktop meeting app (Zoom, Teams, Discord) could be heard. The operator extension build does not include it and its popup has no **Call audio** setting, so it is not used with that build; the extension listens to the call tab only. The helper's own options (`--list`, `--device`, `--file`, `--new-token`) are unchanged for anyone running it from a checkout.

## Testing

Automated, from the repository:

```
cd server && .venv/bin/python -m unittest test_server      # server: text and Opus input, stop, immediate delivery, settings, downloads
node --test tests/segmenter.test.js                        # pause detection in the extension
cd windows && ../server/.venv/bin/python -m unittest test_voice_core   # Windows app: live translation, typing pace, settings, SendInput layout
cd tests && npm install && npx playwright install chromium
node answer-format.mjs                                    # streaming answer formatting and mobile history
node e2e.mjs                                              # the operator extension end to end, headless (no audio)
xvfb-run -a node e2e.mjs --headed                         # also real tab capture and transcription; or node e2e.mjs --headed with a display
```

`tests/typing.mjs` and `tests/dbg.mjs` (Typing F8/F9 and the Q&A window's look) currently exit with a SKIPPED message: they still drive the removed sign-in and need rewriting against a stamped operator build. `npm run typing` therefore passes without testing anything. `e2e.mjs` takes only `--headed` and `--screenshot FILE.png`.

For the transparent desktop window, run `tests/window_alpha.py` with the helper’s Python environment on a composited X11 display. It samples desktop pixels while a separate window changes color behind the panel. The test file includes the command for a virtual display.

`e2e.mjs` starts a private server with a stand-in LLM, creates the operator "luca" as the administrator, unzips the stamped build the server returns and loads that build in Chromium. Headless, it checks that the extension signs in by itself with no prompt; the popup screens; **Sign out** and signing in again by reopening the popup; Start and Stop support; the overlay's question box; the console's Operators card (create, duplicate refused, rename, rotate, delete); that rotating a build revokes the old one with no retry loop; that a build with no name or token shows "not provisioned" and makes no login attempt; that website accounts each download their own build from the console (**Download my extension**), that it signs in as that account, that downloading again leaves the previous build signed in; that a new computer waits for the administrator, that the extension in the website's Chrome takes the website's approval with no second Allow, that a deleted device waits again, that a denied sign-in stops and is asked again from the popup; that Start support refuses a wrong password and, after five, the right one too; Start support set to **Admin approval** (the popup waits, the administrator denies, then allows); **Save as text**; the console's top bar, page tabs, icons, device list (no IP address), Permission, Start support and Extensions columns; and that no token or transcript is left in `chrome.storage`. With `--headed` it also captures a real tab that plays the recording and checks that the speech is transcribed and answered (audio sent at once and at an interval, live partial text, manual mode, the call still played back at the device's rate, the overlay's question view). In both runs it checks that Chrome contacted no host outside this computer.

The test opens the popup as a page and simulates the toolbar click. It does not join real meetings. Check these once by hand, with a second person or device in the call. Do the first row first: it is the method you already use.

| Where | Steps | Expect |
| --- | --- | --- |
| Any call tab, **On the service device** | Reload the extension. Click its toolbar button, **Start support**, **Show overlay Q&A**. | It works as before the update, and you still hear the call. |
| Google Meet, `meet.google.com` | Join in Chrome. Click the extension, **Start support**, **Show overlay Q&A**. Have the other person speak. | Their words appear in italics, then a question with an answer. You still hear them. Your own speech does not appear. |
| Zoom, **Join from your browser** | Same steps on the `app.zoom.us` tab. | Same. |
| Microsoft Teams, `teams.microsoft.com` | Same steps on the Teams tab. | Same. |
| Discord, `discord.com/app` | Join a voice channel in Chrome. Same steps. | Same. |
| Desktop app | Start the helper. Set **Call audio** to **Desktop app**. Use **Open in own window**. | Same, in the separate window. |
| Each row | Repeat with **In this browser · Whisper**, **Vosk**, and **On the service device**. Try **Manual** and **Generate Answer** once. | The popup names the method in use. Manual answers only after the button. |
