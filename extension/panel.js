// Pop-out window: same panel, in its own Chrome window you can drag outside the browser.
(async () => {
  const s = await chrome.storage.local.get(["windowOpacity", "windowSplit", "theme", "method", "textSize"]);
  const toBg = (msg) => chrome.runtime.sendMessage({ to: "bg", ...msg });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const panel = VCPanel.create({
    root: host.attachShadow({ mode: "open" }), mode: "window",
    opacity: s.windowOpacity ?? 1, split: s.windowSplit, theme: s.theme, method: s.method ?? 2, textSize: s.textSize,   // Its own transparency, apart from the overlay's.
    onChange: (p) => chrome.storage.local.set({ ...(p.split && { windowSplit: p.split }), ...(p.theme && { theme: p.theme }),
      ...(p.method && { method: p.method }), ...(p.textSize && { textSize: p.textSize }), ...(p.opacity != null && { windowOpacity: p.opacity }) }),
    // Types into the last text box used on a page, in the browser window behind this one.
    onType: text => toBg(text == null ? { type: "type-stop" } : { type: "type", text }),
    onDraft: text => toBg({ type: "draft", text }),
    onClear: case_id => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "clear", case_id } }),
    onGenerate: case_id => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "generate", case_id } }),
    onAsk: (text, case_id) => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "ask", text, case_id } }),
    onSentences: sentences => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "sentences", sentences } }),
    // moving the OS window: dragging anywhere in the panel repositions it
    beginMove: async () => {
      const w = await chrome.windows.getCurrent();
      return (dx, dy) => chrome.windows.update(w.id, { left: w.left + dx, top: w.top + dy });
    },
  });
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.to === "ui" && msg.ev && msg.ev.type !== "ext-status") panel.handle(msg.ev);
  });
  chrome.storage.onChanged.addListener((c) => {
    if (c.windowOpacity) panel.setOpacity(c.windowOpacity.newValue);
    if (c.theme) panel.setTheme(c.theme.newValue);
    if (c.method) panel.setMethod(c.method.newValue ?? 2);
    if (c.textSize) panel.setTextSize(c.textSize.newValue);
  });
  chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "sync" } }).catch(() => {});
})();
