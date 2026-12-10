const $ = id => document.getElementById(id);
let me, ws, signup = false, pinned = false, selected = null, latest = null;
let viewVersion = 0, eventsDuringLoad = null, listVersion = 0;
const panel = VCPanel.create({
  root: $("panel").attachShadow({mode: "open"}), mode: "embedded", opacity: 1,
  onGenerate: case_id => api("/api/generate", "POST", {case_id}),
});

function message(id, text = "", error = false) {
  $(id).textContent = text;
  $(id).classList.toggle("err", error);
}

async function api(path, method = "GET", data) {
  const response = await fetch(path, {method, headers: data ? {"Content-Type": "application/json"} : {},
    body: data === undefined ? undefined : JSON.stringify(data)});
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && me) location.reload();
    throw new Error(result.error || response.statusText);
  }
  return result;
}

function action(id, output, run) {
  $(id).onclick = async () => {
    $(id).disabled = true;
    message(output);
    try { await run(); }
    catch (err) { message(output, err.message, true); }
    finally { $(id).disabled = false; }
  };
}

function authForm() {
  $("authTitle").textContent = $("authSubmit").textContent = signup ? "Sign up" : "Sign in";
  $("authSwitch").textContent = signup ? "Back to sign in" : "Create an account";
  $("password").autocomplete = signup ? "new-password" : "current-password";
}
$("authSwitch").onclick = () => { signup = !signup; authForm(); message("authMsg"); };
$("authForm").onsubmit = async event => {
  event.preventDefault();
  $("authSubmit").disabled = true;
  try {
    let result = await api(signup ? "/api/signup" : "/api/login", "POST", {username: $("username").value, password: $("password").value});
    $("password").value = "";
    // An account that needs the administrator's approval for each sign-in waits here until it is given.
    const ticket = result.ticket;   // Only the first answer has it.
    while (result.waiting) {
      message("authMsg", result.message || "Waiting for the administrator to allow this sign-in…");
      await new Promise(resolve => setTimeout(resolve, 2000));
      result = await api("/api/login/wait", "POST", {ticket});
    }
    if (signup) {
      signup = false; authForm(); message("authMsg", "Registration submitted. An administrator must approve your account.");
    } else { location.reload(); }
  } catch (err) { message("authMsg", err.message, true); }
  finally { $("authSubmit").disabled = false; }
};
$("logout").onclick = async () => {
  try { await api("/api/logout", "POST"); location.reload(); }
  catch (err) { message("qaMsg", err.message, true); }
};

// "large-v3-turbo" → "Whisper Large V3 Turbo · large-v3-turbo". The ID stays visible: some names are aliases.
function speechLabel(id) {
  const m = /^(distil-)?(tiny|base|small|medium|large|turbo)(?:-v([\d.]+))?(-turbo)?(\.en)?$/.exec(id);
  if (!m) return id;
  const [, distil, size, version, turbo, english] = m;
  const words = [distil ? "Distil-Whisper" : "Whisper", size === "turbo" ? "Large V3 Turbo" : size[0].toUpperCase() + size.slice(1)];
  if (version) words.push("V" + version);
  if (turbo) words.push("Turbo");
  if (english) words.push("(English)");
  return words.join(" ") + " · " + id;
}
const size = n => n >= 1e9 ? (n / 1e9).toFixed(1) + " GB" : Math.max(1, Math.round(n / 1e6)) + " MB";
// "3.1 GB · downloaded", or "1.6 GB to download". Older servers report no sizes.
function sizeLabel(s) {
  if (!s) return "";
  return s.downloaded ? " · " + (s.bytes ? size(s.bytes) + " · " : "") + "downloaded" : s.bytes ? " · " + size(s.bytes) + " to download" : "";
}
let speechSizes = {};
async function modelSettings() {
  const m = await api("/api/models");
  speechSizes = m.sizes || {};
  $("speech").replaceChildren(new Option("No speech model", ""),
    ...m.choices.map(v => new Option(speechLabel(v) + sizeLabel(speechSizes[v]), v)));
  $("speech").value = m.speech;
  message("speechStatus", !m.speech ? "Speech unloaded" : m.speech === m.loaded ? "Loaded · " + m.speech : "Selected · " + m.speech);
  savedLlm = m.llm;
  showLlm();
  $("endpoint").value = m.endpoint;
  $("audioEvery").value = m.audio_every ?? 0;
  // The Windows app's models. A server from before them sends no translate_choices.
  $("voiceModels").hidden = !m.translate_choices;
  if (m.translate_choices) {
    $("translate").replaceChildren(new Option("No translation model", ""),
      ...m.translate_choices.map(v => new Option(speechLabel(v) + sizeLabel(speechSizes[v]), v)));
    $("translate").value = m.translate;
    message("translateStatus", !m.translate ? "Translation turned off" : m.translate === m.translate_loaded
      ? "Loaded · " + m.translate : "Selected · " + m.translate + " · loads on first use");
    $("cps").value = m.cps ?? 12;
    $("voice").value = m.voice || "kokoro-82m";
    message("voiceStatus", !m.voice ? "Voice turned off" : m.voice_loaded ? "Loaded · Kokoro 82M"
      : "Selected · Kokoro 82M · " + (m.voice_downloaded ? "loads on first use" : "downloads 354 MB on first use"));
  }
}
let llmModels = [], savedLlm = "";
// Every model in one list, grouped by where it answers from, with the saved model selected.
function showLlm() {
  const source = name => name.startsWith("claude-code:") ? "Claude Code"
    : name.includes(" - ") ? name.split(" - ")[0] : "LLM endpoint";
  const names = savedLlm && !llmModels.includes(savedLlm) ? [...llmModels, savedLlm] : llmModels;
  const groups = new Map();
  for (const name of names) {
    if (!groups.has(source(name))) groups.set(source(name), Object.assign(document.createElement("optgroup"), {label: source(name)}));
    // The group names the source, so each option shows only the model.
    const label = name.replace(/^claude-code:/, "").split(" - ").slice(name.includes(" - ") ? 1 : 0).join(" - ");
    groups.get(source(name)).append(new Option(llmModels.includes(name) ? label : label + " · not available now", name));
  }
  $("llm").replaceChildren(new Option("Automatic · first model of the endpoint", ""), ...groups.values());
  $("llm").value = savedLlm;
}
async function listModels() {
  llmModels = (await api("/api/models/llm")).models;
  showLlm();
  showLearnModels(llmModels);
  return llmModels;
}
action("load", "modelMsg", async () => {
  if (!$("speech").value) throw new Error("Select a speech model to load");
  const chosen = speechSizes[$("speech").value];
  message("modelMsg", chosen && !chosen.downloaded
    ? "Downloading " + (chosen.bytes ? size(chosen.bytes) + " " : "") + "and loading the speech model. This can take minutes…"
    : "Loading speech model…");
  await api("/api/models", "PUT", {speech: $("speech").value}); await modelSettings(); message("modelMsg", "Model ready");
});
action("unload", "modelMsg", async () => {
  await api("/api/models", "PUT", {speech: ""}); await modelSettings();
});
action("loadTranslate", "translateStatus", async () => {
  if (!$("translate").value) throw new Error("Select a translation model to load");
  message("translateStatus", "Loading translation model. A model that is not downloaded can take minutes…");
  await api("/api/models", "PUT", {translate: $("translate").value}); await modelSettings();
});
action("unloadTranslate", "translateStatus", async () => {
  await api("/api/models", "PUT", {translate: ""}); await modelSettings();
});
action("loadVoice", "voiceStatus", async () => {
  message("voiceStatus", "Loading Kokoro 82M…");
  await api("/api/models", "PUT", {voice: $("voice").value}); await modelSettings();
});
action("unloadVoice", "voiceStatus", async () => {
  await api("/api/models", "PUT", {voice: ""}); await modelSettings();
});
action("saveTyping", "typingStatus", async () => {
  const cps = $("cps").valueAsNumber;
  if (!Number.isInteger(cps) || cps < 0 || cps > 30) throw new Error("Enter a whole number of keys per second from 0 to 30");
  await api("/api/models", "PUT", {cps}); await modelSettings();
  message("typingStatus", cps ? "Typing goes like a person at " + cps + " keys per second" : "Typing puts the text in all at once");
});
action("saveAudioEvery", "modelMsg", async () => {
  const value = $("audioEvery").valueAsNumber;
  if (!Number.isInteger(value) || value < 0 || value > 3000) throw new Error("Enter a whole number of milliseconds from 0 to 3000");
  await api("/api/models", "PUT", {audio_every: value}); await modelSettings();
  message("modelMsg", value ? "Call audio is sent every " + value + " ms" : "Call audio is sent at once");
});
action("saveEndpoint", "modelMsg", async () => {
  await api("/api/models", "PUT", {endpoint: $("endpoint").value.trim()}); await modelSettings();
  llmModels = []; showLlm(); await listModels(); message("modelMsg", "Endpoint saved");
});
action("listLlm", "modelMsg", async () => {
  const names = await listModels(); message("modelMsg", names.length + " models available");
});
action("saveLlm", "modelMsg", async () => {
  await api("/api/models", "PUT", {llm: $("llm").value}); savedLlm = $("llm").value; message("modelMsg", "Model saved");
});
action("saveProfile", "profileMsg", async () => {
  await api("/api/profile", "PUT", {profile: $("profile").value}); message("profileMsg", "Saved");
});

async function refreshCases() {
  const version = ++listVersion;
  const {cases, recording} = await api("/api/cases");
  if (version !== listVersion) return;
  const fmt = new Intl.DateTimeFormat(undefined, {dateStyle: "short", timeStyle: "short"});
  $("cases").replaceChildren(...cases.map(c => new Option(
    fmt.format(new Date(c.created * 1000)) + " · " + (c.title || "Video chat") + (c.id === recording ? " · Listening" : ""), c.id)));
  if (!cases.length) $("cases").add(new Option("No cases yet", ""));
  $("cases").value = selected ?? "";
  $("deleteCase").disabled = selected == null || recording === selected;
}

async function selectCase(id) {
  const version = ++viewVersion;
  selected = id; pinned = id !== latest;
  eventsDuringLoad = [];
  const state = await api("/api/cases/" + id);
  if (viewVersion !== version) return;
  panel.handle({...state, mode: pinned ? "current" : me.mode});
  // Re-fetch after a concurrent stream so a snapshot never duplicates deltas.
  if (eventsDuringLoad.length) { eventsDuringLoad = null; return selectCase(id); }
  eventsDuringLoad = null;
  await refreshCases();
}
$("cases").onchange = () => selectCase(Number($("cases").value)).catch(err => message("qaMsg", err.message, true));
action("deleteCase", "qaMsg", async () => {
  if (selected != null && confirm("Delete this case and its Q&A history?")) {
    await api("/api/cases/" + selected, "DELETE");
  }
});
// The browser extension, when it is signed in to this account, opens its own Q&A window: a window with no
// address bar, which a web page cannot open. Without it, this page opens one of its own.
$("open").onclick = async () => {
  message("qaMsg");
  const done = await api("/api/window", "POST").catch(() => ({}));
  if (done.opened) { message("qaMsg", "Opened in the Chrome extension's own window."); return; }
  if (!window.open("/panel", "vc-qa", "popup=yes,width=900,height=440"))
    message("qaMsg", "The browser blocked the window. Allow pop-ups for this site, or open the Chrome extension's window.", true);
};
action("newCase", "qaMsg", async () => {
  const {case_id} = await api("/api/cases", "POST");
  if (case_id != null) { latest = case_id; await selectCase(case_id); }
  $("ask").focus();
});

// Every card can be minimized to its title. The choice is kept in this browser.
function minimizers() {
  let saved = [];
  try { saved = JSON.parse(localStorage.getItem("vca.minimized") || "[]"); } catch {}
  for (const card of document.querySelectorAll("#workspace .card[id]")) {
    let head = card.querySelector(":scope > .cardhead");
    if (!head) {
      head = document.createElement("div");
      head.className = "cardhead";
      const title = card.querySelector(":scope > h3");
      title.before(head); head.append(title);
    }
    const button = document.createElement("button");
    button.type = "button"; button.className = "min";
    const name = head.querySelector("h3").textContent;
    const show = min => {
      card.classList.toggle("min", min);
      button.textContent = min ? "+" : "–";
      button.title = (min ? "Expand " : "Minimize ") + name;
      button.setAttribute("aria-label", button.title);
      button.setAttribute("aria-expanded", String(!min));
    };
    show(saved.includes(card.id));
    button.onclick = () => {
      show(!card.classList.contains("min"));
      const ids = [...document.querySelectorAll("#workspace .card.min[id]")].map(c => c.id);
      try { localStorage.setItem("vca.minimized", JSON.stringify(ids)); } catch {}
    };
    head.append(button);
  }
}

// ---- Learning ----
let learnFiles = [];
const KIND = {text: "Text", web: "Web", picture: "Picture", video: "Video", document: "Document"};
function showFiles() {
  $("learnFiles").replaceChildren(...learnFiles.map((file, i) => {
    const chip = document.createElement("span");
    chip.className = "chip";
    const name = document.createElement("span");
    name.textContent = file.name + " · " + size(file.size);
    const remove = document.createElement("button");
    remove.type = "button"; remove.textContent = "×"; remove.title = remove.ariaLabel = "Remove " + file.name;
    remove.onclick = () => { learnFiles.splice(i, 1); showFiles(); };
    chip.append(name, remove);
    return chip;
  }));
}
function addFiles(files) {
  for (const file of files) {
    // A pasted picture is called image.png. Give it a name that tells pictures apart in the list.
    const named = file.name && file.name !== "image.png" ? file
      : new File([file], "Pasted picture " + new Date().toLocaleTimeString().replace(/:/g, ".") + "." + (file.type.split("/")[1] || "png"), {type: file.type});
    learnFiles.push(named);
  }
  showFiles();
}
$("learnFile").onchange = () => { addFiles($("learnFile").files); $("learnFile").value = ""; };
$("learnText").addEventListener("paste", e => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) { e.preventDefault(); addFiles(files); }
});
for (const [type, on] of [["dragenter", true], ["dragover", true], ["dragleave", false], ["drop", false]]) {
  $("learnForm").addEventListener(type, e => {
    if (![...(e.dataTransfer?.types || [])].includes("Files")) return;
    e.preventDefault();
    $("learnForm").classList.toggle("drop", on);
    if (type === "drop") addFiles(e.dataTransfer.files);
  });
}
function showLearnModels(names) {
  const keep = $("learnModel").value;
  const label = name => name.startsWith("claude-code:") ? "Claude Code · " + name.slice(12) : name;
  $("learnModel").replaceChildren(new Option("Same model as answers", ""),
    ...names.map(name => new Option(label(name), name)));
  $("learnModel").value = names.includes(keep) ? keep : "";
}
let lessonsVersion = 0, learningAvailable = true;
async function refreshLessons() {
  const version = ++lessonsVersion;
  const {items} = await api("/api/knowledge");
  if (version !== lessonsVersion) return;
  const fmt = new Intl.DateTimeFormat(undefined, {dateStyle: "short", timeStyle: "short"});
  $("lessons").replaceChildren(...items.map(item => {
    const li = document.createElement("li");
    const kind = document.createElement("span");
    kind.className = "kind"; kind.textContent = KIND[item.kind] || item.kind;
    const text = document.createElement("div");
    const title = document.createElement("b");
    title.textContent = item.title || item.source;
    const summary = document.createElement("span");
    summary.className = "sum " + item.status + (item.used === false ? " unused" : "");
    summary.textContent = item.status === "learning" ? "Learning…"
      : item.status === "failed" ? "Not learned: " + item.error
      : item.summary + (item.used === false ? " · Not used in answers: newer items fill the 12,000-character limit. Delete some to use it." : "");
    const meta = document.createElement("small");
    meta.textContent = fmt.format(new Date(item.created * 1000)) + " · " + (item.model ? item.model.replace(/^claude-code:/, "Claude Code · ") : "automatic model");
    if (item.source && item.source !== item.title) meta.textContent += " · " + item.source;
    text.append(title, summary, meta);
    const remove = document.createElement("button");
    remove.type = "button"; remove.textContent = "Delete";
    remove.title = remove.ariaLabel = "Delete " + (item.title || item.source);
    remove.onclick = async () => {
      remove.disabled = true;
      try { await api("/api/knowledge/" + item.id, "DELETE"); await refreshLessons(); }
      catch (err) { remove.disabled = false; message("learnMsg", err.message, true); }
    };
    li.append(kind, text, remove);
    return li;
  }));
}
$("learnForm").onsubmit = async e => {
  e.preventDefault();
  if (!learningAvailable) return message("learnMsg", "Restart the service to turn on learning.", true);
  const text = $("learnText").value.trim();
  if (!text && !learnFiles.length) return message("learnMsg", "Add text, a web address or a file to learn.", true);
  const form = new FormData();
  form.append("model", $("learnModel").value);
  if (text) form.append("text", text);
  for (const file of learnFiles) form.append("file", file, file.name);
  $("learn").disabled = true;
  message("learnMsg", learnFiles.length ? "Uploading…" : "");
  try {
    const response = await fetch("/api/knowledge", {method: "POST", body: form});
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "Server returned HTTP " + response.status);
    $("learnText").value = ""; learnFiles = []; showFiles();
    message("learnMsg", "Learning. Each item shows its notes when it is done.");
    await refreshLessons();
  } catch (err) { message("learnMsg", err.message, true); }
  finally { $("learn").disabled = false; }
};
$("askForm").onsubmit = async e => {
  e.preventDefault();
  const input = $("ask");
  try { await api("/api/ask", "POST", {text: input.value, case_id: selected}); input.value = ""; message("qaMsg"); }
  catch (err) { message("qaMsg", err.message, true); }
};

async function eventUpdate(ev) {
  if (ev.mode) me.mode = ev.mode;
  if (ev.type === "state") {
    latest = ev.case_id;
    if (!pinned || latest === selected) {
      ++viewVersion; eventsDuringLoad = null; selected = latest; pinned = false;
      panel.handle({...ev, mode: me.mode});
    } else if (pinned && !((await api("/api/cases")).cases.some(c => c.id === selected))) {
      pinned = false; selected = latest; panel.handle({...ev, mode: me.mode});
    }
    await refreshCases();
  } else if (ev.type === "knowledge") {
    await refreshLessons();
  } else if (ev.type === "case_deleted") {
    if (ev.case_id === selected) {
      ++viewVersion; pinned = false; eventsDuringLoad = null;
      if (latest && latest !== selected) await selectCase(latest);
    }
    await refreshCases();
  } else {
    if (eventsDuringLoad && ev.case_id === selected) eventsDuringLoad.push(ev);
    else if (ev.type !== "mode" || !pinned) panel.handle(ev);
    if (ev.type === "question" || ev.type === "recording") await refreshCases();
  }
}
function connect() {
  ws = new WebSocket(location.origin.replace(/^http/, "ws") + "/ws/events");
  ws.onopen = () => { $("connection").textContent = "Online"; $("connection").classList.add("online"); };
  ws.onmessage = e => eventUpdate(JSON.parse(e.data)).catch(err => message("qaMsg", err.message, true));
  ws.onclose = async () => {
    $("connection").classList.remove("online"); $("connection").textContent = "Reconnecting";
    try { await api("/api/me"); } catch {}
    setTimeout(connect, 1800);
  };
}

async function refreshUsers(force) {
  // The list redraws every few seconds; not while a Sign-in menu in it is open.
  if (!force && document.activeElement?.tagName === "SELECT" && $("users").contains(document.activeElement)) return;
  const {users} = await api("/api/admin/users");
  const rows = users.map(user => {
    const row = document.createElement("tr");
    row.insertCell().textContent = user.username;
    row.insertCell().textContent = user.admin ? "Administrator" : user.status;
    // Sign-in: without approval, or with the administrator's approval each time.
    const each = row.insertCell();
    if (user.admin) each.textContent = "Without approval";
    else {
      const pick = document.createElement("select");
      pick.setAttribute("aria-label", "Sign-in of " + user.username);
      pick.append(new Option("Without approval", "free"), new Option("Approval each time", "each"));
      pick.value = user.approve_each ? "each" : "free";
      pick.onchange = async () => {
        const on = pick.value === "each";
        if (on && !confirm(user.username + " is signed out now, and each sign-in from now on waits for your approval. Continue?")) {
          pick.value = "free"; return;
        }
        try { await api("/api/admin/users/" + user.id, "PUT", {approve_each: on}); await refreshUsers(true); }
        catch (err) { message("userMsg", err.message, true); pick.value = on ? "free" : "each"; }
      };
      each.append(pick);
      // Sign-ins waiting for an answer right now.
      for (const ask of user.sign_ins || []) {
        const line = document.createElement("div");
        line.className = "signin";
        const from = {extension: "Chrome extension", desktop: "Windows app", website: "website"}[ask.client] || ask.client;
        line.append(Object.assign(document.createElement("span"), {
          textContent: "Wants to sign in · " + from + " · " + new Date(ask.since * 1000).toLocaleTimeString(),
          title: ask.address ? "From " + ask.address : ""}));
        for (const [label, allow] of [["Allow", true], ["Deny", false]]) {
          const button = document.createElement("button");
          button.textContent = label;
          if (allow) button.className = "primary";
          button.onclick = async () => {
            try { await api("/api/admin/sign-ins/" + ask.id, "PUT", {allow}); await refreshUsers(true); }
            catch (err) { message("userMsg", err.message, true); await refreshUsers(true); }
          };
          line.append(button);
        }
        each.append(line);
      }
    }
    for (const value of [user.online ? "Online" : "Offline", user.extension]) row.insertCell().textContent = value;
    const controls = row.insertCell();
    // Awaiting approval: approve or decline. Approved or declined: Cancel undoes that, and the account
    // awaits approval again (an approved one is signed out at once).
    const actions = user.admin ? [] : user.status === "pending" ? [["Approve", "approved"], ["Decline", "declined"]]
      : [["Cancel", "pending", user.status === "approved" ? "Cancel the approval: " + user.username + " is signed out and awaits approval again"
        : "Cancel the decline: " + user.username + " awaits approval again"]];
    for (const [label, status, title] of actions) {
      const button = document.createElement("button");
      button.textContent = label;
      if (title) button.title = title;
      button.onclick = async () => {
        if (status === "pending" && user.status === "approved"
            && !confirm("Cancel the approval of " + user.username + "? The account is signed out and awaits approval again.")) return;
        try { await api("/api/admin/users/" + user.id, "PUT", {status}); await refreshUsers(true); }
        catch (err) { message("userMsg", err.message, true); }
      };
      controls.append(button);
    }
    return row;
  });
  $("users").replaceChildren(...rows);
}
(async () => {
  try { me = await api("/api/me"); } catch { $("auth").hidden = false; return; }
  $("identity").hidden = $("workspace").hidden = false;
  $("who").textContent = me.username;
  minimizers();
  connect();
  refreshLessons().catch(() => {
    // A service started before learning existed has no /api/knowledge until it restarts.
    learningAvailable = false;
    message("learnMsg", "Restart the service to turn on learning.", true);
  });
  api("/api/models/llm").then(r => showLearnModels(r.models)).catch(() => showLearnModels([]));
  api("/api/profile").then(r => $("profile").value = r.profile).catch(err => message("profileMsg", err.message, true));
  api("/api/downloads").then(d => {
    const size = n => n < 1e6 ? Math.max(1, Math.round(n / 1e3)) + " KB" : Math.round(n / 1e6) + " MB";
    $("downloadNone").textContent = "No STT · " + size(d.none.bytes) + " ↓";
    $("downloadSmall").textContent = "Small STT · " + size(d.small.bytes) + " ↓";
    message("downloadMsg", "No STT: the service device turns speech into text. Small STT adds speech-to-text in the browser"
      + (d.small.models.length ? " (" + d.small.models.join(", ") + ")." : ". It is not installed on this server yet."));
    $("downloadSmall").hidden = !d.small.models.length;
    if (d.windows) {  // Sent to the administrator only.
      $("windows").hidden = false;
      $("downloadWindows").textContent = "Windows · " + size(d.windows.bytes) + " ↓";
    }
  }).catch(() => {});
  if (me.admin) {   // Only administrators manage models and see other users.
    $("models").hidden = $("admin").hidden = false;
    modelSettings().catch(err => message("modelMsg", err.message, true));
    listModels().catch(err => message("modelMsg", err.message, true));
    const refresh = () => refreshUsers().catch(err => message("userMsg", err.message, true));
    refresh(); setInterval(refresh, 3000);
  }
})();
