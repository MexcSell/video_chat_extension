// Service worker: owns the offscreen document and relays server events to overlay tabs.
importScripts("desktop-window.js", "humantype.js", "device.js");

const OVERLAY_KEY = "overlayTabs";

async function ensureOffscreen() {
  const ctxs = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (ctxs.length) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["USER_MEDIA"],
    justification: "Capture the call tab's audio and keep the server connection open.",
  });
}

const toOffscreen = (msg) => chrome.runtime.sendMessage({ to: "offscreen", ...msg });

async function overlayTabs() {
  return (await chrome.storage.session.get(OVERLAY_KEY))[OVERLAY_KEY] || [];
}
async function setOverlayTabs(list) {
  await chrome.storage.session.set({ [OVERLAY_KEY]: list });
}

// Typing: per tab, the frame of the last text box used, and the question box's text for F8.
const session = {
  get: async (k) => (await chrome.storage.session.get(k))[k],
  set: (k, v) => chrome.storage.session.set({ [k]: v }),
};

const RETRIES = 5, RETRY_MS = 300;   // A page that does not answer (still loading): try again, then give up.

// Where to type: where the focus is on the page, as a keyboard types. F8 pressed on a page types in
// that frame. The overlay types in its own tab. The pop-out and the service's window (the website's
// Typing) type in the web page in front in this browser, in the box that has the focus there: move to
// another site and Typing goes there, not to a page used before.
async function typingTarget(msg, sender) {
  if (msg.here && sender.tab) return { tab: sender.tab.id, frame: sender.frameId };
  const page = url => /^(https?|file):/.test(url || "");
  const frames = await session.get("typingFrames") || {};   // Per tab: the frame last in focus.
  if (sender.tab && page(sender.url)) {   // The overlay, on its page: the frame last in focus, or the page.
    return { tab: sender.tab.id, frame: frames[sender.tab.id] ?? 0 };
  }
  // A web page, not the service's own console or Q&A window (when it is open in this browser too). The
  // tab URL is known only for pages, not extension pages.
  const service = (await chrome.storage.local.get("serverUrl")).serverUrl;
  const origin = url => { try { return new URL(url).origin; } catch { return null; } };
  const typable = t => page(t?.url) && !(service && origin(t.url) === origin(service));
  const at = tab => ({ tab: tab.id, frame: frames[tab.id] ?? 0 });
  // The tab in front of the window last used. When that is not such a page (the pop-out or the service's
  // window in a tab of its own), the page that was in front most recently.
  const win = await chrome.windows.getLastFocused({ windowTypes: ["normal"], populate: true }).catch(() => null);
  const front = win?.tabs?.find(t => t.active);
  if (typable(front)) return at(front);
  const [recent] = (await chrome.tabs.query({ windowType: "normal" })).filter(typable)
    .sort((a, b) => ((b.lastAccessed || 0) - (a.lastAccessed || 0)) || (b.active - a.active));
  return recent ? at(recent) : null;
}

async function typeText(msg, sender) {
  const asked = (msg.text ?? await session.get("askDraft") ?? "").trim();
  // The same text again, on the same page, after a run stopped there: go on from where it stopped.
  const resume = await session.get("typingResume");
  // Casual typing, when the administrator turned it on: written as people write in a chat (humantype.js).
  const text = await session.get("typingCasual") ? HumanType.casual(asked) : asked;
  // The page answers at once and reports the end of the run later ("typed"), so a long text never
  // keeps this worker waiting.
  const run = msg.run || crypto.randomUUID();
  const runs = await session.get("typingRuns") || {};
  runs[run] = { tab: sender.tab?.id ?? null, text: asked };   // Who to tell when it ends, and what it was.
  await session.set("typingRuns", runs);
  let problem = "There is no web page in front to type into. Open the page, click into its text box, then press Typing again.";
  const injected = new Set();
  let topFrame = false;
  for (let i = 0; i <= RETRIES; i++) {
    if (i) await new Promise(resolve => setTimeout(resolve, RETRY_MS));
    let target = await typingTarget(msg, sender);
    if (!target) continue;
    if (topFrame) target = { ...target, frame: 0 };   // The frame it was in is gone: the page itself.
    let tab;
    try {
      // A tab in the background runs its timers slowly, so the typing would crawl. Bring it to the front.
      tab = await chrome.tabs.get(target.tab);
      if (!tab.active) await chrome.tabs.update(target.tab, { active: true });
    } catch { problem = "That page is closed. Click into the page to type into, then press Typing again."; continue; }
    const from = resume && resume.text === asked && resume.tab === target.tab && resume.url === tab.url
      ? resume : { rest: text, erase: 0 };
    runs[run].target = target.tab;   // Where it types, for Stop.
    await session.set("typingRuns", runs);
    const cps = await session.get("typingSpeed") ?? 12;
    const reply = await chrome.tabs.sendMessage(target.tab, { to: "typer", type: "type", text: from.rest, erase: from.erase, run, cps },
      { frameId: target.frame }).catch(() => null);
    if (reply) return reply;
    // Nothing on the page types: it was open before the extension was installed or updated. Add the
    // typing to it now, and send again at once.
    if (!injected.has(target.tab)) {
      injected.add(target.tab);
      const added = await chrome.scripting.executeScript({ target: { tabId: target.tab, allFrames: true },
        files: ["humantype.js", "typer.js"] }).then(() => true, () => false);
      if (!added) return { error: "Chrome does not let extensions type on this page (such as chrome:// pages and the Web Store)." };
      i--;
      continue;
    }
    topFrame = true;
    problem = "The page did not answer. Reload it and try again.";
  }
  return { error: problem };
}

// Pages read this to know whether F8 and F9 are theirs or the extension's. The sign-in lives in the
// offscreen document's memory, so a new browser session starts signed out.
let signedIn = null;
function setSignedIn(value) {
  if (value !== signedIn) {
    signedIn = value;
    chrome.storage.local.set({ signedIn: value });
  }
}
// The offscreen document signs in with the account packaged in config.json when it loads, so creating it at
// startup and on install makes the session (and the ext-status that follows it) available
// whenever the browser runs.
chrome.runtime.onStartup.addListener(() => { setSignedIn(false); ensureOffscreen().catch(() => {}); });
chrome.runtime.onInstalled.addListener(() => { setSignedIn(false); ensureOffscreen().catch(() => {}); });

// A capture window closed, also while Chrome's choice was open (its page may not say so as it closes): the question
// box hears it at once. A result the window gave already is kept; the offscreen document ignores a second one.
chrome.windows.onRemoved.addListener(async (id) => {
  const open = await session.get("captureWindows");
  if (!open?.[id]) return;
  const run = open[id];
  delete open[id];
  await session.set("captureWindows", open);
  await toOffscreen({ type: "capture-result", run, result: { error: "The capture window was closed." } }).catch(() => {});
});

chrome.tabs.onRemoved.addListener(async (id) => {
  const frames = await session.get("typingFrames");
  if (frames?.[id] != null) { delete frames[id]; await session.set("typingFrames", frames); }
  const l = await overlayTabs();
  if (l.includes(id)) await setOverlayTabs(l.filter(t => t !== id));
});

// This computer's device ID: made once, kept in local storage, sent only to the service's sign-in.
// Callers at the same moment share one read, so a first run cannot make two different IDs.
let deviceRead = null;
function deviceId() {
  deviceRead = deviceRead || (async () => {
    const { deviceId: id } = await chrome.storage.local.get("deviceId");
    if (VcaDevice.valid(id)) return id;
    const fresh = VcaDevice.newId();
    await chrome.storage.local.set({ deviceId: fresh });
    return fresh;
  })().finally(() => { deviceRead = null; });
  return deviceRead;
}

// The service's origin, from the packaged config.json: known from install, before any sign-in has run.
async function serviceOrigin() {
  try { return new URL((await (await fetch(chrome.runtime.getURL("config.json"))).json()).serverUrl).origin; }
  catch { return ""; }
}

async function backgroundCommand(msg, sender = {}) {
  switch (msg.type) {
    case "device-id": return { id: await deviceId(), origin: await serviceOrigin() };
    case "adopt-device": {   // From site.js: the website on this computer already has an ID; use it.
      const origin = await serviceOrigin();
      let fromSite = false;
      try { fromSite = !!origin && new URL(sender.url).origin === origin; } catch {}
      if (!fromSite || !VcaDevice.valid(msg.id) || msg.id === await deviceId()) return { ok: false };
      await chrome.storage.local.set({ deviceId: msg.id });
      await ensureOffscreen();
      await toOffscreen({ type: "device-adopted" }).catch(() => {});
      return { ok: true };
    }
    case "offscreen": // forward a command to the offscreen doc, creating it if needed
      await ensureOffscreen();
      return toOffscreen(msg.cmd);
    case "overlay-open": {
      const id = sender.tab?.id;
      if (id != null) {
        const l = await overlayTabs();
        if (!l.includes(id)) await setOverlayTabs([...l, id]);
      }
      try { await toOffscreen({ type: "sync" }); } catch {}
      return { ok: true };
    }
    case "overlay-close": {
      const id = sender.tab?.id;
      await setOverlayTabs((await overlayTabs()).filter(t => t !== id));
      return { ok: true };
    }
    case "popout": await openPopout(); return { ok: true };
    case "capture-window": {   // Capture-…: a small window asks Chrome which screen to share, and captures it.
      if (sender.url !== chrome.runtime.getURL("offscreen.html")) return { error: "Not allowed" };
      const query = new URLSearchParams({ run: String(msg.run || ""), kind: String(msg.kind || ""), area: msg.area === "screen" ? "screen" : "window" });
      const win = await chrome.windows.create({ url: chrome.runtime.getURL("capture.html?" + query), type: "popup", width: 440, height: 200, focused: true });
      const open = await session.get("captureWindows") || {};   // window -> run, until the window closes
      open[win.id] = String(msg.run || "");
      await session.set("captureWindows", open);
      return { ok: true };
    }
    case "typing-target":
      if (sender.tab) {
        const frames = await session.get("typingFrames") || {};
        frames[sender.tab.id] = sender.frameId;
        await session.set("typingFrames", frames);
      }
      return { ok: true };
    case "draft": await session.set("askDraft", String(msg.text || "")); return { ok: true };
    case "type": return typeText(msg, sender);
    case "typed": {   // A run ended. The pop-out, the offscreen document (for the service's window) and the overlay hear it.
      const runs = await session.get("typingRuns") || {};
      const { tab = null, text = "" } = runs[msg.run] || {};
      delete runs[msg.run];
      await session.set("typingRuns", runs);
      const r = msg.result || {};
      // Stopped part way: keep what is left, for the next press of Typing with the same text.
      const left = typeof r.rest === "string" && (r.rest || r.erase)
        ? { text, rest: r.rest, erase: r.erase || 0, tab: sender.tab?.id ?? null, url: sender.tab?.url ?? null } : null;
      await session.set("typingResume", r.ok ? null : left || (await session.get("typingResume")));
      const ev = { type: "typing_done", run: msg.run,
        result: { ok: !!r.ok, stopped: !!r.stopped, ...(r.error && { error: r.error }), ...(left && { left: left.rest.length }) } };
      chrome.runtime.sendMessage({ to: "ui", ev }).catch(() => {});
      sendDesktop({ type: "event", ev });
      if (tab != null) chrome.tabs.sendMessage(tab, { to: "content", ev }).catch(() => {});
      return { ok: true };
    }
    case "type-stop": {   // Whichever page is typing stops.
      const runs = Object.values(await session.get("typingRuns") || {}).map(r => r.target).filter(t => t != null);
      const tabs = [...new Set([...Object.keys(await session.get("typingFrames") || {}).map(Number), ...runs])];
      await Promise.all(tabs.map(t => chrome.tabs.sendMessage(t, { to: "typer", type: "stop" }).catch(() => {})));
      return { ok: true };
    }
  }
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  // server events coming from the offscreen document -> overlays in page tabs
  if (msg.to === "ui" && !sender.tab) {
    if (msg.ev?.type === "ext-status") {
      // Typing reads the service's address from storage (to leave its own pages alone). The
      // popup used to save it; now it comes from the packaged config, via the offscreen document. Save it
      // before signing in.
      const saved = msg.ev.serverUrl ? chrome.storage.local.set({ serverUrl: msg.ev.serverUrl }).catch(() => {}) : Promise.resolve();
      saved.then(() => setSignedIn(!!msg.ev.signedIn));
    }
    // The typing speed the administrator set, in keys per second (0: all at once). It comes with the
    // server's state and when it changes.
    if (Number.isInteger(msg.ev?.cps)) session.set("typingSpeed", msg.ev.cps);
    // Casual typing on or off. It comes with the server's state and when it changes.
    if (typeof msg.ev?.casual === "boolean") session.set("typingCasual", msg.ev.casual);
    if (msg.ev && msg.ev.type !== "ext-status") {
      sendDesktop({ type: "event", ev: msg.ev });
      overlayTabs().then(list => list.forEach(id =>
        chrome.tabs.sendMessage(id, { to: "content", ev: msg.ev }).catch(async () => {
          await setOverlayTabs((await overlayTabs()).filter(t => t !== id));
        })));
    }
    return;
  }
  if (msg.to !== "bg") return;
  backgroundCommand(msg, sender).then(reply, err => reply({ ok: false, error: err.message }));
  return true;
});
