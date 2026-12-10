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
let serverUrl = "", token = "", username = "", mode = "current";
let evWs, evTimer, upWs, upTimer, capture, captureCase = null;
let connected = false, capturing = false, uploading = false, loading = false, error = "";
let waiting = "", signIn = 0;   // A sign-in waiting for the administrator (accounts approved each time).
let state = emptyState();
function emptyState() { return {type: "state", case_id: null, items: [], draft: "", partial: "", listening: false}; }
const BACKLOG = 300; // Chunks of 100 ms. Beyond this the recognizer cannot keep up with the call.
const HELPER = "ws://127.0.0.1:8791";
const AUDIO_EVERY_MAX = 3000; // Milliseconds. The service device chooses how long to gather audio, up to this.
const OPUS = {codec: "opus", sampleRate: 16000, numberOfChannels: 1, bitrate: 24000};
const wsBase = () => serverUrl.replace(/^http/, "ws");
const send = msg => chrome.runtime.sendMessage({to: "ui", ...msg}).catch(() => {});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const status = () => ({connected, signedIn: !!token, capturing, uploading, loading, error, waiting, serverUrl, username, mode,
  stt: capture?.stt, source: capture?.source, engine: capture?.engine?.label, audioEvery: capture?.opus ? capture.every : null});
const sendStatus = () => send({ev: {type: "ext-status", ...status()}});
const sync = () => send({ev: {...state, mode}});

async function api(path, method = "GET", data, authenticated = true) {
  const headers = {};
  if (data) headers["Content-Type"] = "application/json";
  if (authenticated) {
    if (!token) throw new Error("Sign in first");
    headers.Authorization = "Bearer " + token;
  }
  const key = token;
  const response = await fetch(serverUrl + path, {method, headers, credentials: "omit",
    cache: "no-store", body: data === undefined ? undefined : JSON.stringify(data)});
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (authenticated && response.status === 401 && key === token) await reset("Session expired. Sign in again.");
    throw new Error(result.error || "Server returned HTTP " + response.status);
  }
  return result;
}

function apply(ev) {
  if (ev.mode) mode = ev.mode;
  if (ev.sentences) state.sentences = ev.sentences;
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

function openEvents() {
  clearTimeout(evTimer);
  if (!token) return;
  // typing=1: this extension can type for the service's Q&A window (Typing there arrives as type_text).
  // window=1: it opens its own Q&A window for the website's Open window (arrives as open_window).
  const ws = evWs = new WebSocket(wsBase() + "/ws/events?client=extension&typing=1&window=1", ["vca", "session." + token]);
  ws.onmessage = e => {
    if (evWs !== ws) return;
    const received = JSON.parse(e.data);
    for (let ev of received.type === "batch" ? received.events : [received]) {   // Servers from before sent batches.
      if (ev.type === "type_text") { typeForWindow(ev); continue; }
      if (ev.type === "type_stop") { chrome.runtime.sendMessage({to: "bg", type: "type-stop"}).catch(() => {}); continue; }
      if (ev.type === "open_window") { chrome.runtime.sendMessage({to: "bg", type: "popout"}).catch(() => {}); continue; }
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
  token = ""; username = ""; mode = "current";
  signIn++; waiting = "";   // A sign-in still waiting is given up.
  clearTimeout(evTimer);
  const ws = evWs;
  evWs = null; ws?.close();
  connected = false;
  await stop();
  state = emptyState(); error = reason;
  await sync(); sendStatus();
}

async function auth(msg) {
  if (token) throw new Error("Sign out before switching accounts");
  const url = new URL(msg.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Enter an HTTP or HTTPS server URL");
  serverUrl = url.href.replace(/\/+$/, "");
  const signup = msg.type === "signup";
  let result = await api(signup ? "/api/signup" : "/api/login", "POST",
    {username: msg.username, password: msg.password, client: "extension"}, false);
  // This account signs in only when the administrator allows it: ask again until the answer comes.
  // Signing in again gives up a sign-in that still waits.
  const mine = ++signIn, ticket = result.ticket;   // Only the first answer has the ticket.
  try {
    while (!signup && result.waiting) {
      waiting = result.message || "Waiting for the administrator to allow this sign-in…"; sendStatus();
      await sleep(2000);
      if (mine !== signIn) throw new Error("Sign-in cancelled");
      result = await api("/api/login/wait", "POST", {ticket}, false);
    }
  } finally { if (mine === signIn) { waiting = ""; sendStatus(); } }
  if (!signup) {
    token = result.token; username = result.user.username; mode = result.user.mode;
    openEvents(); error = ""; sendStatus();
  }
  return {ok: true};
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
function openUpload() {
  clearTimeout(upTimer);
  const cap = capture;
  if (!cap || !token) return;
  const local = cap.stt !== "server";
  const query = new URLSearchParams({...(captureCase && {case_id: captureCase}), ...(cap.opus && {codec: "opus"})});
  const ws = upWs = new WebSocket(wsBase() + (local ? "/ws/text?" : "/ws/audio?") + query, ["vca", "session." + token]);
  const say = msg => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
  ws.binaryType = "arraybuffer";
  ws.onmessage = async e => {
    if (upWs !== ws) return;
    const result = JSON.parse(e.data);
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
  ws.onclose = () => {
    if (upWs !== ws) return;
    uploading = false; cap.seg = null; error = "Reconnecting to server…"; sendStatus();
    upTimer = setTimeout(openUpload, 1500);
  };
}

async function start(msg) {
  if (!connected) throw new Error("Sign in and connect to the server first");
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
    openUpload(); sendStatus();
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
  capturing = uploading = loading = false;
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
    case "connect": case "signup": return auth(msg);
    case "disconnect":
      try { await api("/api/logout", "POST"); } finally { await reset(); }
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
    case "ask": return api("/api/ask", "POST", {text: msg.text, ...(msg.case_id != null && {case_id: msg.case_id})});
    case "profile-get": return api("/api/profile");
    case "profile-save": return api("/api/profile", "PUT", {profile: msg.profile});
    case "sentences": return api("/api/sentences", "PUT", {sentences: msg.sentences});
    case "mode":
      await api("/api/mode", "PUT", {mode: msg.mode});
      mode = msg.mode; sendStatus(); break;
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
