const $ = id => document.getElementById(id);
let me, ws, signup = false, pinned = false, selected = null, latest = null;
let viewVersion = 0, eventsDuringLoad = null, listVersion = 0;
const panel = VCPanel.create({
  root: $("panel").attachShadow({mode: "open"}), mode: "embedded", reader: true, opacity: 1,
  onGenerate: case_id => api("/api/generate", "POST", {case_id}),
});

function message(id, text = "", error = false) {
  $(id).textContent = text;
  $(id).classList.toggle("err", error);
}

// While an administrator is viewing another account, its id. User-scoped calls (cases, ask,
// typing, generate) carry ?as=<id> so the server runs them as that account; admin and self calls do not.
let actAs = null;
const userScoped = path => /^\/api\/(cases|ask|insert|type|generate|clear|sentences|mode)(\/|\?|$)/.test(path);
async function api(path, method = "GET", data) {
  if (actAs && userScoped(path)) path += (path.includes("?") ? "&" : "?") + "as=" + actAs;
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

// This computer's device ID, sent with sign-in and sign-up so the service knows whether this computer is one the
// account may use. The extension in this Chrome shares it: its site.js reads (or sets) the same key on this site.
function deviceId() {
  let id = localStorage.getItem("vcaDevice") || "";
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(id)) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    id = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    localStorage.setItem("vcaDevice", id);
  }
  return id;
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
    let result = await api(signup ? "/api/signup" : "/api/login", "POST",
      {username: $("username").value, password: $("password").value, device: deviceId()});
    $("password").value = "";
    // A computer the account has not used before waits here until the administrator allows it.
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
    $("casual").checked = !!m.casual;
    $("voice").value = m.voice || "kokoro-82m";
    message("voiceStatus", !m.voice ? "Voice turned off" : m.voice_loaded ? "Loaded · Kokoro 82M"
      : "Selected · Kokoro 82M · " + (m.voice_downloaded ? "loads on first use" : "downloads 354 MB on first use"));
  }
}
let llmModels = [], savedLlm = "";
// Every model in one list, grouped by where it answers from, with the saved model selected.
function showLlm() {
  const source = name => name.startsWith("claude-code:") ? "Claude Code"
    : name.startsWith("codex:") ? "ChatGPT (Codex)"
    : name.includes(" - ") ? name.split(" - ")[0] : "LLM endpoint";
  const names = savedLlm && !llmModels.includes(savedLlm) ? [...llmModels, savedLlm] : llmModels;
  const groups = new Map();
  for (const name of names) {
    if (!groups.has(source(name))) groups.set(source(name), Object.assign(document.createElement("optgroup"), {label: source(name)}));
    // The group names the source, so each option shows only the model.
    const label = name === "codex:default" ? "GPT · account default"
      : name.replace(/^(claude-code|codex):/, "").split(" - ").slice(name.includes(" - ") ? 1 : 0).join(" - ");
    groups.get(source(name)).append(new Option(llmModels.includes(name) ? label : label + " · not available now", name));
  }
  $("llm").replaceChildren(new Option("Automatic · first model of the endpoint", ""), ...groups.values());
  $("llm").value = savedLlm;
}
async function listModels() {
  llmModels = (await api("/api/models/llm")).models;
  // Connected, the same button signs in again and replaces the GPT token in use.
  $("connectGpt").textContent = llmModels.includes("codex:default") ? "Replace GPT token" : "Connect ChatGPT";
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
$("casual").onchange = async () => {
  const casual = $("casual").checked;
  $("casual").disabled = true;
  message("casualStatus");
  try {
    await api("/api/models", "PUT", {casual});
    message("casualStatus", casual ? "Typing is casual now: sometimes lowercase, no apostrophes, no last period."
      : "Typing types the text as written.");
  } catch (err) { $("casual").checked = !casual; message("casualStatus", err.message, true); }
  finally { $("casual").disabled = false; }
};
action("saveAudioEvery", "modelMsg", async () => {
  const value = $("audioEvery").valueAsNumber;
  if (!Number.isInteger(value) || value < 0 || value > 3000) throw new Error("Enter a whole number of milliseconds from 0 to 3000");
  await api("/api/models", "PUT", {audio_every: value}); await modelSettings();
  message("modelMsg", value ? "Call audio is sent every " + value + " ms" : "Call audio is sent at once");
});
// Hand a downloaded zip to the browser as a file save.
function downloadZip(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = Object.assign(document.createElement("a"), {href: url, download: filename});
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
// POST to an operator endpoint that answers with a stamped extension zip (not JSON) and save it.
// The session cookie authenticates; a failure answers JSON {error}.
async function operatorBuild(path, data) {
  const response = await fetch(path, {method: "POST", headers: data ? {"Content-Type": "application/json"} : {},
    body: data ? JSON.stringify(data) : undefined});
  if (!response.ok) {
    if (response.status === 401 && me) location.reload();
    const result = await response.json().catch(() => ({}));
    throw new Error(result.error || response.statusText);
  }
  downloadZip(await response.blob(), "video-chat-extension.zip");
}
action("createOperator", "operatorMsg", async () => {
  const name = $("operatorName").value.trim();
  if (!name) throw new Error("Type the operator's name first");
  const password = $("operatorPassword").value;
  await operatorBuild("/api/admin/operators", password ? {name, password} : {name});
  $("operatorName").value = $("operatorPassword").value = "";
  message("operatorMsg", "Created " + name + ". Their build is downloading; send them the zip.");
  await refreshUsers(true);
});
// The Windows app, from the top bar. The browser sends this account's sign-in with it.
$("downloadWindows").onclick = () => {
  const link = document.createElement("a");
  link.href = "/download/windows.zip"; link.download = "";
  link.click();
};
// This account's own extension build, from the top bar: it signs in as this account. A new download revokes the
// previous one. Always the signed-in account, never one an administrator is viewing (no ?as=).
$("downloadMine").onclick = async () => {
  const button = $("downloadMine");
  button.disabled = true; button.className = ""; button.title = "";
  try {
    await operatorBuild("/api/me/extension");
    button.className = "done"; button.title = "Downloaded. Unzip it and load it in Chrome; an earlier build stopped working.";
  } catch (err) { button.className = "failed"; button.title = err.message; }
  finally { button.disabled = false; }
};
action("saveEndpoint", "modelMsg", async () => {
  await api("/api/models", "PUT", {endpoint: $("endpoint").value.trim()}); await modelSettings();
  llmModels = []; showLlm(); await listModels(); message("modelMsg", "Endpoint saved");
});
action("listLlm", "modelMsg", async () => {
  const names = await listModels(); message("modelMsg", names.length + " models available");
});
const GPT_DEVICE = "https://auth.openai.com/codex/device";
action("connectGpt", "gptStatus", async () => {
  const replace = llmModels.includes("codex:default");
  // Opened now, while the click still counts, so the browser allows it. It goes to ChatGPT once the code is
  // known. If it is blocked, the link in the card opens the same page.
  const tab = window.open("", "_blank");
  if (tab) tab.opener = null;
  let signedIn = false, sent = false;
  try {
    let login = await api("/api/models/codex/login", "POST", replace ? {replace: true} : undefined);
    // A service from before Replace GPT token answers a replace with "connected" and starts no sign-in.
    if (replace && !login.code) throw new Error("Restart the service, then click Replace GPT token again.");
    if (login.code && tab) { tab.location.href = GPT_DEVICE; sent = true; }
    while (!login.connected && login.code) {
      $("gptCode").textContent = login.code;
      $("gptLogin").hidden = false;
      await new Promise(resolve => setTimeout(resolve, 3000));
      login = await api("/api/models/codex/login");
    }
    signedIn = login.signed_in || (!replace && login.connected);
    if (!signedIn) throw new Error(replace ? "ChatGPT sign-in ended. The GPT token in use is unchanged."
      : "ChatGPT sign-in ended. Click Connect ChatGPT to try again.");
    $("gptLogin").hidden = true;
    message("gptStatus", "Checking the connection with a short GPT request…");
    await api("/api/models/codex/check", "POST");
    await listModels();
    message("gptStatus", replace ? "GPT token replaced. Answers now use the new ChatGPT sign-in."
      : "ChatGPT connected. Choose a GPT model to use it.");
  } finally {
    if (tab && !sent) tab.close();   // Nothing to sign in to: close the blank tab.
    $("gptCode").textContent = "";
    $("gptLogin").hidden = true;
  }
});
action("saveLlm", "modelMsg", async () => {
  await api("/api/models", "PUT", {llm: $("llm").value}); savedLlm = $("llm").value; message("modelMsg", "Model saved");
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
// The Q&A window opens in this browser, on the computer showing the website, not on the one with the extension.
$("open").onclick = () => {
  message("qaMsg");
  if (!window.open("/panel", "vc-qa", "popup=yes,width=900,height=440"))
    message("qaMsg", "The browser blocked the window. Allow pop-ups for this site.", true);
};
action("newCase", "qaMsg", async () => {
  const {case_id} = await api("/api/cases", "POST");
  if (case_id != null) { latest = case_id; await selectCase(case_id); }
  $("ask").focus();
});

// ---- Pages ----
// Administrators move between three pages with the tabs in the top bar: Home (Questions & answers, Learning),
// Models (Models, Windows app) and Accounts (Accounts, Operators). The page is in the address (#models), so
// reload and Back keep it. Everyone else has Home only.
const PAGES = ["home", "models", "accounts"];
function showPage(name) {
  if (!me?.admin || !PAGES.includes(name)) name = "home";
  for (const page of document.querySelectorAll("#workspace > .page")) page.hidden = page.dataset.page !== name;
  for (const tab of document.querySelectorAll("#pages a")) {
    if (tab.dataset.page === name) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
}
window.addEventListener("hashchange", () => showPage(location.hash.slice(1)));

// ---- Change password: each account changes its own, next to its name ----
function passwordDialog() {
  const dialog = $("passwordDialog");
  for (const id of ["currentPassword", "newPassword", "repeatPassword"]) $(id).value = "";
  message("passwordMsg");
  dialog.showModal();
  $("currentPassword").focus();
}
$("changePassword").onclick = passwordDialog;
$("passwordCancel").onclick = () => $("passwordDialog").close();
$("passwordForm").onsubmit = async e => {
  e.preventDefault();
  if ($("newPassword").value !== $("repeatPassword").value) {
    message("passwordMsg", "The new password and its repeat differ.", true); $("repeatPassword").focus(); return;
  }
  $("passwordSave").disabled = true;
  message("passwordMsg");
  try {
    await api("/api/me/password", "PUT", {current: $("currentPassword").value, password: $("newPassword").value});
    $("passwordDialog").close();
    message("qaMsg", "Password changed. Your other sign-ins with the old password have ended; your extensions stay signed in.");
  } catch (err) { message("passwordMsg", err.message, true); }
  finally { $("passwordSave").disabled = false; }
};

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
  $("learnModel").replaceChildren(new Option("Same model as answers", ""),
    ...names.map(name => new Option(modelLabel(name), name)));
  $("learnModel").value = names.includes(keep) ? keep : "";
}
function modelLabel(name) {
  if (name === "codex:default") return "ChatGPT · account default";
  return name.replace(/^codex:/, "ChatGPT · ").replace(/^claude-code:/, "Claude Code · ");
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
    summary.className = "sum " + item.status;
    if (item.status === "failed") {
      const error = item.error === "TimeoutError" ? "The analysis model timed out." : item.error;
      summary.textContent = "Learning failed. " + error + " Add the source again to retry.";
    } else if (item.status === "ready") {
      summary.textContent = "Ready for answers. " + (item.error ? "Using source passages. " + item.error : item.summary);
    } else {
      summary.textContent = "Learning…";
    }
    const meta = document.createElement("small");
    meta.textContent = fmt.format(new Date(item.created * 1000)) + " · " + (item.model ? modelLabel(item.model) : "automatic model");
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
// The question box holds several lines (pasted code keeps its lines) and grows with them. Enter asks;
// Shift+Enter is a new line.
function growAsk() {
  const box = $("ask");
  box.style.height = "auto";
  box.style.height = box.scrollHeight + 2 + "px";
  box.style.overflowY = box.scrollHeight + 2 > box.clientHeight + 4 ? "auto" : "hidden";
}
function clearAsk() { $("ask").value = ""; growAsk(); }
$("ask").addEventListener("input", growAsk);
$("ask").addEventListener("keydown", e => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); $("askForm").requestSubmit(); }
});
$("askForm").onsubmit = async e => {
  e.preventDefault();
  const input = $("ask");
  try { await api("/api/ask", "POST", {text: input.value, case_id: selected}); clearAsk(); message("qaMsg"); }
  catch (err) { message("qaMsg", err.message, true); }
};

// Insert: the question box's text becomes the answer of the latest question, in place of the model's
// answer. The service shows program code as code.
$("insertAnswer").addEventListener("mousedown", e => e.preventDefault());   // The question box keeps the focus.
$("insertAnswer").onclick = async () => {
  const text = $("ask").value;
  if (!text.trim()) { message("qaMsg", "Type the answer to insert first.", true); $("ask").focus(); return; }
  $("insertAnswer").disabled = true;
  try { await api("/api/insert", "POST", {text, case_id: selected}); clearAsk(); message("qaMsg", "Inserted as the answer."); }
  catch (err) { message("qaMsg", err.message, true); }
  finally { $("insertAnswer").disabled = false; }
};

// Hide conversation: the list of earlier questions and answers beside the answer is put away. This browser
// remembers the choice.
function showConversation(hidden) {
  panel.setHistoryHidden(hidden);
  $("hideConversation").textContent = hidden ? "Show conversation" : "Hide conversation";
  $("hideConversation").setAttribute("aria-pressed", String(hidden));
  $("hideConversation").title = hidden ? "Show the list of earlier questions and answers beside the answer"
    : "Hide the list of earlier questions and answers beside the answer";
}
try { showConversation(localStorage.getItem("vca.hideConversation") === "1"); } catch { showConversation(false); }
// Pressed in the Q&A window (Open window) of this browser: this page follows.
window.addEventListener("storage", e => { if (e.key === "vca.hideConversation") showConversation(e.newValue === "1"); });
$("hideConversation").onclick = () => {
  const hidden = $("hideConversation").getAttribute("aria-pressed") !== "true";
  try { localStorage.setItem("vca.hideConversation", hidden ? "1" : "0"); } catch {}
  showConversation(hidden);
};

// Typing (F8): the browser extension signed in to this account types the question box's text, like a
// person, into the text box last used on a page in its browser. F8 again or Esc stops it. The end of the
// run comes back as a typing_done event.
let typingRun = null, typingBusy = false, typingTimer = null;
const typingEnded = new Map();   // run -> result, for an end that arrives before /api/type has answered.
function showTyping(run) {
  typingRun = run;
  clearTimeout(typingTimer);
  $("typeAsk").classList.toggle("on", !!run);
  $("typeAsk").firstChild.textContent = run ? "Stop typing" : "Typing";
}
function typingDone(run, result = {}) {
  if (run !== typingRun) {
    typingEnded.set(run, result);
    if (typingEnded.size > 20) typingEnded.delete(typingEnded.keys().next().value);
    return;
  }
  showTyping(null);
  if (result.error) message("qaMsg", result.error, true);
  else if (result.ok) { clearAsk(); message("qaMsg", "Typed."); }
  else if (result.stopped) message("qaMsg", "Typing stopped" + (result.left ? ", " + result.left + " characters left. Press Typing again to go on." : "."));
  else message("qaMsg");
}
async function typeAsk() {
  if (typingBusy) return;
  if (typingRun) {   // Pressed again while typing: stop.
    const run = typingRun;
    await api("/api/type", "POST", {stop: true}).catch(err => message("qaMsg", err.message, true));
    if (typingRun === run) typingTimer = setTimeout(() => showTyping(null), 3000);   // In case the end never comes back.
    return;
  }
  const text = $("ask").value.trim();
  if (!text) { message("qaMsg", "Type a question first.", true); $("ask").focus(); return; }
  typingBusy = true; message("qaMsg");
  try {
    const {run} = await api("/api/type", "POST", {text});
    showTyping(run);
    message("qaMsg", "Typing in the browser with the extension…");
    if (typingEnded.has(run)) { const result = typingEnded.get(run); typingEnded.delete(run); typingDone(run, result); }
  } catch (err) { message("qaMsg", err.message, true); }
  finally { typingBusy = false; }
}
$("typeAsk").addEventListener("mousedown", e => e.preventDefault());   // The question box keeps the focus.
$("typeAsk").onclick = typeAsk;
document.addEventListener("keydown", e => {
  if (e.repeat || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || !me) return;
  if (e.key === "F8") { e.preventDefault(); typeAsk(); }
  else if (e.key === "Escape" && typingRun) typeAsk();
});

// How many sentences an answer has: the account's own setting, the same in the extension and the Q&A window.
$("sentences").onchange = async () => {
  const sentences = +$("sentences").value;
  $("sentences").disabled = true;
  message("qaMsg");
  try {
    await api("/api/sentences", "PUT", {sentences});
    me.sentences = sentences;
    message("qaMsg", "Answers have " + sentences + " sentence" + (sentences > 1 ? "s" : "") + " from the next one on.");
  } catch (err) { $("sentences").value = String(me.sentences ?? 3); message("qaMsg", err.message, true); }
  finally { $("sentences").disabled = false; }
};

// How deeply the model thinks before answering: the account's own setting, used everywhere its answers run.
const EFFORT_LABEL = {low: "Low — no thinking, fastest", medium: "Medium", high: "High"};
$("effort").onchange = async () => {
  const effort = $("effort").value;
  $("effort").disabled = true;
  message("qaMsg");
  try {
    await api("/api/effort", "PUT", {effort});
    me.effort = effort;
    message("qaMsg", "Depth of thinking is now " + (EFFORT_LABEL[effort] || effort) + " from the next answer on.");
  } catch (err) { $("effort").value = me.effort ?? "low"; message("qaMsg", err.message, true); }
  finally { $("effort").disabled = false; }
};

async function eventUpdate(ev) {
  if (ev.mode) me.mode = ev.mode;
  if (Number.isInteger(ev.sentences)) { me.sentences = ev.sentences; $("sentences").value = String(ev.sentences); }
  if (ev.effort) { me.effort = ev.effort; $("effort").value = ev.effort; }
  if (ev.type === "state") {
    latest = ev.case_id;
    if (!pinned || latest === selected) {
      ++viewVersion; eventsDuringLoad = null; selected = latest; pinned = false;
      panel.handle({...ev, mode: me.mode});
    } else if (pinned && !((await api("/api/cases")).cases.some(c => c.id === selected))) {
      pinned = false; selected = latest; panel.handle({...ev, mode: me.mode});
    }
    await refreshCases();
  } else if (ev.type === "typing_done") {
    typingDone(ev.run, ev.result);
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
  ws = new WebSocket(location.origin.replace(/^http/, "ws") + "/ws/events" + (actAs ? "?as=" + actAs : ""));
  ws.onopen = () => { $("connection").textContent = "Online"; $("connection").classList.add("online"); };
  ws.onmessage = e => eventUpdate(JSON.parse(e.data)).catch(err => message("qaMsg", err.message, true));
  ws.onclose = async () => {
    $("connection").classList.remove("online"); $("connection").textContent = "Reconnecting";
    try { await api("/api/me"); } catch {}
    setTimeout(connect, 1800);
  };
}

const stamp = new Intl.DateTimeFormat(undefined, {dateStyle: "short", timeStyle: "short"});

// "View as": the administrator works inside another account. Its Questions & answers open in a dialog over the
// page: the Home card itself moves into the dialog, and the live event stream switches to that account (api() and
// connect() add ?as=<id>), so every button there — New, Delete, Ask, Typing — acts on it. Closing the dialog puts
// the card back on Home, on the administrator's own account.
function reconnectEvents() {
  if (ws) { try { ws.onclose = null; ws.close(); } catch {} }
  connect();
}
const qaHome = {parent: $("qa").parentNode, next: $("qa").nextSibling};
function enterView(user) {
  actAs = user.id;
  selected = latest = null; pinned = false; eventsDuringLoad = null;
  $("viewWho").textContent = user.label || user.username;
  $("viewSlot").append($("qa"));
  document.body.classList.add("viewing");
  $("viewDialog").showModal();
  reconnectEvents();   // the reconnected stream's first state event reloads the card for this account
}
function exitView() {
  if (actAs == null) return;
  actAs = null;
  selected = latest = null; pinned = false; eventsDuringLoad = null;
  qaHome.parent.insertBefore($("qa"), qaHome.next);
  document.body.classList.remove("viewing");
  if ($("viewDialog").open) $("viewDialog").close();
  reconnectEvents();
}
$("viewDialog").addEventListener("close", exitView);   // Esc closes it too.
$("viewExit").onclick = exitView;

// A status icon: green when connected, red when not. The words are in its label and tooltip, so colour is not
// the only signal.
const ICONS = {
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z"/>',
  puzzle: '<path d="M9 4h3a2 2 0 1 1 4 0h3v5a2 2 0 1 1 0 4v6h-5a2 2 0 1 0-4 0H4v-6a2 2 0 1 0 0-4V4z"/>',
  computer: '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4"/>',
};
const dayStamp = new Intl.DateTimeFormat(undefined, {dateStyle: "short"});
function icon(kind, on, what, extra = "") {
  const span = document.createElement("span");
  span.className = "icon " + (on ? "ok" : "off") + (extra ? " live" : "");
  span.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + ICONS[kind] + "</svg>";
  const text = what + ": " + (on ? "connected" : "not connected") + (extra ? ", " + extra : "");
  span.setAttribute("role", "img");
  span.setAttribute("aria-label", text);
  span.title = text;
  return span;
}

async function refreshUsers(force) {
  // The list redraws every few seconds; not while a Sign-in menu in it is open.
  if (!force && ["SELECT", "INPUT"].includes(document.activeElement?.tagName) && $("users").contains(document.activeElement)) return;
  const {users} = await api("/api/admin/users");
  const rows = users.map(user => {
    const row = document.createElement("tr");
    // An operator row is named by its label (the display name). A human account, or the administrator,
    // has a username.
    const isOperator = !!user.operator && !user.admin;
    const isMe = user.id === me.id;
    const name = user.label || user.username || "";
    const waits = (user.sign_ins || []).length + (user.support_asks || []).length + (user.status === "pending" ? 1 : 0);
    if (waits) row.className = "waiting";
    const nameCell = row.insertCell();
    if (isOperator) {
      const input = document.createElement("input");
      input.className = "devname"; input.value = name; input.maxLength = 64;
      input.setAttribute("aria-label", "Name of this operator");
      input.title = "Rename this operator: edit and press Enter";
      input.onkeydown = e => { if (e.key === "Enter") input.blur(); else if (e.key === "Escape") { input.value = name; input.blur(); } };
      input.onchange = async () => {
        const label = input.value.trim();
        if (!label || label === name) { input.value = name; return; }
        try { await api("/api/admin/users/" + user.id, "PUT", {label}); await refreshUsers(true); }
        catch (err) { message("userMsg", err.message, true); input.value = name; }
      };
      nameCell.append(input);
    } else nameCell.append(Object.assign(document.createElement("div"), {className: "who", textContent: name}));
    const tags = document.createElement("div");
    tags.className = "tags";
    const tag = (text, kind, title = "") =>
      tags.append(Object.assign(document.createElement("span"), {className: "tag " + kind, textContent: text, title}));
    if (isOperator) tag("Operator", "optag", "A named operator with their own extension build");
    if (user.status === "pending") tag("Awaiting approval", "pending");
    else if (user.status === "declined") tag("Declined", "declined");
    if (isMe) tag("You", "you");
    if (tags.childElementCount) nameCell.append(tags);
    // Permission: a user, or an administrator, who manages models and every account. The administrator changes
    // it for approved people; never their own, and an operator's build stays a user.
    const permission = row.insertCell();
    const fixed = (text, title) => permission.append(Object.assign(document.createElement("span"), {className: "fixed", textContent: text, title}));
    if (isMe) fixed("Administrator", "You cannot change your own permission");
    else if (isOperator) fixed("User", "An operator is always a user");
    else if (user.status !== "approved") fixed("User", "Approve the account to change its permission");
    else {
      const choice = document.createElement("select");
      choice.setAttribute("aria-label", "Permission of " + name);
      for (const [value, label] of [["user", "User"], ["admin", "Administrator"]])
        choice.append(new Option(label, value, false, (value === "admin") === !!user.admin));
      choice.onchange = async () => {
        const admin = choice.value === "admin";
        const ask = admin ? "Make " + name + " an administrator? They can manage models and every account."
          : "Make " + name + " a user? They lose the Models and Accounts pages.";
        if (!confirm(ask + " " + name + " is signed out and signs in again with the new permission.")) {
          choice.value = user.admin ? "admin" : "user"; choice.blur(); return;
        }
        try {
          await api("/api/admin/users/" + user.id, "PUT", {admin});
          message("userMsg", name + " is now " + (admin ? "an administrator." : "a user."));
        } catch (err) { message("userMsg", err.message, true); }
        choice.blur(); await refreshUsers(true);
      };
      permission.append(choice);
    }
    // Devices: the computers this account may sign in from, and sign-ins from new ones waiting for an answer.
    // The administrator is never held by a device.
    const devicesCell = row.insertCell();

    if (user.admin) devicesCell.append(Object.assign(document.createElement("span"), {className: "fixed", textContent: "—",
      title: "An administrator is never asked to allow a computer"}));
    else {
      const list = document.createElement("div");
      list.className = "devices";
      for (const device of user.devices || []) {
        const line = document.createElement("div");
        line.className = "device";
        line.append(icon("computer", device.connected, device.info || "Device"),
          Object.assign(document.createElement("span"), {textContent: device.info || "Device"}),
          Object.assign(document.createElement("small"), {textContent: "since " + dayStamp.format(new Date(device.first_seen * 1000))
            + " · last " + stamp.format(new Date(device.last_seen * 1000))}));
        const remove = document.createElement("button");
        remove.textContent = "Delete";
        remove.title = "Remove this device: it is signed out, and its next sign-in waits for you";
        remove.onclick = async () => {
          if (!confirm("Remove " + (device.info || "this device") + " from " + name + "'s devices? It is signed out now, and its next sign-in waits for your approval.")) return;
          try { await api("/api/admin/users/" + user.id + "/devices/" + device.id, "DELETE"); await refreshUsers(true); }
          catch (err) { message("userMsg", err.message, true); }
        };
        line.append(remove);
        list.append(line);
      }
      if (!list.childElementCount) list.append(Object.assign(document.createElement("small"), {textContent: "No devices yet"}));
      devicesCell.append(list);
      for (const ask of user.sign_ins || []) {
        const line = document.createElement("div");
        line.className = "signin";
        const from = {extension: "Chrome extension", desktop: "Windows app", website: "website"}[ask.client] || ask.client;
        line.append(Object.assign(document.createElement("span"), {
          textContent: "New device wants to sign in · " + from + (ask.info ? " · " + ask.info : "") + " · "
            + new Date(ask.since * 1000).toLocaleTimeString()}));
        for (const [label, allow] of [["Allow", true], ["Deny", false]]) {
          const button = document.createElement("button");
          button.textContent = label;
          if (allow) button.className = "primary";
          button.title = allow ? "Allow it and add this device to " + name + "'s devices" : "Refuse this sign-in";
          button.onclick = async () => {
            try { await api("/api/admin/sign-ins/" + ask.id, "PUT", {allow}); await refreshUsers(true); }
            catch (err) { message("userMsg", err.message, true); await refreshUsers(true); }
          };
          line.append(button);
        }
        devicesCell.append(line);
      }
    }
    // Connected: the website and the extension, green when connected and red when not.
    const live = row.insertCell();
    live.append(icon("globe", user.website, "Website"),
      icon("puzzle", user.extension !== "offline", "Extension", user.extension === "listening" ? "listening to a call" : ""));
    // Start support and new devices: at once after the password (Automatic), or also waiting for the administrator.
    const support = row.insertCell();
    support.className = "support";
    if (user.admin) support.textContent = "Automatic";
    else {
      const choice = document.createElement("select");
      choice.setAttribute("aria-label", "Start support for " + name);
      choice.title = "After the password, Start support and sign-ins from new devices go ahead at once or wait for you to allow them";
      for (const [value, label] of [["auto", "Automatic"], ["approval", "Admin approval"]])
        choice.append(new Option(label, value, false, (value === "approval") === !!user.support_approval));
      choice.onchange = async () => {
        try { await api("/api/admin/users/" + user.id, "PUT", {support_approval: choice.value === "approval"}); }
        catch (err) { message("userMsg", err.message, true); }
        choice.blur(); await refreshUsers(true);
      };
      support.append(choice);
    }
    for (const ask of user.support_asks || []) {
      const line = document.createElement("div");
      line.className = "signin supportask";
      line.append(Object.assign(document.createElement("span"), {
        textContent: "Wants to start support · " + new Date(ask.since * 1000).toLocaleTimeString()}));
      for (const [label, allow] of [["Allow", true], ["Deny", false]]) {
        const button = document.createElement("button");
        button.textContent = label;
        if (allow) button.className = "primary";
        button.title = allow ? "Let " + name + " start support now" : "Refuse this Start support";
        button.onclick = async () => {
          try { await api("/api/admin/support-asks/" + ask.id, "PUT", {allow}); }
          catch (err) { message("userMsg", err.message, true); }
          await refreshUsers(true);
        };
        line.append(button);
      }
      support.append(line);
    }
    // Extensions: the builds of this account. Every download is a new build, and they all work at once.
    const buildsCell = row.insertCell();
    const builds = document.createElement("div");
    builds.className = "builds";
    const count = user.builds ?? 0;
    builds.append(Object.assign(document.createElement("span"), {className: count ? "" : "fixed",
      textContent: count === 0 ? "None" : count === 1 ? "1 build" : count + " builds"}));
    if (count) {
      const revoke = document.createElement("button");
      revoke.textContent = "Revoke"; revoke.className = "danger";
      revoke.title = "Stop every extension build of " + name + ", for a lost or shared build";
      revoke.onclick = async () => {
        if (!confirm("Revoke " + (count === 1 ? "the extension build" : "all " + count + " extension builds") + " of " + name
          + "? They stop working at once. " + (isOperator ? "Use Rotate build to send a new one." : name + " can download a new one from the website."))) return;
        try { await api("/api/admin/users/" + user.id + "/builds", "DELETE"); message("userMsg", "Revoked the extension builds of " + name + "."); }
        catch (err) { message("userMsg", err.message, true); }
        await refreshUsers(true);
      };
      builds.append(revoke);
    }
    buildsCell.append(builds);
    const controls = row.insertCell();
    controls.className = "controls";
    // Awaiting approval: approve or decline. Approved or declined: Cancel undoes that, and the account
    // awaits approval again (an approved one is signed out at once).
    // Operators are approved when created and are removed with Delete, not approved or declined.
    const actions = user.admin || isOperator ? [] : user.status === "pending" ? [["Approve", "approved"], ["Decline", "declined"]]
      : [["Cancel", "pending", user.status === "approved" ? "Cancel the approval: " + name + " is signed out and awaits approval again"
        : "Cancel the decline: " + name + " awaits approval again"]];
    for (const [label, status, title] of actions) {
      const button = document.createElement("button");
      button.textContent = label;
      if (status === "approved") button.className = "primary";
      if (title) button.title = title;
      button.onclick = async () => {
        if (user.status === "approved" && status === "pending"
            && !confirm("Take back the approval of " + name + "? It is signed out and awaits approval again.")) return;
        if (user.status === "approved" && status === "declined"
            && !confirm("Decline " + name + "? It is signed out and cannot start support again.")) return;
        try { await api("/api/admin/users/" + user.id, "PUT", {status}); await refreshUsers(true); }
        catch (err) { message("userMsg", err.message, true); }
      };
      controls.append(button);
    }
    // Work inside this account: its Questions & answers open in a dialog.
    const view = document.createElement("button");
    view.textContent = "View";
    view.title = "Open " + name + "'s questions & answers in a dialog, and act as them";
    view.onclick = () => enterView(user);
    controls.append(view);
    // Reset an account's password (for an operator, the one asked at Start support). Not your own: Change password
    // in the top bar does that, with the current one.
    if (!isMe) {
      const reset = document.createElement("button");
      reset.textContent = "Reset password";
      reset.title = "Set a new password for " + user.username + " (they are signed out)";
      reset.onclick = async () => {
        const pw = prompt("New password for " + user.username + ". They are signed out and must use it next time.");
        if (pw == null) return;
        try { await api("/api/admin/users/" + user.id, "PUT", {password: pw}); message("userMsg", "Password reset for " + user.username + "."); }
        catch (err) { message("userMsg", err.message, true); }
      };
      controls.append(reset);
    }
    // Replace an operator's build: a fresh stamped zip downloads, the old one stops working and they are signed out.
    if (isOperator) {
      const rotate = document.createElement("button");
      rotate.textContent = "Rotate build";
      rotate.title = "New build for " + name + ": the current one stops working";
      rotate.onclick = async () => {
        if (!confirm("Rotate the build for " + name + "? The current build stops working and you must install the new one.")) return;
        rotate.disabled = true;
        try {
          await operatorBuild("/api/admin/operators/" + user.id + "/rotate");
          message("userMsg", "Rotated the build for " + name + ". The new build is downloading.");
          await refreshUsers(true);
        } catch (err) { message("userMsg", err.message, true); }
        finally { rotate.disabled = false; }
      };
      controls.append(rotate);
    }
    // Remove any account except the administrator's, with its sessions and everything stored for it: an operator,
    // a human account, or a row left from the removed device sign-in.
    if (!user.admin) {
      const del = document.createElement("button");
      del.textContent = "Delete";
      del.className = "danger";
      del.title = "Remove " + name + " with everything stored for it";
      del.onclick = async () => {
        if (!confirm("Delete " + name + "? " + (isOperator ? "They are signed out, and their questions and answers are deleted. Their build stops working."
          : "It is signed out, and its questions, answers and learned material are deleted."))) return;
        try {
          await api("/api/admin/users/" + user.id, "DELETE");
          if (actAs === user.id) exitView();
          await refreshUsers(true);
        } catch (err) { message("userMsg", err.message, true); }
      };
      controls.append(del);
    }
    return row;
  });
  $("users").replaceChildren(...rows);
  // The Accounts tab counts what waits for an answer: accounts to approve, new computers, Start support.
  const waiting = users.reduce((n, u) => n + (u.sign_ins || []).length + (u.support_asks || []).length + (u.status === "pending" ? 1 : 0), 0);
  $("waiting").hidden = !waiting;
  $("waiting").textContent = waiting;
  $("waiting").setAttribute("aria-label", waiting + " waiting for you");
  $("waiting").title = waiting + " waiting for you: accounts to approve, sign-ins from new computers, Start support";
  document.title = (waiting ? "(" + waiting + ") " : "") + "Video Chat Assistant";
}
(async () => {
  try { me = await api("/api/me"); } catch { $("auth").hidden = false; return; }
  $("identity").hidden = $("workspace").hidden = false;
  $("who").textContent = me.username;
  $("downloadMine").hidden = !!me.operator;   // An operator's build comes from the administrator.
  $("sentences").value = String(me.sentences ?? 3);
  $("effort").value = me.effort ?? "low";
  minimizers();
  connect();
  refreshLessons().catch(() => {
    // A service started before learning existed has no /api/knowledge until it restarts.
    learningAvailable = false;
    message("learnMsg", "Restart the service to turn on learning.", true);
  });
  api("/api/models/llm").then(r => showLearnModels(r.models)).catch(() => showLearnModels([]));
  api("/api/downloads").then(d => {
    const size = n => n < 1e6 ? Math.max(1, Math.round(n / 1e3)) + " KB" : Math.round(n / 1e6) + " MB";
    if (d.windows) {  // Download for Windows, in every account's top bar.
      const how = d.windows.built
        ? "A standalone app. Unzip it on Windows and run VideoChatAssistant.exe. No Python needed."
        : "Unzip it on Windows, run install.bat, then start.bat. Needs Python 3.10 to 3.13 from python.org.";
      $("downloadWindows").hidden = false;
      $("downloadWindows").title = "The Windows app · " + size(d.windows.bytes) + ". " + how;
      message("windowsMsg", "Every account downloads it with Download for Windows at the top of the page. " + how);
    }
  }).catch(() => {});
  $("changePassword").hidden = !!me.operator;   // An operator's password is set by the administrator.
  $("pages").hidden = !me.admin;
  showPage(location.hash.slice(1));
  if (me.admin) {   // Only administrators manage models and see other users.
    $("models").hidden = $("admin").hidden = $("service").hidden = $("windows").hidden = false;
    modelSettings().catch(err => message("modelMsg", err.message, true));
    listModels().catch(err => message("modelMsg", err.message, true));
    const refresh = () => refreshUsers().catch(err => message("userMsg", err.message, true));
    refresh(); setInterval(refresh, 3000);
  }
})();
