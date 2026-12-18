const $ = (id) => document.getElementById(id);
const toBg = (msg) => chrome.runtime.sendMessage({ to: "bg", ...msg });
const cmd = (c) => toBg({ type: "offscreen", cmd: c });
let st = { connected: false, capturing: false };
let signedOutHere = false;   // The operator pressed Sign out in this popup: say so instead of "Connecting…".
// The method is fixed for the operator build: the service transcribes this tab's audio. Nothing to choose.

function setMsg(t, err) { $("msg").textContent = t || ""; $("msg").className = "msg" + (err ? " err" : ""); $("msg").hidden = !t; }
function describe() {
  if (st.waiting) setMsg(st.waiting);
  else if (st.error) setMsg(st.error, true);
  else if (st.loading) setMsg("Loading…");
  else if (st.uploading) setMsg("Listening to this tab"
    + (st.audioEvery > 0 ? " · Opus audio every " + st.audioEvery + " ms" : st.audioEvery === 0 ? " · Opus audio, sent at once" : ""));
  else if (st.signedIn) setMsg("Ready · the service transcribes this tab's audio");
}

// What replaces the screen when it cannot be used. "" is a normal in-between (connecting, or the service
// unreachable): never shown as unprovisioned or revoked.
function gateText() {
  if (st.state === "unprovisioned") return ["This build is not provisioned — ask your administrator.", true];
  if (st.state === "revoked") return ["This build was revoked — download a new one from the website, or ask your administrator.", true];
  if (st.state === "waiting") return ["Waiting for the administrator to allow this sign-in… Open the website in this Chrome to use its approval.", false];
  if (st.state === "denied") return ["The administrator did not allow this sign-in. Reopen this popup to ask again.", true];
  if (!st.signedIn) {
    if (signedOutHere) return ["Signed out. Reopen this popup to sign in again.", false];
    return st.error ? [st.error, true] : ["Connecting…", false];
  }
  return ["", false];
}

let continues = null;   // The case Start support continues: the one open in Questions & answers.
async function loadContinues() {
  if (!st.signedIn) return;
  const r = await cmd({ type: "cases" }).catch(() => null);
  if (r && !r.error) { continues = r.continues ?? null; render(); }
}

function render() {
  if (st.signedIn) signedOutHere = false;
  const [gate, gateErr] = gateText();
  const live = !gate;                          // Signed in: show the whole screen. Otherwise only the gate message.
  $("gate").textContent = gate; $("gate").className = "msg" + (gateErr ? " err" : ""); $("gate").hidden = live;
  $("dot").className = "dot" + (st.capturing ? " live" : st.connected ? " ok" : "");
  $("opName").textContent = st.name || "…";
  for (const id of ["who", "controls"]) $(id).hidden = !live;

  $("msg").hidden = !live || !$("msg").textContent;
  $("mode").value = st.mode || "manual";
  $("mode").disabled = !!st.capturing;
  // Enabled unless the session's events socket is still connecting.
  $("start").disabled = !st.connected && !st.capturing;
  $("start").textContent = st.capturing ? "Stop support" : "Start support";
  $("start").classList.toggle("on", st.capturing);
  // Start support goes on in the case open in Questions & answers; it makes a new case only when there is none.
  $("continues").textContent = continues != null ? "Start support continues Case " + continues + ", the case open in Questions & answers." : "";
  $("continues").hidden = !live || !!st.capturing || continues == null;
  $("overlay").disabled = false;
}

// The operator build has no browser speech-to-text, so answers start on the Generate Answer button: the first
// time this extension signs in, the account's answer generation is set to Manual. A choice made after that is kept.
async function manualFirst() {
  if ((await chrome.storage.local.get("manualSet")).manualSet) return;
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
  const saved = await chrome.storage.local.get(["opacity", "windowOpacity"]);
  showOpacity(saved.opacity ?? saved.windowOpacity ?? 0.85);
  render();                                    // "Connecting…" until the first status arrives.
  // Opening the popup signs in with the packaged account (idempotent; returns at once when already signed in).
  try { await cmd({ type: "login" }); } catch {}
  try { st = await cmd({ type: "status" }) || st; } catch {}
  if (st.signedIn) await manualFirst();
  describe();
  render();
  loadContinues();
  settle();
}
// A status asked for above can be older than an ext-status event that arrived meanwhile ("connected"), and was
// rendered over it. While signed in and not connected, ask again each second until the events socket is open.
async function settle() {
  while (st.signedIn && !st.connected && !st.capturing) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    try { st = await cmd({ type: "status" }) || st; } catch { return; }
    render();
  }
}

$("disconnect").onclick = async () => {
  signedOutHere = true;
  const result = await cmd({type: "disconnect"}).catch(err => ({ error: err.message }));
  try { st = await cmd({type: "status"}) || st; } catch {}
  // A status event from the closing socket can arrive while signing out, signed in still, and clear the flag.
  // Now that the sign-out has finished, say so.
  signedOutHere = !st.signedIn;
  setMsg(result?.error, !!result?.error); render();
};
$("mode").onchange = async () => {
  const result = await cmd({type: "mode", mode: $("mode").value});
  if (result?.error) setMsg(result.error, true);
  st = await cmd({type: "status"}); render();
};
// Begin capturing the call: always the service's speech-to-text on this tab's audio. The account's own
// password goes with it, once, for the service to check; it is not kept anywhere.
async function beginCapture(password) {
  // Ask for the stream here, in a page: the service worker cannot hand one to the offscreen document.
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: (await activeTab()).id });
  setMsg("Starting audio…");
  const r = await cmd({ type: "start", source: "tab", streamId, password });
  if (r?.ok) st.capturing = true;
  render();
  return r;
}

// Start support asks for the account's password every time; Stop support does not.
const closeStart = () => { $("startPassword").value = ""; $("startMsg").textContent = ""; if ($("startDialog").open) $("startDialog").close(); };
$("start").onclick = async () => {
  if (st.capturing) {
    // Update the popup first. A stop can take seconds to finish, and by then support may be running again.
    st.capturing = false; setMsg(""); render();
    return cmd({ type: "stop" });
  }
  if (!st.signedIn) return;
  $("startPassword").value = ""; $("startMsg").textContent = "";
  $("startDialog").showModal();
  $("startPassword").focus();
};
// Cancel while the administrator is asked withdraws the request.
$("startCancel").onclick = () => { if (st.waiting) cmd({ type: "stop" }); closeStart(); };
$("startDialog").addEventListener("close", () => { $("startPassword").value = ""; });
$("startForm").onsubmit = async e => {
  e.preventDefault();
  const password = $("startPassword").value;
  $("startPassword").value = "";
  $("startGo").disabled = true; $("startMsg").textContent = "Checking…";
  try {
    const r = await beginCapture(password);
    if (r?.ok) { closeStart(); setMsg(""); return; }
    $("startMsg").textContent = r?.error || "Could not start support"; setMsg("");
    $("startPassword").focus();
  } catch (err) { $("startMsg").textContent = String(err.message || err); setMsg(""); }
  finally { $("startGo").disabled = false; }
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

$("popout").onclick = async () => {
  const result = await toBg({ type: "popout" }).catch(err => ({ error: err.message }));
  if (result?.error) setMsg(result.error, true);
};

// Transparency as the panel and the Windows app show it: 0 % is solid, 80 % the most see-through.
function showOpacity(alpha) {
  const percent = Math.min(80, Math.max(0, Math.round((1 - alpha) * 100)));
  $("opacity").value = percent;
  $("opv").textContent = percent + " %";
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.opacity) showOpacity(changes.opacity.newValue ?? 0.85);
});

$("opacity").oninput = (e) => {
  const v = +e.target.value;
  $("opv").textContent = v + " %";
  chrome.storage.local.set({ opacity: (100 - v) / 100 });
};

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.to === "ui" && msg.ev?.type === "ext-status") {
    st = msg.ev;
    describe();
    if (!st.signedIn) closeStart();
    if (st.waiting && $("startDialog").open) $("startMsg").textContent = st.waiting;
    render();
  } else if (msg.to === "ui" && ["state", "recording", "case_deleted"].includes(msg.ev?.type)) loadContinues();
});

init();
