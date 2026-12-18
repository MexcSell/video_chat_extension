// Own the authenticated connection and audio stream. Credentials stay in this
// extension document and are never relayed to page overlays.
//
// Two ways to turn the call into text:
//   server   Send the audio to the service device, which recognizes it (/ws/audio).
//            It travels as Opus, gathered for the milliseconds that the service device's
//            settings name (0 to 3000). At 0 it is sent as soon as it is compressed.
//   browser  Recognize it here with Whisper or Vosk and send only text (/ws/text).
//            The audio goes to the recognizer uncompressed. Its text is shown here and
//            sent to the server at once.
// Neither captures the microphone, and no transcript is written to extension storage.
// Text from the server arrives as it happens.
const LOGIN_RETRY_MIN = 2000, LOGIN_RETRY_MAX = 30000;   // Milliseconds. Back-off between sign-in retries when the server cannot be reached.
const LOGIN_WAIT_EVERY = 2000;   // Milliseconds between asks while the administrator has not answered a sign-in yet.
let serverUrl = "", token = "", opName = "", mode = "current";
// The packaged build (an operator's, or one a website account downloaded for itself) signs in by itself.
// loginState is "ok" once signed in, "unprovisioned" when the build carries no name/token, "revoked" when the
// server refuses them (401), "waiting" while the administrator is asked to allow this sign-in (the account's
// "approve each sign-in" setting), "denied" when the administrator refused it; "" while that is not known yet.
let loginState = "", loginRun = null, signedOut = false, loginTimer = null, loginDelay = LOGIN_RETRY_MIN;
// Set when site.js gave this computer the website's device ID while a sign-in waits under the old one: the
// waiting stops and the sign-in starts again with the new ID, which the administrator may already have approved.
let deviceChanged = false;
const RESTART = "restart";
let evWs, evTimer, upWs, upTimer, capture, captureCase = null;
let connected = false, capturing = false, uploading = false, loading = false, error = "";
let supportWaiting = "";   // Start support is waiting for the administrator: the service's message.
let state = emptyState();
function emptyState() { return {type: "state", case_id: null, items: [], draft: "", partial: "", listening: false}; }
const BACKLOG = 300; // Chunks of 100 ms. Beyond this the recognizer cannot keep up with the call.
const HELPER = "ws://127.0.0.1:8791";
const AUDIO_EVERY_MAX = 3000; // Milliseconds. The service device chooses how long to gather audio, up to this.
const OPUS = {codec: "opus", sampleRate: 16000, numberOfChannels: 1, bitrate: 24000};
const wsBase = () => serverUrl.replace(/^http/, "ws");
const send = msg => chrome.runtime.sendMessage({to: "ui", ...msg}).catch(() => {});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const status = () => ({connected, signedIn: !!token, capturing, uploading, loading, error, serverUrl, waiting: supportWaiting,
  name: opName, state: loginState, mode,
  stt: capture?.stt, source: capture?.source, engine: capture?.engine?.label, audioEvery: capture?.opus ? capture.every : null});
const sendStatus = () => send({ev: {type: "ext-status", ...status()}});
// The account's settings come with the first state and as their own events; a later state (another case) has none.
let effort = "", sentences = 0;
const sync = () => send({ev: {...state, mode, ...(effort && {effort}), ...(sentences && {sentences})}});

async function api(path, method = "GET", data, authenticated = true) {
  const headers = {};
  if (data) headers["Content-Type"] = "application/json";
  if (authenticated) {
    if (!token) throw new Error("Start support first");
    headers.Authorization = "Bearer " + token;
  }
  const key = token;
  const response = await fetch(serverUrl + path, {method, headers, credentials: "omit",
    cache: "no-store", body: data === undefined ? undefined : JSON.stringify(data)});
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (authenticated && response.status === 401 && key === token) { await reset("Session expired. Signing in again…"); autoLogin(); }   // Signs in again unless this was a Sign out.
    throw Object.assign(new Error(result.error || "Server returned HTTP " + response.status), {status: response.status});
  }
  return result;
}

function apply(ev) {
  if (ev.mode) mode = ev.mode;
  if (ev.sentences) state.sentences = sentences = ev.sentences;
  if (ev.effort) effort = ev.effort;
  if (ev.type === "typing_speed") state.cps = ev.cps;
  if (ev.type === "state") { state = ev; return; }
  if (ev.case_id != null && ev.case_id !== state.case_id) return;
  if (ev.type === "question") {
    state.items.push({id: ev.id, question: ev.text, answer: "", done: false});
    if (!ev.keep_draft) state.draft = state.partial = "";
  } else if (ev.type === "partial") state.partial = ev.text;
  else if (ev.type === "recording") state.listening = ev.listening;
  else if (ev.type === "draft") { state.draft = ev.text; state.partial = ""; }
  else {
    const it = state.items.find(i => i.id === ev.id);
    if (it && ev.type === "answer_delta") it.answer += ev.delta;
    if (it && (ev.type === "answer_done" || ev.type === "answer_error")) { it.done = true; it.error = ev.error; }
  }
}

// ---- text recognized in this browser ----
// It is shown at once. The server's copy of it arrives later, so while this browser
// recognizes the call, its live text and draft come from here, not from the server.
//   cap.draft    finished sentences that wait for an answer (manual mode, or an unfinished paragraph)
//   cap.pending  text the server is turning into questions, oldest first
//   cap.partial  the sentence being spoken
const localCapture = ev => capture && capture.stt !== "server" && capture.caseId != null
  && ev.case_id === capture.caseId ? capture : null;

function showLocal(cap, draftChanged = true) {
  if (capture !== cap || state.case_id !== cap.caseId) return;
  const partial = [...cap.pending, cap.partial].filter(Boolean).join(" ");
  if (draftChanged) {
    state.draft = cap.draft;
    send({ev: {type: "draft", case_id: cap.caseId, text: cap.draft}});
  }
  state.partial = partial;
  send({ev: {type: "partial", case_id: cap.caseId, text: partial}});
}

function heard(cap, kind, text, boundary) {
  if (kind === "partial") {
    cap.partial = text;
    upload(cap, {type: "partial", text});
    return showLocal(cap, false);
  }
  // The same rule as the server's: a finished sentence is asked unless answers are manual.
  cap.partial = "";
  cap.draft = [cap.draft, text].filter(Boolean).join(" ");
  if (cap.mode !== "manual" && boundary && cap.draft) { cap.pending.push(cap.draft); cap.draft = ""; }
  upload(cap, {type: "final", text, boundary});
  showLocal(cap);
}

// Send text to the server at once. While the connection is down it waits here:
// only the newest partial matters, and a final replaces it.
function upload(cap, msg) {
  const out = cap.out, last = out[out.length - 1];
  if (last?.type === "partial") out.pop();
  out.push(msg);
  if (uploading && capture === cap) drain(cap);
}

function drain(cap, ws = upWs) {
  if (!cap.out.length || ws?.readyState !== 1) return;
  for (const m of cap.out.splice(0)) ws.send(JSON.stringify(m));
}

// Typing pressed in the service's own Q&A window: type it into the text box last used on a page in
// this browser, then tell the window how it went.
const windowRuns = new Set();
const typedBack = (run, result) => api("/api/type/done", "POST", {run, result}).catch(() => {});
async function typeForWindow(ev) {
  let reply;
  try { reply = await chrome.runtime.sendMessage({to: "bg", type: "type", text: ev.text, run: ev.run}); }
  catch (err) { reply = {error: err.message}; }
  if (reply?.started) windowRuns.add(ev.run);
  else typedBack(ev.run, reply || {error: "The extension did not answer"});
}

// ---- Capture-Image, Capture-Audio, Capture-Video: this computer's screen or sound, into the question box ----
// Chrome asks which screen, window or tab to share every time, in a small capture window (capture.html): Chrome lets
// only the page that asked use what was shared. A picture is taken at once; a recording runs there until it is stopped
// (the question box stops it at 2 minutes), and shows there while it runs. Capture-Audio while support runs records
// the call's sound that is already captured here, not a second capture, and needs no choice.
const CAPTURE_LONGEST = 125000;   // Milliseconds. A recording stops by itself past this.
const ATTACH_LARGEST = 100 * 1024 * 1024;   // Bytes. The service takes no larger recording or video.
const CHOOSE_WAIT = 180000, SAVE_WAIT = 120000;   // Milliseconds for a choice in Chrome, and for a recording to be saved.
const recordings = new Map();   // run -> {stream, recorder, done: Promise<Blob>, timer}: the call's sound, recorded here
const windowWaits = new Map();   // run -> resolve, for the capture window's next result
const websiteRuns = new Set();   // runs the website asked for: their results go back to it
const stamp = () => new Date().toISOString().slice(0, 19).replace("T", "-").replaceAll(":", "");

function fromWindow(run, wait) {
  return new Promise(resolve => {
    windowWaits.set(run, resolve);
    setTimeout(() => {
      if (windowWaits.get(run) !== resolve) return;
      windowWaits.delete(run);
      resolve({error: "Nothing came from the capture window in time."});
    }, wait);
  });
}
// The capture window's result: for whoever waits for it, or else (a recording that stopped by itself, or a closed
// window) for the question box as a capture_done event.
const endedRuns = new Set();   // runs whose final result came: a later one (the window closing after it) is ignored
function windowResult(run, result) {
  if (endedRuns.has(run)) return;
  if (!result.recording) {
    endedRuns.add(run);
    if (endedRuns.size > 200) endedRuns.delete(endedRuns.values().next().value);
  }
  const resolve = windowWaits.get(run);
  if (resolve) { windowWaits.delete(run); resolve(result); return; }
  if (result.recording) return;
  if (websiteRuns.delete(run)) captureBack(run, result);
  else send({ev: {type: "capture_done", run, result}});
}

function stopRecorder(rec) {
  clearTimeout(rec.timer);
  if (rec.recorder.state !== "inactive") rec.recorder.stop();
  rec.stream.getTracks().forEach(track => track.stop());
}

function recordCall(run, tracks) {
  const stream = new MediaStream(tracks.map(track => track.clone()));
  const type = "audio/webm";
  const recorder = new MediaRecorder(stream, {mimeType: MediaRecorder.isTypeSupported(type + ";codecs=opus") ? type + ";codecs=opus" : type,
    audioBitsPerSecond: 64000});
  const chunks = [];
  recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  const done = new Promise(resolve => { recorder.onstop = () => resolve(new Blob(chunks, {type})); });
  const rec = {stream, recorder, done};
  rec.timer = setTimeout(() => stopRecorder(rec), CAPTURE_LONGEST);
  recorder.start(1000);
  recordings.set(run, rec);
}

async function uploadFile(blob, name) {
  if (!token) throw new Error("Sign in first");
  const form = new FormData();
  form.append("file", blob, name);
  const response = await fetch(serverUrl + "/api/attachments", {method: "POST", headers: {Authorization: "Bearer " + token},
    body: form, credentials: "omit", cache: "no-store"});
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "Server returned HTTP " + response.status);
  return result;
}

// {attachment} for a picture or a finished recording, {recording: true, run} once a recording runs, or {error}.
// Capture-Audio pressed in this extension while support runs records the call it already hears. Pressed on the
// website (website), every capture goes through the capture window: Chrome asks here which screen or tab to share,
// and the window shows the recording until it stops.
async function captureFile(kind, action, run, website = false, area = "window") {
  if (!["image", "audio", "video"].includes(kind)) throw new Error("Unknown capture");
  if (!token) throw new Error("Sign in first");
  if (action === "stop") {
    const rec = recordings.get(run);
    if (!rec) {   // Recorded in the capture window.
      const saved = fromWindow(run, SAVE_WAIT);
      chrome.runtime.sendMessage({to: "capture", type: "stop", run}).catch(() => {});
      return saved;
    }
    recordings.delete(run);
    stopRecorder(rec);
    const blob = await rec.done;
    if (!blob.size) throw new Error("Nothing was recorded.");
    if (blob.size > ATTACH_LARGEST) throw new Error("The recording is larger than 100 MB.");
    return {attachment: await uploadFile(blob, `sound-${stamp()}.webm`)};
  }
  run = run || crypto.randomUUID();
  const call = capture?.stream?.getAudioTracks().filter(track => track.readyState === "live") || [];
  if (kind === "audio" && call.length && !website) { recordCall(run, call); return {recording: true, run}; }
  const chosen = fromWindow(run, CHOOSE_WAIT);
  const opened = await chrome.runtime.sendMessage({to: "bg", type: "capture-window", run, kind, area}).catch(err => ({error: err.message}));
  if (opened?.error) { windowWaits.delete(run); throw new Error(opened.error); }
  const result = await chosen;
  return result.recording ? {recording: true, run} : result;
}

const captureBack = (run, result) => api("/api/capture/done", "POST", {run, result}).catch(() => {});
// Capture-… pressed on the website: capture here, then tell the website's question box how it went.
async function captureForWebsite(ev) {
  let result;
  if (ev.action !== "stop") websiteRuns.add(ev.run);
  try {
    const done = await captureFile(ev.kind, ev.action, ev.run, true, ev.area);
    result = done.error ? {error: done.error} : done.recording ? {recording: true} : {attachment: done.attachment};
  } catch (err) { result = {error: err.message}; }
  if (!result.recording) websiteRuns.delete(ev.run);
  captureBack(ev.run, result);
}

// A file pasted, dropped or added in a question box of this extension, in pieces (see VCPanel.sendInParts).
const arriving = new Map();   // upload -> {chunks, size, name, mime}
async function filePart(msg) {
  if (msg.first) arriving.set(msg.upload, {chunks: [], size: 0, name: String(msg.name || "file"), mime: String(msg.mime || "")});
  const file = arriving.get(msg.upload);
  if (!file) throw new Error("The file did not arrive whole. Add it again.");
  const bytes = Uint8Array.from(atob(String(msg.data || "")), c => c.charCodeAt(0));
  file.size += bytes.length;
  if (file.size > ATTACH_LARGEST) { arriving.delete(msg.upload); throw new Error("larger than 100 MB"); }
  file.chunks.push(bytes);
  if (!msg.last) return {ok: true};
  arriving.delete(msg.upload);
  return uploadFile(new Blob(file.chunks, {type: file.mime}), file.name);
}

function openEvents() {
  clearTimeout(evTimer);
  if (!token) return;
  // typing=1: this extension can type for the service's Q&A window (Typing there arrives as type_text).
  // window=1: it opens its own Q&A window for the website's Open window (arrives as open_window).
  // capture=1: it captures this computer for the website's Capture-Image/Audio/Video (arrives as capture).
  const ws = evWs = new WebSocket(wsBase() + "/ws/events?client=extension&typing=1&window=1&capture=1", ["vca", "session." + token]);
  ws.onmessage = e => {
    if (evWs !== ws) return;
    const received = JSON.parse(e.data);
    for (let ev of received.type === "batch" ? received.events : [received]) {   // Servers from before sent batches.
      if (ev.type === "type_text") { typeForWindow(ev); continue; }
      if (ev.type === "type_stop") { chrome.runtime.sendMessage({to: "bg", type: "type-stop"}).catch(() => {}); continue; }
      if (ev.type === "open_window") { chrome.runtime.sendMessage({to: "bg", type: "popout"}).catch(() => {}); continue; }
      if (ev.type === "capture") { captureForWebsite(ev); continue; }
      const cap = localCapture(ev);
      if (cap && (ev.type === "partial" || ev.type === "draft")) continue;   // Already shown, and newer here.
      if (cap && ev.type === "question" && !ev.keep_draft) {
        cap.pending.shift();   // The server asked the oldest text that waited.
        ev = {...ev, keep_draft: true};
      }
      // A fresh picture holds the questions asked so far. The draft here is newer.
      if (cap && ev.type === "state") cap.pending = [];
      apply(ev);
      if (!connected || ev.type === "mode") { connected = true; error = ""; sendStatus(); }
      send({ev});
      if (cap && (ev.type === "question" || ev.type === "state")) showLocal(cap);
    }
  };
  ws.onclose = async () => {
    if (evWs !== ws) return;
    connected = false; error = "Reconnecting to server…"; sendStatus();
    try { await api("/api/me"); } catch {}
    if (evWs === ws && token) evTimer = setTimeout(openEvents, 1500);
  };
}

async function reset(reason = "") {
  token = ""; opName = ""; mode = "current"; loginState = "";
  clearTimeout(evTimer); clearTimeout(loginTimer); loginTimer = null;
  const ws = evWs;
  evWs = null; ws?.close();
  connected = false;
  await stop();
  state = emptyState(); error = reason;
  await sync(); sendStatus();
}

// Sign in with the account this build was made for. The packaged config.json is {serverUrl, name, username,
// token}; the token is that account's password, sent only to /api/login. The session token the server
// returns then rides as the Bearer for everything else.
async function doLogin() {
  let config = {};
  try { config = await (await fetch(chrome.runtime.getURL("config.json"))).json(); } catch { /* none: unprovisioned */ }
  serverUrl = String(config.serverUrl || "").replace(/\/+$/, "");
  const name = String(config.name || ""), password = String(config.token || "");
  if (!serverUrl || !name || !password) { loginState = "unprovisioned"; error = ""; sendStatus(); return {ok: true}; }
  clearTimeout(loginTimer); loginTimer = null;   // Never more than one retry waiting.
  try {
    // This computer's device ID: the service lets a device the account already uses straight in, and asks the
    // administrator about any other. Only the background holds it; it goes nowhere but this sign-in.
    deviceChanged = false;   // Before the read: an adoption that lands after it is caught by approval().
    const device = (await chrome.runtime.sendMessage({to: "bg", type: "device-id"}).catch(() => null))?.id || "";
    let result = await api("/api/login", "POST", {username: config.username, password, client: "extension", device}, false);
    if (result.waiting && result.ticket) result = await approval(result);
    if (result === RESTART) { loginState = ""; return doLogin(); }
    if (!result) return {ok: true};   // Signed out while waiting for the administrator.
    if (!result.token) throw new Error("The server did not start a session");
    if (signedOut) return {ok: true};   // Sign out came while this was in flight: stay signed out.
    token = result.token;
    opName = result.user?.label || name;   // the server's current display name, so a console rename shows here
    mode = result.user?.mode || mode;
    loginState = "ok"; error = ""; loginDelay = LOGIN_RETRY_MIN;
    openEvents();
  } catch (err) {
    if (signedOut) return {ok: true};
    // A 401 means this build's account was rotated or removed: say so and stop, with no retry (the next login
    // command, from the popup opening, tries once more). Any other failure (the network or server is not up
    // yet, as when the browser starts first) leaves the state as it was and tries again after a growing wait.
    if (err.status === 401) { loginState = "revoked"; error = "This build is no longer valid. Download a new one."; }
    else if (err.status === 403 && loginState === "waiting") { loginState = "denied"; error = ""; }   // No retry either.
    else if (err.status === 400) { loginState = ""; error = err.message; }   // An out-of-date build: retrying cannot help.
    else {
      if (loginState === "waiting") loginState = "";
      error = err.message;
      loginTimer = setTimeout(() => { loginTimer = null; autoLogin(); }, loginDelay);
      loginDelay = Math.min(loginDelay * 2, LOGIN_RETRY_MAX);
    }
  }
  sendStatus();
  return {ok: true};
}

// The account's "approve each sign-in" is on: ask the server again until the administrator answers. Returns the
// session, or null after a Sign out. A refusal throws 403; a sign-in that stopped waiting (410) throws too, and
// doLogin then starts a fresh one after its usual back-off.
async function approval(first) {
  loginState = "waiting"; error = ""; sendStatus();
  for (;;) {
    await sleep(LOGIN_WAIT_EVERY);
    if (signedOut) { loginState = ""; return null; }
    if (deviceChanged) return RESTART;
    const result = await api("/api/login/wait", "POST", {ticket: first.ticket}, false);
    if (!result.waiting) return result;
  }
}

// Idempotent: already signed in returns at once, and a login in progress is shared. After Sign out nothing
// signs in again until an explicit login command (the popup opening) asks.
function autoLogin(explicit = false) {
  if (explicit) signedOut = false;
  if (signedOut) return Promise.resolve({ok: true});
  if (token) return Promise.resolve({ok: true});
  return loginRun ||= doLogin().finally(() => { loginRun = null; });
}

// ---- call audio: the tab, or the desktop helper for meeting apps outside Chrome ----
async function openTab(cap, streamId) {
  const stream = cap.stream = await navigator.mediaDevices.getUserMedia({
    audio: {mandatory: {chromeMediaSource: "tab", chromeMediaSourceId: streamId}}, video: false,
  });
  // Chrome silences a captured tab. Play it back at the device's own rate so
  // the call sounds as before. The 16 kHz context below is for recognition only.
  const play = cap.play = new AudioContext();
  play.createMediaStreamSource(stream).connect(play.destination);
  const ctx = cap.ctx = new AudioContext({sampleRate: 16000});
  await ctx.audioWorklet.addModule("worklet.js");
  const node = cap.node = new AudioWorkletNode(ctx, "pcm-chunker", {numberOfOutputs: 1, outputChannelCount: [1]});
  const mute = ctx.createGain(); mute.gain.value = 0;
  ctx.createMediaStreamSource(stream).connect(node); node.connect(mute); mute.connect(ctx.destination);
  node.port.onmessage = e => chunk(cap, e.data);
  stream.getAudioTracks()[0].addEventListener("ended", () => { if (capture === cap) stop(); });
  await Promise.all([play.resume(), ctx.resume()]);
}

// The helper plays nothing and changes nothing: it copies what the computer's
// speakers already play and sends it here as 16 kHz chunks.
function openHelper(cap, helper) {
  const url = new URL(helper?.url || HELPER);
  if (url.protocol !== "ws:" || !["127.0.0.1", "localhost"].includes(url.hostname)) throw new Error("The desktop helper must be on this computer");
  if (!/^[\w-]{8,128}$/.test(helper?.token || "")) throw new Error("Enter the token that the desktop helper printed");
  return new Promise((resolve, reject) => {
    const ws = cap.helper = new WebSocket(url, ["vca-helper", "token." + helper.token]);
    let ready = false;
    ws.binaryType = "arraybuffer";
    ws.onmessage = e => {
      if (typeof e.data !== "string") return chunk(cap, e.data);
      const hello = JSON.parse(e.data);
      if (hello.error) return reject(new Error(hello.error));
      ready = true;
      if (capture === cap && capturing) { error = ""; sendStatus(); }
      resolve();
    };
    ws.onclose = () => {
      reject(new Error("The desktop helper is not running, or the token does not match"));
      if (capture !== cap || !capturing) return;
      error = ready ? "Desktop helper disconnected. Reconnecting…" : "Waiting for the desktop helper…";
      sendStatus();
      cap.helperTimer = setTimeout(() => { if (capture === cap) openHelper(cap, helper).catch(() => {}); }, 2000);
    };
  });
}

// Compresses the call with Opus, about a tenth of the size of the PCM it replaces.
// Once `every` milliseconds of audio are compressed, they go to send() as one chunk.
// At 0 each packet goes as soon as the encoder has it. The packets of one 100 ms
// block come out together, so they share a message.
function opusChunks(every, send, onError) {
  const packets = [];
  let held = 0, time = 0, timer = null, finished = false;
  const ready = () => {
    timer = null; held = 0;
    const out = take();
    if (out) send(out);
  };
  const encoder = new AudioEncoder({
    output: packet => {
      const bytes = new Uint8Array(packet.byteLength); packet.copyTo(bytes); packets.push(bytes);
      held += packet.duration || 20000;   // Microseconds. Opus packets are 20 ms.
      if (!finished && !timer && held >= every * 1000) timer = setTimeout(ready, 0);
    },
    error: onError,
  });
  encoder.configure(OPUS);
  const take = () => {
    // Each packet follows its length, as two big-endian bytes.
    const out = new Uint8Array(packets.reduce((n, p) => n + 2 + p.length, 0));
    let at = 0;
    for (const p of packets.splice(0)) { out[at] = p.length >> 8; out[at + 1] = p.length & 255; out.set(p, at + 2); at += 2 + p.length; }
    return out.length ? out.buffer : null;
  };
  return {
    add(pcm) {
      if (encoder.state !== "configured") return;
      const frames = pcm.byteLength / 2;
      const audio = new AudioData({format: "s16", sampleRate: 16000, numberOfChannels: 1, numberOfFrames: frames, timestamp: time, data: pcm});
      encoder.encode(audio);
      audio.close();
      time += frames / 16000 * 1e6;
    },
    // The audio not sent yet, for the caller to send last.
    async finish() {
      finished = true; clearTimeout(timer);
      if (encoder.state === "configured") { await encoder.flush().catch(() => {}); encoder.close(); }
      return take();
    },
  };
}

// One 100 ms chunk of mono 16 kHz Int16 audio.
function chunk(cap, data) {
  if (capture !== cap || !uploading || upWs?.readyState !== 1) return;
  if (cap.stt === "server") {
    if (cap.opus) cap.opus.add(data);
    else upWs.send(data);
    return;
  }
  const seg = cap.seg;
  if (!seg || cap.backlog > BACKLOG) return;
  cap.backlog++;
  cap.queue = cap.queue.then(() => seg.feed(new Int16Array(data))).catch(failed(cap)).then(() => {
    if (--cap.backlog === BACKLOG && capture === cap) {
      error = cap.engine.label + " cannot keep up on this computer. Choose a smaller model or the service device.";
      sendStatus();
    }
  });
}
const failed = cap => async err => {
  if (capture !== cap) return;
  error = "Speech recognition failed: " + err.message;
  await stop();
};

// ---- the socket that carries the call to the server: audio, or text recognized here ----
// Start support confirms the account's own password: it is the socket's first message, and the server accepts
// nothing before it. The password is dropped as soon as it is sent and never kept, so a lost connection cannot
// reconnect by itself: support stops, and Start support asks again. Resolves once the server accepts the
// password; rejects with the server's reason when it does not.
function openUpload(password) {
  clearTimeout(upTimer);
  const cap = capture;
  if (!cap || !token) return Promise.reject(new Error("Not signed in"));
  const local = cap.stt !== "server";
  const query = new URLSearchParams({...(captureCase && {case_id: captureCase}), ...(cap.opus && {codec: "opus"})});
  const ws = upWs = new WebSocket(wsBase() + (local ? "/ws/text?" : "/ws/audio?") + query, ["vca", "session." + token]);
  const say = msg => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
  let confirmed = false, settle;
  const accepted = new Promise((resolve, reject) => { settle = {resolve, reject}; });
  ws.binaryType = "arraybuffer";
  ws.onopen = () => { say({type: "confirm", password}); password = null; };
  ws.onmessage = async e => {
    if (upWs !== ws) return;
    const result = JSON.parse(e.data);
    if (result.type === "waiting") { supportWaiting = result.message || "Waiting for the administrator…"; sendStatus(); return; }
    if (result.type === "confirmed") { confirmed = true; supportWaiting = ""; settle.resolve(); return; }
    if (result.error) {
      error = result.error; await stop(); return;
    }
    if (result.type === "ready") {
      cap.ws = ws;
      captureCase = cap.caseId = result.case_id;
      if (local) {
        cap.mode = result.mode;
        cap.queue = cap.queue.then(() => cap.engine.reset?.()).catch(() => {});   // Forget speech from before a reconnect.
        cap.seg = new VCSegmenter({
          engine: cap.engine, mode: result.mode, silence: result.silence, paragraph: result.paragraph,
          maxUtter: result.max_utter, partialEvery: result.partial_every,
          onText: (text, boundary) => heard(cap, "final", text, boundary),
          onPartial: text => heard(cap, "partial", text),
        });
      }
      uploading = true; error = ""; sendStatus();
      drain(cap, ws);   // Text recognized while the connection was down.
    } else if (result.type === "flush") {
      // Generate Answer was pressed: finish the sentence in progress, and send
      // everything at once instead of with the next batch.
      const seg = cap.seg;
      cap.queue = cap.queue.then(() => seg?.flush()).catch(() => {}).then(() => {
        if (cap.mode === "manual" && cap.draft) { cap.pending.push(cap.draft); cap.draft = ""; showLocal(cap); }
        drain(cap, ws);
        say({type: "flushed", id: result.id});
      });
    }
  };
  ws.onclose = async e => {
    password = null;
    if (supportWaiting && upWs === ws) { supportWaiting = ""; sendStatus(); }
    if (upWs !== ws) { settle.reject(new Error("Stopped")); return; }
    uploading = false; cap.seg = null;
    if (!confirmed) { settle.reject(new Error(e.reason || "Could not start support")); return; }
    error = "The connection to the service was lost. Press Start support again.";
    await stop(); sendStatus();
  };
  return accepted;
}

async function start(msg) {
  if (!connected) throw new Error("Start support to connect to the service first");
  await stop();
  const cap = capture = {stt: msg.stt || "server", source: msg.source || "tab", queue: Promise.resolve(), backlog: 0,
    out: [], pending: [], draft: "", partial: ""};
  try {
    if (!["server", "whisper", "vosk"].includes(cap.stt)) throw new Error("Unknown transcription method");
    const server = await api("/api/health");
    if (cap.stt !== "server" && !server.text) throw new Error("Update and restart the assistant server to transcribe in this browser");
    // Older servers, and browsers without an Opus encoder, get the audio uncompressed as before.
    if (cap.stt === "server" && server.opus && self.AudioEncoder && (await AudioEncoder.isConfigSupported(OPUS)).supported) {
      const every = Number(server.audio_every);
      cap.every = Number.isInteger(every) ? Math.min(Math.max(every, 0), AUDIO_EVERY_MAX) : 0;
      // The capture's own socket: audio compressed just before Stop still reaches the server.
      const sendAudio = chunk => { if (cap.ws?.readyState === 1) cap.ws.send(chunk); };
      cap.opus = opusChunks(cap.every, sendAudio, async err => {
        if (capture !== cap) return;
        error = "Audio compression failed: " + err.message;
        await stop();
      });
    }
    // Take the tab stream first. Its capture permission lasts only a few seconds.
    if (cap.source === "helper") await openHelper(cap, msg.helper);
    else await openTab(cap, msg.streamId);
    if (capture !== cap) return {ok: false, error: "Stopped"};
    capturing = true; error = "";
    if (cap.stt !== "server") {
      cap.engine = VCSpeech.create(cap.stt, msg.model);
      loading = true; sendStatus();
      await cap.engine.load();
      if (capture !== cap) return {ok: false, error: "Stopped"};
      loading = false;
    }
    sendStatus();
    await openUpload(msg.password);
    return {ok: true};
  } catch (err) {
    if (capture === cap) { await stop(); error = err.message; sendStatus(); }
    throw err;
  }
}

async function stop() {
  clearTimeout(upTimer);
  const ws = upWs, previous = capture;
  captureCase = upWs = capture = null;
  capturing = uploading = loading = false; supportWaiting = "";
  sendStatus();
  // Tell the server first. It then reports the call as stopped at once, while the
  // last audio or text is still being prepared here.
  if (ws?.readyState === 1) ws.send(JSON.stringify({type: "stop"}));
  if (previous) {
    clearTimeout(previous.helperTimer);
    previous.helper?.close();
    previous.node?.disconnect();
    previous.stream?.getTracks().forEach(track => track.stop());
    await previous.ctx?.close().catch(() => {});
    await previous.play?.close().catch(() => {});
    // Send what was being said when support stopped, then let the recognizer go.
    const seg = previous.seg;
    if (seg && ws?.readyState === 1) await Promise.race([previous.queue.then(() => seg.flush()).catch(() => {}), sleep(8000)]);
    drain(previous, ws);   // The text of that last sentence.
    previous.engine?.close();
    const rest = await Promise.race([previous.opus?.finish(), sleep(2000)]);   // The audio since the last chunk.
    if (rest && ws?.readyState === 1) ws.send(rest);
  }
  ws?.close();
  sendStatus();
}

async function command(msg) {
  switch (msg.type) {
    case "login": return autoLogin(true);
    case "device-adopted":   // From the background, after site.js: sign in with the website's device ID.
      if (!token && !signedOut) {
        if (loginRun) deviceChanged = true;   // In flight or waiting: approval() starts over with the new ID.
        else autoLogin();
      }
      break;
    case "disconnect":
      signedOut = true;   // Stay signed out until the popup is opened again.
      try { if (token) await api("/api/logout", "POST"); } finally { await reset(); }
      break;
    case "start": return start(msg);
    case "stop": await stop(); break;
    case "status": return status();
    case "sync": await sync(); break;
    case "clear": return api("/api/cases/" + msg.case_id, "DELETE");
    case "generate": {   // F9 on a page names no case: answer in the one on screen.
      const case_id = msg.case_id ?? state.case_id;
      if (case_id == null) throw new Error("Start support or ask a question first");
      return api("/api/generate", "POST", {case_id});
    }
    case "ask": return api("/api/ask", "POST", {text: msg.text, ...(msg.case_id != null && {case_id: msg.case_id}),
      ...(msg.attachments?.length && {attachments: msg.attachments})});
    case "attach-part": return filePart(msg);
    case "detach": return api("/api/attachments/" + encodeURIComponent(msg.id), "DELETE");
    case "capture":
      try { return await captureFile(msg.kind, msg.action, msg.run, false, msg.area); }
      catch (err) { return {error: err.message}; }
    case "capture-result": windowResult(String(msg.run || ""), msg.result || {}); break;
    case "insert": return api("/api/insert", "POST", {text: msg.text, ...(msg.case_id != null && {case_id: msg.case_id})});
    case "new": return api("/api/cases", "POST", {});
    // Video chat case: the list, one case (shown in that window only), and opening one for every window. The
    // next Start support continues the opened case.
    case "cases": return api("/api/cases");
    case "case": return api("/api/cases/" + Number(msg.id));
    case "open-case": return api("/api/cases/" + Number(msg.id) + "/open", "POST", {});
    case "sentences": return api("/api/sentences", "PUT", {sentences: msg.sentences});
    case "mode":
      await api("/api/mode", "PUT", {mode: msg.mode});
      mode = msg.mode; sendStatus(); break;
    case "effort": return api("/api/effort", "PUT", {effort: msg.effort});
    default: throw new Error("Unknown command");
  }
  return {ok: true};
}
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.to === "ui" && msg.ev?.type === "typing_done" && windowRuns.delete(msg.ev.run)) typedBack(msg.ev.run, msg.ev.result);
  if (msg.to !== "offscreen") return;
  command(msg).then(reply, err => reply({ok: false, error: err.message}));
  return true;
});
autoLogin();   // The offscreen document loads when the browser starts: sign in with the packaged account.
