// Service worker: owns the offscreen document and relays server events to overlay tabs.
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

// Typing: the tab and frame of the last text box used on a page, and the question box's text for F8.
const session = {
  get: async (k) => (await chrome.storage.session.get(k))[k],
  set: (k, v) => chrome.storage.session.set({ [k]: v }),
};

const RETRIES = 5, RETRY_MS = 300;   // A page that does not answer (still loading): try again, then give up.

// Where to type: where the focus is on the page, as a keyboard types. F8 pressed on a page types in
// that frame. The overlay types in its own tab; the pop-out and the service's window in the page
// that last had the focus, or else the page in front.
async function typingTarget(msg, sender) {
  if (msg.here && sender.tab) return { tab: sender.tab.id, frame: sender.frameId };
  const page = url => /^(https?|file):/.test(url || "");
  if (sender.tab && page(sender.url)) {   // The overlay, on its page: the frame last in focus, or the page.
    const own = (await session.get("typingFrames") || {})[sender.tab.id];
    return { tab: sender.tab.id, frame: own ?? 0 };
  }
  const last = await session.get("typingTarget");
  if (last) return last;
  // Nothing recorded yet: the web page in front (the tab URL is known only for pages, not extension pages).
  const win = await chrome.windows.getLastFocused({ windowTypes: ["normal"], populate: true }).catch(() => null);
  const tab = win?.tabs?.find(t => t.active && page(t.url))
    || (await chrome.tabs.query({ active: true, windowType: "normal" })).find(t => page(t.url));
  return tab ? { tab: tab.id, frame: 0 } : null;
}

async function typeText(msg, sender) {
  const asked = (msg.text ?? await session.get("askDraft") ?? "").trim();
  // The same text again after a run stopped: go on from where it stopped.
  const resume = await session.get("typingResume");
  const from = resume && resume.text === asked ? resume : { rest: asked, erase: 0 };
  // The page answers at once and reports the end of the run later ("typed"), so a long text never
  // keeps this worker waiting.
  const run = msg.run || crypto.randomUUID();
  const runs = await session.get("typingRuns") || {};
  runs[run] = { tab: sender.tab?.id ?? null, text: asked };   // Who to tell when it ends, and what it was.
  await session.set("typingRuns", runs);
  let problem = "There is no page to type into. Click into the page, then press Typing again.";
  const injected = new Set();
  let topFrame = false;
  for (let i = 0; i <= RETRIES; i++) {
    if (i) await new Promise(resolve => setTimeout(resolve, RETRY_MS));
    let target = await typingTarget(msg, sender);
    if (!target) continue;
    if (topFrame) target = { ...target, frame: 0 };   // The frame it was in is gone: the page itself.
    try {
      // A tab in the background runs its timers slowly, so the typing would crawl. Bring it to the front.
      const tab = await chrome.tabs.get(target.tab);
      if (!tab.active) await chrome.tabs.update(target.tab, { active: true });
    } catch { problem = "That page is closed. Click into the page to type into, then press Typing again."; continue; }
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
  if (value !== signedIn) { signedIn = value; chrome.storage.local.set({ signedIn: value }); }
}
chrome.runtime.onStartup.addListener(() => setSignedIn(false));
chrome.runtime.onInstalled.addListener(() => setSignedIn(false));

let popout = null;
async function openPopout() {
  if (popout != null) {
    try { await chrome.windows.update(popout, { focused: true }); return; } catch { popout = null; }
  }
  const w = await chrome.windows.create({ url: "panel.html", type: "popup", width: 900, height: 420 });
  popout = w.id;
}
chrome.windows.onRemoved.addListener((id) => { if (id === popout) popout = null; });
chrome.tabs.onRemoved.addListener(async (id) => {
  const frames = await session.get("typingFrames");
  if (frames?.[id] != null) { delete frames[id]; await session.set("typingFrames", frames); }
  const l = await overlayTabs();
  if (l.includes(id)) await setOverlayTabs(l.filter(t => t !== id));
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  // server events coming from the offscreen document -> overlays in page tabs
  if (msg.to === "ui" && !sender.tab) {
    if (msg.ev?.type === "ext-status") setSignedIn(!!msg.ev.signedIn);
    // The typing speed the administrator set, in keys per second (0: all at once). It comes with the
    // server's state and when it changes.
    if (Number.isInteger(msg.ev?.cps)) session.set("typingSpeed", msg.ev.cps);
    if (msg.ev && msg.ev.type !== "ext-status") {
      overlayTabs().then(list => list.forEach(id =>
        chrome.tabs.sendMessage(id, { to: "content", ev: msg.ev }).catch(async () => {
          await setOverlayTabs((await overlayTabs()).filter(t => t !== id));
        })));
    }
    return;
  }
  if (msg.to !== "bg") return;
  (async () => {
    switch (msg.type) {
      case "offscreen": // forward a command to the offscreen doc, creating it if needed
        await ensureOffscreen();
        reply(await toOffscreen(msg.cmd));
        break;
      case "overlay-open": {
        const id = sender.tab?.id;
        if (id != null) {
          const l = await overlayTabs();
          if (!l.includes(id)) await setOverlayTabs([...l, id]);
        }
        try { await toOffscreen({ type: "sync" }); } catch {}
        reply({ ok: true });
        break;
      }
      case "overlay-close": {
        const id = sender.tab?.id;
        await setOverlayTabs((await overlayTabs()).filter(t => t !== id));
        reply({ ok: true });
        break;
      }
      case "popout": await openPopout(); reply({ ok: true }); break;
      case "typing-target":
        if (sender.tab) {
          const frames = await session.get("typingFrames") || {};
          frames[sender.tab.id] = sender.frameId;
          await chrome.storage.session.set({ typingTarget: { tab: sender.tab.id, frame: sender.frameId }, typingFrames: frames });
        }
        reply({ ok: true });
        break;
      case "draft": await session.set("askDraft", String(msg.text || "")); reply({ ok: true }); break;
      case "type": reply(await typeText(msg, sender)); break;
      case "typed": {   // A run ended. The pop-out, the offscreen document (for the service's window) and the overlay hear it.
        const runs = await session.get("typingRuns") || {};
        const { tab = null, text = "" } = runs[msg.run] || {};
        delete runs[msg.run];
        await session.set("typingRuns", runs);
        const r = msg.result || {};
        // Stopped part way: keep what is left, for the next press of Typing with the same text.
        const left = typeof r.rest === "string" && (r.rest || r.erase) ? { text, rest: r.rest, erase: r.erase || 0 } : null;
        await session.set("typingResume", r.ok ? null : left || (await session.get("typingResume")));
        const ev = { type: "typing_done", run: msg.run,
          result: { ok: !!r.ok, stopped: !!r.stopped, ...(r.error && { error: r.error }), ...(left && { left: left.rest.length }) } };
        chrome.runtime.sendMessage({ to: "ui", ev }).catch(() => {});
        if (tab != null) chrome.tabs.sendMessage(tab, { to: "content", ev }).catch(() => {});
        reply({ ok: true });
        break;
      }
      case "type-stop": {   // Whichever page is typing stops.
        const tabs = Object.keys(await session.get("typingFrames") || {}).map(Number);
        await Promise.all(tabs.map(t => chrome.tabs.sendMessage(t, { to: "typer", type: "stop" }).catch(() => {})));
        reply({ ok: true });
        break;
      }
    }
  })().catch(err => reply({ok: false, error: err.message}));
  return true;
});
