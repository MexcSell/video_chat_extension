// Injects the see-through overlay panel into the page (inside a shadow root).
(() => {
  // Once per page. A copy left from before the extension was updated no longer works: replace it.
  if (window.__vcAssistant?.alive?.()) return;
  window.__vcAssistant = { alive: () => { try { return !!chrome.runtime?.id; } catch { return false; } } };

  let host = null, panel = null;
  const store = {
    get: (k) => chrome.storage.local.get(k).catch(() => ({})),
    set: (o) => chrome.storage.local.set(o).catch(() => {}),
  };
  const toBg = (msg) => chrome.runtime.sendMessage({ to: "bg", ...msg }).catch(() => {});

  async function show() {
    if (host) return;
    const s = await store.get(["opacity", "windowOpacity", "overlayRect", "overlaySplit", "overlayRail", "theme", "method", "textSize", "spacing", "hideConversation", "autoFit", "questionSize", "captureArea"]);
    host = document.createElement("div");
    host.style.cssText = "all:initial;position:fixed;z-index:2147483647;top:0;left:0;width:0;height:0";
    document.documentElement.appendChild(host);
    window.__vcaHost = host;   // typer.js: the overlay is not a text box of the page.
    const root = host.attachShadow({ mode: "closed" });
    panel = VCPanel.create({
      root, mode: "overlay",
      opacity: s.opacity ?? s.windowOpacity ?? 0.85, rect: s.overlayRect, split: s.overlaySplit, rail: s.overlayRail, theme: s.theme, method: s.method ?? 2, textSize: s.textSize,
      spacing: s.spacing, hideConversation: s.hideConversation, autoFit: s.autoFit, questionSize: s.questionSize, captureArea: s.captureArea,
      onChange: (p) => store.set({ ...(p.rect && { overlayRect: p.rect }), ...(p.split && { overlaySplit: p.split }), ...(p.rail && { overlayRail: p.rail }),
        ...(p.theme && { theme: p.theme }), ...(p.method && { method: p.method }), ...(p.textSize && { textSize: p.textSize }), ...(p.opacity != null && { opacity: p.opacity }),
        ...(p.spacing != null && { spacing: p.spacing }), ...(p.hideConversation != null && { hideConversation: p.hideConversation }),
        ...(p.autoFit != null && { autoFit: p.autoFit }), ...(p.questionSize && { questionSize: p.questionSize }),
        ...(p.captureArea && { captureArea: p.captureArea }), }),
      onClose: hide,
      onPopout: () => toBg({ type: "popout" }),
      onClear: case_id => toBg({ type: "offscreen", cmd: { type: "clear", case_id } }),
      onGenerate: case_id => toBg({ type: "offscreen", cmd: { type: "generate", case_id } }),
      onAsk: (text, case_id, attachments) => toBg({ type: "offscreen", cmd: { type: "ask", text, case_id, attachments } }),
      // Files in the question box and Capture-…: the extension uploads them and captures this computer.
      onAttach: file => VCPanel.sendInParts(file, part => toBg({ type: "offscreen", cmd: { type: "attach-part", ...part } })),
      onDetach: id => toBg({ type: "offscreen", cmd: { type: "detach", id } }),
      onCapture: (kind, action, run, area) => toBg({ type: "offscreen", cmd: { type: "capture", kind, action, run, area } }),
      onInsert: (text, case_id) => toBg({ type: "offscreen", cmd: { type: "insert", text, case_id } }),
      onNew: () => toBg({ type: "offscreen", cmd: { type: "new" } }),
      onCases: () => toBg({ type: "offscreen", cmd: { type: "cases" } }),
      onCase: id => toBg({ type: "offscreen", cmd: { type: "case", id } }),
      onOpenCase: id => toBg({ type: "offscreen", cmd: { type: "open-case", id } }),
      onSentences: sentences => toBg({ type: "offscreen", cmd: { type: "sentences", sentences } }),
      onType: text => toBg(text == null ? { type: "type-stop" } : { type: "type", text }),
      onDraft: text => toBg({ type: "draft", text }),
    });
    // For typer.js (and tests), in this extension's own world only; the page cannot see it.
    window.__vcaOverlay = { generate: () => panel?.generate(), typeNow: () => panel?.typeNow(), status: t => panel?.status(t, true), panel: () => panel };
    await toBg({ type: "overlay-open" });   // registers this tab and asks for the current Q&A list
  }

  function hide() {
    panel?.destroy(); host?.remove(); panel = host = null;
    window.__vcaOverlay = window.__vcaHost = null;
    toBg({ type: "overlay-close" });
  }

  chrome.runtime.onMessage.addListener((msg, _s, reply) => {
    if (msg.to !== "content") return;
    if (msg.ev) panel?.handle(msg.ev);
    else if (msg.type === "overlay") {
      const want = msg.show === undefined ? !host : msg.show;
      (want ? show() : Promise.resolve(hide())).then(() => reply({ shown: !!host }));
      return true;
    } else if (msg.type === "overlay-state") reply({ shown: !!host });
  });

  chrome.storage.onChanged.addListener((ch) => {
    if (ch.opacity && panel) panel.setOpacity(ch.opacity.newValue ?? 0.85);
    if (ch.theme && panel) panel.setTheme(ch.theme.newValue);
    if (ch.method && panel) panel.setMethod(ch.method.newValue ?? 2);
    if (ch.textSize && panel) panel.setTextSize(ch.textSize.newValue);
    if (ch.spacing && panel) panel.setSpacing(ch.spacing.newValue);
    if (ch.hideConversation && panel) panel.setHistoryHidden(!!ch.hideConversation.newValue);
    if (ch.autoFit && panel) panel.setAutoFit(ch.autoFit.newValue);
    if (ch.questionSize && panel) panel.setQuestionSize(ch.questionSize.newValue);
    if (ch.captureArea && panel) panel.setCaptureArea(ch.captureArea.newValue);
  });
})();
