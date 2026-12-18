// The browser pop-out also provides the installation command for the native desktop window.
(async () => {
  const { os } = await chrome.runtime.getPlatformInfo();
  document.getElementById("install").textContent = (os === "win" ? "py -3" : "python3") + " install.py " + chrome.runtime.id;
  const s = await chrome.storage.local.get(["opacity", "windowOpacity", "windowSplit", "windowRail", "theme", "method", "textSize", "spacing", "hideConversation", "autoFit", "questionSize", "captureArea"]);
  const toBg = (msg) => chrome.runtime.sendMessage({ to: "bg", ...msg });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const panel = VCPanel.create({
    root: host.attachShadow({ mode: "open" }), mode: "window",
    opacity: s.opacity ?? s.windowOpacity ?? 0.85, split: s.windowSplit, rail: s.windowRail, theme: s.theme, method: s.method ?? 2, textSize: s.textSize,
    spacing: s.spacing, hideConversation: s.hideConversation, autoFit: s.autoFit, questionSize: s.questionSize, captureArea: s.captureArea,
    onChange: (p) => chrome.storage.local.set({ ...(p.split && { windowSplit: p.split }), ...(p.rail && { windowRail: p.rail }), ...(p.theme && { theme: p.theme }),
      ...(p.method && { method: p.method }), ...(p.textSize && { textSize: p.textSize }), ...(p.opacity != null && { opacity: p.opacity }),
      ...(p.spacing != null && { spacing: p.spacing }), ...(p.hideConversation != null && { hideConversation: p.hideConversation }),
      ...(p.autoFit != null && { autoFit: p.autoFit }), ...(p.questionSize && { questionSize: p.questionSize }),
      ...(p.captureArea && { captureArea: p.captureArea }), }),
    // Types into the last text box used on a page, in the browser window behind this one.
    onType: text => toBg(text == null ? { type: "type-stop" } : { type: "type", text }),
    onDraft: text => toBg({ type: "draft", text }),
    onClear: case_id => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "clear", case_id } }),
    onGenerate: case_id => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "generate", case_id } }),
    onAsk: (text, case_id, attachments) => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "ask", text, case_id, attachments } }),
    // Files in the question box and Capture-…: the extension uploads them and captures this computer.
    onAttach: file => VCPanel.sendInParts(file, part => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "attach-part", ...part } })),
    onDetach: id => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "detach", id } }).catch(() => {}),
    onCapture: (kind, action, run, area) => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "capture", kind, action, run, area } }),
    onInsert: (text, case_id) => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "insert", text, case_id } }),
    onNew: () => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "new" } }),
    onCases: () => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "cases" } }),
    onCase: id => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "case", id } }),
    onOpenCase: id => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "open-case", id } }),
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
    if (c.opacity) panel.setOpacity(c.opacity.newValue ?? 0.85);
    if (c.windowSplit) panel.setSplit(c.windowSplit.newValue);
    if (c.windowRail) panel.setRail(c.windowRail.newValue);
    if (c.theme) panel.setTheme(c.theme.newValue);
    if (c.method) panel.setMethod(c.method.newValue ?? 2);
    if (c.textSize) panel.setTextSize(c.textSize.newValue);
    if (c.spacing) panel.setSpacing(c.spacing.newValue);
    if (c.hideConversation) panel.setHistoryHidden(!!c.hideConversation.newValue);
    if (c.autoFit) panel.setAutoFit(c.autoFit.newValue);
    if (c.questionSize) panel.setQuestionSize(c.questionSize.newValue);
    if (c.captureArea) panel.setCaptureArea(c.captureArea.newValue);
  });
  chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "sync" } }).catch(() => {});
})();
