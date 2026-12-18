// Chrome owns the Q&A session. The native companion only renders the panel and forwards its controls.
const WINDOW_SETTINGS = ["opacity", "windowSplit", "windowRail", "theme", "method", "textSize", "spacing", "hideConversation", "autoFit", "questionSize", "captureArea"];
let desktopPort;
let openingPopout;

function sendDesktop(message) {
  if (!desktopPort) return false;
  try {
    desktopPort.postMessage(message);
    return true;
  } catch {
    // The user can close the window while a setting or answer is in flight.
    desktopPort = null;
    return false;
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !desktopPort) return;
  const settings = {};
  for (const key of WINDOW_SETTINGS) {
    if (changes[key]) settings[key] = changes[key].newValue ?? null;
  }
  if (Object.keys(settings).length) sendDesktop({ type: "settings", settings });
});

async function desktopCommand(cmd) {
  if (["type", "type-stop", "draft"].includes(cmd?.type) ||
      (cmd?.type === "offscreen" && ["sync", "ask", "insert", "new", "generate", "clear", "sentences", "attach-part", "detach", "capture", "cases", "case", "open-case"].includes(cmd.cmd?.type))) {
    return backgroundCommand(cmd);
  }
  return { error: "Unknown window command" };
}

async function connectDesktop() {
  const port = chrome.runtime.connectNative("com.video_chat_assistant.window");
  return new Promise(resolve => {
    const timer = setTimeout(() => { port.disconnect(); resolve(false); }, 15000);
    port.onDisconnect.addListener(() => {
      // Chrome reports a missing or unregistered helper here.
      void chrome.runtime.lastError;
      clearTimeout(timer);
      if (desktopPort === port) desktopPort = null;
      resolve(false);
    });
    port.onMessage.addListener(async msg => {
      if (msg.type === "ready") {
        const settings = await chrome.storage.local.get([...WINDOW_SETTINGS, "windowOpacity"]);
        settings.opacity ??= settings.windowOpacity ?? 0.85;
        delete settings.windowOpacity;
        try { port.postMessage({ type: "init", settings }); } catch { return; }
        clearTimeout(timer);
        desktopPort = port;
        resolve(true);
      } else if (port === desktopPort && msg.type === "command") {
        const result = await desktopCommand(msg.cmd).catch(err => ({ error: err.message }));
        if (port === desktopPort) sendDesktop({ type: "reply", id: msg.id, result: result ?? null });
      } else if (port === desktopPort && msg.type === "change") {
        const settings = Object.fromEntries(WINDOW_SETTINGS.filter(k => Object.hasOwn(msg.settings ?? {}, k))
          .map(k => [k, msg.settings[k]]));
        await chrome.storage.local.set(settings);
      }
    });
  });
}

async function showPopout() {
  if (sendDesktop({ type: "focus" })) return;
  const fallback = (await chrome.storage.session.get("panelWindowId")).panelWindowId;
  if (await connectDesktop().catch(() => false)) {
    if (fallback != null) await chrome.windows.remove(fallback).catch(() => {});
    return;
  }
  // Preserve the browser panel when the desktop helper is unavailable. It includes setup instructions.
  if (fallback != null) {
    try { await chrome.windows.update(fallback, { focused: true }); return; } catch { /* closed */ }
  }
  const w = await chrome.windows.create({ url: "panel.html", type: "popup", width: 900, height: 420 });
  await chrome.storage.session.set({ panelWindowId: w.id });
}

function openPopout() {
  openingPopout ??= showPopout().finally(() => { openingPopout = null; });
  return openingPopout;
}
