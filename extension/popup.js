const $ = (id) => document.getElementById(id);
const toBg = (msg) => chrome.runtime.sendMessage({ to: "bg", ...msg });
const cmd = (c) => toBg({ type: "offscreen", cmd: c });
let st = { connected: false, capturing: false };
let models = { whisper: [], vosk: [] }, chosen = {}, helperUrl;
// The download without speech-to-text ("No STT") has no models: the service device transcribes the
// call tab's audio, so there is nothing to choose for Transcription or Call audio, and they are not shown.
let noStt = false;
const browserFlow = () => $("stt").value !== "server";

function setMsg(t, err) { $("msg").textContent = t || ""; $("msg").className = "msg" + (err ? " err" : ""); }
function describe() {
  if (st.waiting) setMsg(st.waiting);
  else if (st.error) setMsg(st.error, true);
  else if (st.loading) setMsg("Loading the speech model…");
  else if (st.uploading) setMsg("Listening to " + (st.source === "helper" ? "desktop audio" : "this tab")
    + (st.engine ? " · " + st.engine + " in this browser"
      : st.audioEvery > 0 ? " · Opus audio every " + st.audioEvery + " ms" : st.audioEvery === 0 ? " · Opus audio, sent at once" : ""));
}

function render() {
  $("dot").className = "dot" + (st.capturing ? " live" : st.connected ? " ok" : "");
  $("signForm").hidden = !!st.signedIn;
  $("controls").hidden = $("account").hidden = !st.signedIn;
  $("who").textContent = st.username || "";
  $("mode").value = st.mode || "manual";
  $("mode").disabled = !!st.capturing;
  if (st.capturing && st.stt) { $("stt").value = st.stt; $("source").value = st.source; }
  for (const id of ["stt", "model", "source", "helperToken"]) $(id).disabled = !!st.capturing;
  const kind = $("stt").value;
  if ($("model").dataset.kind !== kind) {
    $("model").dataset.kind = kind;
    $("model").replaceChildren(...(models[kind] || []).map(m => new Option(m.id + " · " + Math.round(m.bytes / 1e6) + " MB", m.id)));
    if (chosen[kind]) $("model").value = chosen[kind];
    if (!$("model").value && $("model").options.length) $("model").selectedIndex = 0;
  }
  $("modelRow").hidden = kind === "server";
  $("sttRow").hidden = $("sourceRow").hidden = noStt;
  $("helperRow").hidden = noStt || $("source").value !== "helper";
  $("start").disabled = !st.connected && !st.capturing;
  $("start").textContent = st.capturing ? "Stop support" : "Start support";
  $("start").classList.toggle("on", st.capturing);
  $("overlay").disabled = false;
}

// Without speech-to-text, answers start on the Generate Answer button: the first time this extension
// signs in, the account's answer generation is set to Manual. A choice made after that is kept.
async function manualFirst() {
  if (!noStt || (await chrome.storage.local.get("manualSet")).manualSet) return;
  if (st.mode !== "manual") {
    const r = await cmd({ type: "mode", mode: "manual" }).catch(err => ({ error: err.message }));
    if (r?.error) return;
    st = await cmd({ type: "status" }) || st;
  }
  await chrome.storage.local.set({ manualSet: true });
}

async function activeTab() {
  const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
  return t;
}

async function init() {
  const cfg = await fetch("config.json").then(r => r.json()).catch(() => ({}));
  const saved = await chrome.storage.local.get(["serverUrl", "opacity", "stt", "whisperModel", "voskModel", "source", "helperToken"]);
  // The speech runtime and models ship inside the extension. Offer what is installed.
  models = await fetch("models/index.json").then(r => r.json()).catch(() => models);
  for (const option of $("stt").options) {
    if (option.value !== "server" && !models[option.value]?.length) {
      option.disabled = true; option.textContent += " · not installed";
    }
  }
  chosen = { whisper: saved.whisperModel || cfg.whisperModel || "base.en", vosk: saved.voskModel };
  const stt = saved.stt || cfg.stt || "server";
  $("stt").value = models[stt]?.length ? stt : "server";
  $("source").value = saved.source || "tab";
  noStt = !Object.values(models).some(found => found?.length);
  if (noStt) { $("stt").value = "server"; $("source").value = "tab"; }
  $("helperToken").value = saved.helperToken || "";
  helperUrl = cfg.helperUrl;
  $("url").value = saved.serverUrl || cfg.serverUrl || "http://localhost:8790";
  // The overlay's transparency, as its alpha: 100% is solid, 0% is completely transparent.
  const alpha = Math.round((saved.opacity ?? 0.85) * 100);
  $("opacity").value = alpha; $("opv").textContent = alpha + "%";
  try { st = await cmd({ type: "status" }) || st; } catch {}
  if (st.serverUrl) $("url").value = st.serverUrl;
  if (st.signedIn) await manualFirst();
  describe();
  render();
}

$("signForm").onsubmit = async e => {
  e.preventDefault();
  const signup = e.submitter?.value === "signup";
  const url = $("url").value.trim().replace(/\/+$/, "");
  const buttons = $("signForm").querySelectorAll("button");
  buttons.forEach(b => b.disabled = true);
  try {
    const result = await cmd({type: signup ? "signup" : "connect", url, username: $("username").value, password: $("password").value});
    if (!result?.ok) throw new Error(result?.error || "Connection failed");
    await chrome.storage.local.set({serverUrl: url});
    $("password").value = "";
    st = await cmd({type: "status"});
    if (!signup) await manualFirst();
    setMsg(signup ? "Registration submitted. Awaiting administrator approval." : "Signed in");
    render();
  } catch (err) { setMsg(err.message, true); }
  finally { buttons.forEach(b => b.disabled = false); }
};
$("disconnect").onclick = async () => {
  const result = await cmd({type: "disconnect"});
  st = await cmd({type: "status"}); setMsg(result?.error, !!result?.error); render();
};
$("mode").onchange = async () => {
  const result = await cmd({type: "mode", mode: $("mode").value});
  if (result?.error) setMsg(result.error, true);
  st = await cmd({type: "status"}); render();
};
$("profile").onclick = async () => {
  const result = await cmd({type: "profile-get"});
  if (!result || result.error) { setMsg(result?.error || "Could not load profile", true); return; }
  $("profileText").value = result.profile;
  $("profileMsg").textContent = "";
  $("profileDialog").showModal();
  $("profileText").focus();
};
$("cancelProfile").onclick = () => $("profileDialog").close();
$("profileForm").onsubmit = async e => {
  e.preventDefault(); $("saveProfile").disabled = true;
  try {
    const result = await cmd({type: "profile-save", profile: $("profileText").value});
    if (!result?.ok) throw new Error(result?.error || "Could not save profile");
    $("profileDialog").close(); setMsg("Profile saved");
  } catch (err) { $("profileMsg").textContent = err.message; }
  finally { $("saveProfile").disabled = false; }
};

$("stt").onchange = $("source").onchange = () => {
  chrome.storage.local.set({ stt: $("stt").value, source: $("source").value });
  render();
};
$("model").onchange = () => {
  chosen[$("stt").value] = $("model").value;
  chrome.storage.local.set({ [$("stt").value + "Model"]: $("model").value });
};
$("helperToken").onchange = () => chrome.storage.local.set({ helperToken: $("helperToken").value.trim() });

// Ask once for each way the call leaves this computer: as audio, or as text.
async function consent() {
  const flow = browserFlow() ? "text" : "audio";
  if ((await chrome.storage.local.get("consent")).consent?.[flow]) return true;
  const from = $("source").value === "helper" ? "everything this computer plays" : "the other participants in this tab";
  $("consentWhat").textContent = "Video Chat Assistant will listen to " + from + (browserFlow()
    ? " and turn the speech into text in this browser. Only the text is sent to " : " and send that audio to ") + $("url").value + ".";
  $("consentBox").checked = false;
  $("consentDialog").returnValue = "";
  $("consentDialog").showModal();
  const agreed = await new Promise(resolve => {
    $("consentDialog").onclose = () => resolve($("consentDialog").returnValue === "agree");
  });
  if (agreed) {
    const record = (await chrome.storage.local.get("consent")).consent || {};
    await chrome.storage.local.set({ consent: { ...record, [flow]: new Date().toISOString() } });
  }
  return agreed;
}
$("cancelConsent").onclick = () => $("consentDialog").close("");

$("start").onclick = async () => {
  if (st.capturing) {
    // Update the popup first. A stop can take seconds to finish, and by then support may be running again.
    st.capturing = false; setMsg(""); render();
    return cmd({ type: "stop" });
  }
  if (!await consent()) return;
  try {
    const request = { type: "start", stt: $("stt").value, model: $("model").value, source: $("source").value };
    if (request.source === "helper") request.helper = { url: helperUrl, token: $("helperToken").value.trim() };
    // Ask for the stream here, in a page. The extension's pages are cross-origin isolated so Whisper
    // can use threads, and they cannot open a stream that the service worker asked for.
    else request.streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: (await activeTab()).id });
    setMsg(browserFlow() ? "Loading the speech model…" : "Starting audio…");
    const r = await cmd(request);
    if (r?.ok) st.capturing = true; else setMsg(r?.error || "Failed", true);
  } catch (e) { setMsg(String(e.message || e), true); }
  render();
};

$("overlay").onclick = async () => {
  const tab = await activeTab();
  const msg = { to: "content", type: "overlay" };
  try {
    await chrome.tabs.sendMessage(tab.id, msg);
  } catch {
    try {   // tab was open before the extension was installed
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["panel-ui.js", "content.js"] });
      // And the typing, or Typing in this overlay would find nothing on the page to type with.
      await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["humantype.js", "typer.js"] }).catch(() => {});
      await chrome.tabs.sendMessage(tab.id, msg);
    } catch { setMsg("Can't show it on this page. Use “Open in own window”.", true); }
  }
};

$("popout").onclick = () => toBg({ type: "popout" });

$("opacity").oninput = (e) => {
  const v = +e.target.value;
  $("opv").textContent = v + "%";
  chrome.storage.local.set({ opacity: v / 100 });
};

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.to === "ui" && msg.ev?.type === "ext-status") {
    st = msg.ev;
    describe();
    if (!st.signedIn && $("profileDialog").open) $("profileDialog").close();
    render();
  }
});

init();
