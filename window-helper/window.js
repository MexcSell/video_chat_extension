/* The Q&A panel runs locally. Chrome owns the account, settings and connection to the service. */
new QWebChannel(qt.webChannelTransport, channel => {
  const desktop = channel.objects.desktop;
  const send = message => desktop.send(JSON.stringify(message));
  const pending = new Map();
  let panel, nextId = 0;

  function command(cmd) {
    const id = ++nextId;
    return new Promise(resolve => {
      pending.set(id, resolve);
      send({ type: "command", id, cmd });
    });
  }
  const offscreen = cmd => command({ type: "offscreen", cmd });

  function mount(settings) {
    panel = VCPanel.create({
      root: document.querySelector("#panel").attachShadow({ mode: "open" }),
      mode: "window", transparentWindow: true,
      opacity: settings.opacity ?? 0.85, split: settings.windowSplit, rail: settings.windowRail, theme: settings.theme,
      method: settings.method ?? 2, textSize: settings.textSize,
      spacing: settings.spacing, hideConversation: settings.hideConversation,
      autoFit: settings.autoFit, questionSize: settings.questionSize, captureArea: settings.captureArea,
      onChange: ({ split, rail, ...changed }) => {
        if (split != null) changed.windowSplit = split;
        if (rail != null) changed.windowRail = rail;
        send({ type: "change", settings: changed });
      },
      onType: text => command(text == null ? { type: "type-stop" } : { type: "type", text }),
      onDraft: text => command({ type: "draft", text }),
      onAsk: (text, case_id, attachments) => offscreen({ type: "ask", case_id, text, attachments }),
      // Files in the question box and Capture-…: Chrome's extension uploads them (in pieces: the port to Chrome takes
      // 1 MB a message) and captures this computer.
      onAttach: file => VCPanel.sendInParts(file, part => offscreen({ type: "attach-part", ...part })),
      onDetach: id => offscreen({ type: "detach", id }),
      onCapture: (kind, action, run, area) => offscreen({ type: "capture", kind, action, run, area }),
      onInsert: (text, case_id) => offscreen({ type: "insert", case_id, text }),
      onNew: () => offscreen({ type: "new" }),
      onCases: () => offscreen({ type: "cases" }),
      onCase: id => offscreen({ type: "case", id }),
      onOpenCase: id => offscreen({ type: "open-case", id }),
      onGenerate: case_id => offscreen({ type: "generate", case_id }),
      onClear: case_id => offscreen({ type: "clear", case_id }),
      onSentences: sentences => offscreen({ type: "sentences", sentences }),
      beginMove: () => desktop.move(),
      onClose: () => desktop.close(),
    });
    for (const direction of ["n", "s", "e", "w", "ne", "nw", "se", "sw"]) {
      const edge = document.createElement("div");
      edge.className = "h " + direction;
      edge.onpointerdown = event => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        desktop.resize(direction);
      };
      panel.el.append(edge);
    }
    desktop.focus();
    offscreen({ type: "sync" });
  }

  desktop.message.connect(raw => {
    const message = JSON.parse(raw);
    const settings = message.settings || {};
    switch (message.type) {
      case "init":
        if (!panel) mount(settings);
        break;
      case "settings":
        if (!panel) break;
        if ("opacity" in settings) panel.setOpacity(settings.opacity ?? 0.85);
        if ("theme" in settings) panel.setTheme(settings.theme);
        if ("method" in settings) panel.setMethod(settings.method ?? 2);
        if ("textSize" in settings) panel.setTextSize(settings.textSize);
        if ("windowSplit" in settings) panel.setSplit(settings.windowSplit);
        if ("windowRail" in settings) panel.setRail(settings.windowRail);
        if ("spacing" in settings) panel.setSpacing(settings.spacing);
        if ("hideConversation" in settings) panel.setHistoryHidden(!!settings.hideConversation);
        if ("autoFit" in settings) panel.setAutoFit(settings.autoFit);
        if ("questionSize" in settings) panel.setQuestionSize(settings.questionSize);
        if ("captureArea" in settings) panel.setCaptureArea(settings.captureArea);
        break;
      case "focus":
        if (panel) desktop.focus();
        break;
      case "event":
        panel?.handle(message.ev);
        break;
      case "reply":
        pending.get(message.id)?.(message.result);
        pending.delete(message.id);
        break;
    }
  });
  send({ type: "ready" });
});
