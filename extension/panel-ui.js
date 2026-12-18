/* Shared Questions & answers panel, with the face of the Windows program (windows/vca_qa.py). Used by: the in-page
 * overlay (content.js), the pop-out window (panel.html), the desktop window (window-helper), the server's own Q&A
 * window (/panel) and the website's Home page (console.js).
 *
 *   const p = VCPanel.create({ root, mode, rect, split, opacity, ... });   // mode: overlay | window | embedded
 *   p.handle(serverEvent)   // state | question | partial | draft | recording | answer_delta | answer_done | answer_error | typing_done
 *
 * Optional: theme ("dark" | "light"), method (2: the question and its answer with the conversation beside them; 1: a
 * list, side by side), textSize ({1: px, 2: px}, the text of each layout), spacing (px between the question, the
 * answer and the conversation's entries), hideConversation (historyHidden is the same), rail (the
 * conversation's width, % of the panel; the divider beside it sets it), autoFit (true unless false: the question view
 * has the room while the other person speaks and while the question waits, then one line once its answer comes), questionSize (% for the question above the line
 * between it and the answer, without autoFit or once the line is dragged), layoutChoice: false (always the question and
 * answer layout, with no Layout in Settings), and what the buttons do: onAsk(text,
 * case_id), onType(text) types the box's text like a person (F8; null stops), onInsert(text, case_id), onGenerate(case_id)
 * (F9), onNew(), onClear(case_id), onCases() lists the account's cases ({cases, recording, open, continues}, as GET
 * /api/cases) for the Video chat case picker, onCase(id) is one case's state (shown in this panel only), onOpenCase(id)
 * opens it for the whole account (every window shows it and the next Start support continues it; it may answer
 * {state} to show it here only), onSentences(n), onDraft(text) hears the box as it is typed, onAttach(file, name) puts
 * a picture, recording or video in the box ({id, kind, name}), onDetach(id) takes one out again, onCapture(kind, action,
 * run, area) captures the terminal's screen ("image") or records its sound ("audio") or screen ("video"), of one
 * program's window or an entire screen (area "window" or "screen", Settings > Capture; captureArea sets it): action "start",
 * then "stop" for a recording; it answers {attachment}, {recording: true, run}, {error}, or {pending: run} when the
 * answer comes later as a capture_done event. onAsk gets the ids of the files as a third argument. A button whose callback is
 * missing is not shown. onChange(patch) hears the settings changed in the panel. In "window" mode the panel listens for
 * F8 and F9 itself; on a page, typer.js does and calls p.typeNow() and p.generate().
 */
(function () {
  // The day of a conversation as YYYY-MM-DD, in local time. when: seconds since the epoch.
  function isoDay(when) {
    const d = new Date(when * 1000), pad = n => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  // A conversation as plain text: a heading line, then each question and its answer, in order.
  function conversationText({ caseId, when, turns }) {
    const lines = [`Case ${caseId ?? "—"} — ${isoDay(when)}`, ""];
    for (const t of turns) {
      const answer = (t.answer || "").trim() || (t.error ? `(no answer: ${t.error})` : "(no answer yet)");
      lines.push("Q: " + (t.question || "").trim(), "A: " + answer, "");
    }
    return lines.slice(0, -1).join("\n") + "\n";
  }
  const conversationFile = (caseId, when) => `conversation-${caseId ?? "new"}-${isoDay(when)}.txt`;

  const CSS = `
:host{all:initial}
*{box-sizing:border-box}
/* The face of the Windows program (windows/vca_qa.py), its colours included: a bar, the row with Transparency, Text
   size and Spacing, the question in view with its answer, the conversation on the right, and the question box. */
.panel{position:fixed;display:flex;flex-direction:column;overflow:hidden;container-type:inline-size;
  --bg:#1b222b;--rail-bg:#151c23;--ink:#edf1f3;--muted:#9fb0c0;--accent:#b2e887;--question:#8cc9c1;--code-bg:#273140;
  --edge:#33404c;--err:#ff8c8c;--entry:#10151b;--btn:#2a3542;--btn-hover:#3a4a5c;--on:#3b6fb6;--live:#e05d50;--ok:#4caf7d;
  --thumb:#5d6e80;--gap:12px;--rail:clamp(170px,28%,320px);--split:50%;
  color:var(--ink);background:transparent;border:1px solid rgba(255,255,255,calc(.18*var(--alpha,1)));border-radius:8px;
  font:13px/1.4 "Segoe UI",system-ui,-apple-system,Roboto,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,calc(.45*var(--alpha,1)));
  user-select:none;-webkit-user-select:none;cursor:move}
.panel.light{--bg:#f8faf8;--rail-bg:#eef3f1;--ink:#172821;--muted:#52645d;--accent:#276739;--question:#247166;--code-bg:#e4ebe6;
  --edge:#ccd8d1;--err:#ac3c32;--entry:#fff;--btn:#e2ede7;--btn-hover:#cfe0d6;--on:#2f6fde;--live:#c23b30;--ok:#206349;--thumb:#98aca1;
  border-color:rgba(20,30,45,calc(.2*var(--alpha,1)));box-shadow:0 8px 30px rgba(0,0,0,calc(.18*var(--alpha,1)))}
.panel.window{position:absolute;inset:0;border:0;border-radius:0;box-shadow:none}
.panel.embedded{position:relative;inset:auto;height:100%;border:0;border-radius:0;box-shadow:none;cursor:auto;
  user-select:text;-webkit-user-select:text}
/* Transparency is the whole window's, text included, as in the Windows program. */
.panel>*{opacity:var(--alpha,1)}
.panel.select{user-select:text;-webkit-user-select:text;cursor:auto}
.panel.seethru .bar,.panel.seethru .look,.panel.seethru .m2,.panel.seethru .scroll{text-shadow:0 1px 2px rgba(0,0,0,.9),0 0 6px rgba(0,0,0,.6)}
.panel.light.seethru .bar,.panel.light.seethru .look,.panel.light.seethru .m2,.panel.light.seethru .scroll{text-shadow:0 0 2px #fff,0 0 6px rgba(255,255,255,.9)}
.panel button{font:inherit;color:var(--ink);background:var(--btn);border:0;border-radius:3px;padding:4px 10px;margin:0;
  cursor:pointer;white-space:nowrap;line-height:1.3}
.panel button:hover:not(:disabled){background:var(--btn-hover)}
.panel button:disabled{opacity:.5;cursor:default}
.panel button[hidden]{display:none}
.panel button:focus-visible{outline:2px solid var(--on);outline-offset:1px}
/* The bar */
.bar{flex:none;display:flex;align-items:center;gap:8px;min-height:38px;padding:5px 8px;background:var(--rail-bg)}
.bar .dot{flex:none;width:10px;height:10px;margin-left:2px;border-radius:50%;background:#888}
.bar .dot.ok{background:var(--ok)}
.bar .dot.live{background:var(--live)}
.bar .state{flex:1;min-width:0;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bar .btns{flex:none;display:flex;gap:6px}
.bar .history-toggle{display:none}
.panel.method1 .bar [data-a="conv"]{display:none}
/* The case: which conversation is open, and what can be done with it. Delete case stands apart on the right. */
.cases{flex:none;display:flex;align-items:center;gap:6px;padding:0 8px 6px;background:var(--rail-bg)}
.cases .case{font-weight:700;color:var(--muted);margin-right:4px;white-space:nowrap}
.cases .pick{display:flex;align-items:center;gap:6px;min-width:0;margin-right:4px;font-weight:700;color:var(--muted);white-space:nowrap}
.cases .pick select{min-width:0;max-width:340px;font:inherit;font-weight:400;color:var(--ink);background:var(--btn);border:0;border-radius:3px;
  padding:3px 6px;cursor:pointer;text-overflow:ellipsis}
.cases .pick[hidden],.cases .case[hidden]{display:none}
.cases .del{margin-left:auto}
/* Transparency, Text size and Spacing, always in reach; Settings opens a second row. */
.look{flex:none;display:flex;align-items:center;flex-wrap:wrap;gap:4px 16px;padding:2px 10px 6px;background:var(--rail-bg);
  color:var(--muted);cursor:auto}
.look[hidden]{display:none}
.look.settings{padding-top:6px;border-top:1px solid var(--edge)}
.look label{display:flex;align-items:center;gap:6px;white-space:nowrap}
.look input[type=range]{width:120px;margin:0;accent-color:var(--on);cursor:pointer}
.look input[type=checkbox]{margin:0;accent-color:var(--on);cursor:pointer}
.look output{min-width:3.4em;color:var(--ink);font-variant-numeric:tabular-nums}
.look select{font:inherit;color:var(--ink);background:var(--btn);border:0;border-radius:3px;padding:3px 6px;cursor:pointer}
.look select option{color:#172821;background:#fff}
.look small{flex-basis:100%}
/* The question in view and its answer, on the left; the conversation on the right. */
.body{position:relative;flex:1;min-height:0;overflow:hidden;display:grid;grid-template-columns:minmax(0,1fr) var(--rail);background:var(--bg)}
.m2{grid-column:1;grid-row:1;min-width:0;min-height:0;overflow:hidden;display:flex;flex-direction:column}
.head{flex:none;display:flex;align-items:center;gap:8px;min-height:32px;padding:4px 14px 2px}
.head .label{flex:1;font-weight:700;color:var(--muted);font-size:max(11px,calc(var(--fs2,20px) * .8))}
/* Above the line the question, below it the answer; the line is dragged to share the room. Fit automatically: the
   question view has the room while the other person speaks (their words, as they are recognized) and while their
   question waits for its answer (fit-question), then it is one line once the answer comes (fit-answer). */
.qpane{flex:0 1 auto;min-height:0;overflow:hidden;display:flex;flex-direction:column}
.hsplit{flex:none;position:relative;height:5px;background:var(--edge);cursor:row-resize;touch-action:none}
.hsplit::before{content:"";position:absolute;inset:-4px 0}
.hsplit:hover,.hsplit.drag{background:var(--on)}
.panel.fit-question .qpane{flex:1 1 0}
.panel.fit-question .qtext{flex-shrink:3;max-height:none}
.panel.fit-question .abox{flex:0 0 0;padding-block:0}
.panel.fit-answer .qpane{flex:none}
.panel.fit-answer .qtext{height:1.3em;max-height:1.3em;min-height:0}
.panel.fit-answer .qtext.wait{height:auto;max-height:none}
.panel.fit-line .qpane{flex:0 1 var(--qsize,40%)}
.panel.fit-line .qtext{max-height:none}
.qtext,.abox{padding:0 14px;overflow-x:hidden;overflow-wrap:anywhere;font-size:var(--fs2,20px)}
.qtext[hidden]{display:none}
.qtext{flex:0 1 auto;min-height:1.3em;margin-bottom:var(--gap);max-height:calc(var(--fs2,20px) * 6 + 4px);overflow-y:auto;font-weight:700;
  font-size:calc(var(--fs2,20px) * 1.15);line-height:1.3;color:var(--question);white-space:pre-wrap}
.qtext.wait{font-weight:400;font-size:var(--fs2,20px);color:var(--muted)}
/* The other person's words as they are recognized, in the question view until they become the question. */
.qtext.speech{font-style:italic}
.qtext.speech::after{content:" ▍";font-style:normal;color:var(--muted);animation:b 1s steps(2) infinite}
.abox{flex:1 1 0;min-height:0;overflow-y:scroll;padding-top:calc(var(--gap) / 2);padding-bottom:12px;line-height:1.5;color:var(--ink)}
.abox.live::after,.row .a.live::after{content:"▍";color:var(--muted);animation:b 1s steps(2) infinite}
@keyframes b{50%{opacity:0}}
.scroll{grid-column:2;grid-row:1;min-width:0;min-height:0;overflow-x:hidden;overflow-y:scroll;padding:0 10px 10px;
  background:var(--rail-bg);border-inline-start:5px solid var(--edge);font-size:max(11px,calc(var(--fs2,20px) * .8));line-height:1.45}
.history-title{position:sticky;top:0;z-index:1;margin:0 -10px 4px;padding:7px 10px 5px;background:var(--rail-bg);
  color:var(--muted);font:inherit;font-size:13px;font-weight:700}
.row{margin:0 0 var(--gap)}
.row .q{display:block;width:100%;margin:0 0 calc(var(--gap) / 2);padding:1px 4px;border-radius:3px;background:none;
  color:var(--question);font:inherit;text-align:start;white-space:pre-wrap;overflow-wrap:anywhere}
.row .q:hover:not(:disabled){background:none;text-decoration:underline}
.row.picked .q,.row.picked .q:hover:not(:disabled){background:var(--code-bg)}
.row .a{padding:0 4px 0 14px;overflow-wrap:anywhere}
.row .a:empty:not(.live){display:none}
.row pre.answer-code{white-space:pre-wrap;overflow-x:hidden;overflow-wrap:anywhere}   /* The narrow conversation wraps code. */
.row.partial{display:none}
.empty{padding:4px;color:var(--muted)}
/* Conversation hidden: the answer takes the whole width. */
.panel.history-hidden .body{grid-template-columns:minmax(0,1fr)}
.panel.history-hidden .scroll{display:none}
/* Layout "List" (method 1): every question and its answer side by side, in the text size of that layout. */
.split{display:none;position:absolute;top:0;bottom:0;width:11px;margin-left:-5px;cursor:col-resize;z-index:2}
/* Question and answer: the divider at the conversation's edge sets its width, as the Windows program's sash. */
.panel.method2:not(.history-hidden) .split{display:block;left:calc(100% - var(--rail))}
.panel.method2 .split::after{left:2px;width:5px;background:transparent}
.panel.method1 .body{display:block}
.panel.method1 .m2{display:none}
.panel.method1 .scroll,.panel.method1.history-hidden .scroll{display:block;position:absolute;inset:0;padding:0;border:0;font-size:var(--fs1,15px)}
.panel.method1 .history-title{display:none}
.panel.method1 .row{display:grid;grid-template-columns:var(--split) 1fr;margin:0;border-bottom:1px solid var(--edge)}
.panel.method1 .row .q,.panel.method1 .row .a{margin:0;padding:calc(var(--gap) / 2 + 2px) 12px;border-radius:0;cursor:inherit;text-decoration:none}
.panel.method1 .row.partial{display:grid}
.panel.method1 .row.partial .q{font-style:italic;color:var(--muted)}
.panel.method1 .split{display:block;left:var(--split)}
.split::after{content:"";position:absolute;left:5px;top:0;bottom:0;width:1px;background:var(--edge)}
.split:hover::after{background:var(--on);width:2px;left:4px}
.panel.method2 .split:hover::after{background:var(--on);width:5px;left:2px}
/* A message, and the question box with its buttons. */
.msg{flex:none;display:block;padding:3px 10px;background:var(--rail-bg);color:var(--muted);overflow-wrap:anywhere}
.msg:empty{display:none}
.msg.err{color:var(--err)}
.foot{flex:none;display:flex;align-items:flex-start;gap:8px;padding:6px 8px;background:var(--rail-bg);cursor:auto}
.askf{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;margin:0}
.askf[hidden]{display:none}
.askf textarea{flex:none;min-width:0;height:52px;margin:0;padding:6px 8px;resize:none;overflow-y:hidden;outline:none;
  background:var(--entry);color:var(--ink);border:1px solid var(--edge);border-radius:2px;font:inherit;line-height:18px;
  user-select:text;-webkit-user-select:text;cursor:text}
.askf textarea:focus{border-color:var(--on)}
.askf textarea::placeholder{color:var(--muted);opacity:.85}
.fb{flex:none;display:flex;flex-direction:column;gap:2px;margin-left:auto}
.fb>div{display:flex;justify-content:flex-end;gap:4px}
.fb kbd{font:inherit;margin-left:4px}
.fb kbd::before{content:"("}
.fb kbd::after{content:")"}
.fb kbd[hidden]{display:none}
.fb .typ.on,.fb .cap.on{background:var(--live);color:#fff}
/* Files in the question box: a picture's thumbnail, or a sign for a recording or a video; × takes one out. */
.chips{display:flex;flex-wrap:wrap;gap:4px}
.chips:empty{display:none}
.chip{display:flex;align-items:center;gap:6px;max-width:230px;padding:2px 2px 2px 2px;background:var(--btn);border-radius:3px}
.chip img,.chip .ic{flex:none;width:40px;height:30px;object-fit:cover;border-radius:2px;background:var(--entry);
  display:grid;place-items:center;color:var(--accent);font-size:15px}
.chip .nm{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
.chip.up .nm::after{content:" · uploading…";color:var(--muted)}
.panel .chip .x{flex:none;padding:2px 7px;background:transparent;font-size:15px;line-height:1}
.askf.drop textarea{border-color:var(--on);border-style:dashed}
/* Scroll bars that show, in both themes. */
.qtext,.abox,.scroll,.askf textarea{scrollbar-width:auto;scrollbar-color:var(--thumb) var(--rail-bg)}
.panel.mini>:not(.bar){display:none}
.panel.compact:not(.settings-open) .look.tone{display:none}
/* Only answer content supports markup; transcripts and service errors are ordinary text. */
.answer-block{margin:0;white-space:pre-line}
.answer-block + .answer-block{margin-top:.55em}
ul.answer-block,ol.answer-block{padding-inline-start:1.45em}
.answer-block li+li{margin-top:.32em}
.answer-block strong,.answer-block li::marker{font-weight:700;color:var(--accent)}
h4.answer-block{font-size:1em;color:var(--accent)}
.answer-block code{font:500 .85em/1.45 Consolas,ui-monospace,monospace;background:var(--code-bg);border-radius:2px;
  padding:.04em .28em;white-space:pre-wrap}
.answer-error{display:block;color:var(--err)}
/* A fenced block (three backticks before and after): program code, kept line for line in a monospaced box that scrolls sideways. */
pre.answer-code{white-space:pre;overflow-x:auto;overflow-wrap:normal;tab-size:4;padding:.5em .7em;border-radius:2px;
  background:var(--code-bg);font:500 .82em/1.5 Consolas,ui-monospace,SFMono-Regular,Menlo,monospace;
  user-select:text;-webkit-user-select:text;cursor:text;scrollbar-color:var(--thumb) var(--code-bg)}
pre.answer-code code{font:inherit;background:none;border:0;padding:0;white-space:inherit}
/* Resize handles (the overlay on a page). */
.h{position:absolute;z-index:3;opacity:1}
.h.n,.h.s{left:10px;right:10px;height:8px;cursor:ns-resize}.h.n{top:-3px}.h.s{bottom:-3px}
.h.e,.h.w{top:10px;bottom:10px;width:8px;cursor:ew-resize}.h.e{right:-3px}.h.w{left:-3px}
.h.ne,.h.nw,.h.se,.h.sw{width:16px;height:16px}
.h.ne{top:-3px;right:-3px;cursor:nesw-resize}.h.sw{bottom:-3px;left:-3px;cursor:nesw-resize}
.h.nw{top:-3px;left:-3px;cursor:nwse-resize}.h.se{bottom:-3px;right:-3px;cursor:nwse-resize}
/* Narrow: the answer or the conversation, one at a time; History switches. */
@container (max-width:560px){
  .panel.method2 .body{display:block}
  .panel.method2 .m2,.panel.method2 .scroll{position:absolute;inset:0;border:0}
  .panel.method2 .scroll,.panel.method2.history-open .m2{display:none}
  .panel.method2.history-open .scroll{display:block}
  .panel.method2:not(.history-hidden) .split{display:none}
  .panel.method2 .bar .history-toggle{display:block}
  .panel.method2.history-hidden .bar .history-toggle{display:none}
  .bar .state{font-size:12px}
  .foot{flex-wrap:wrap}
  .askf{flex-basis:100%}
  .fb>div{flex-wrap:wrap}
}
`;

  const MIN_W = 300, MIN_H = 140;
  const MIN_ALPHA = 0.2;     // Transparency stops at 80 %, as in the Windows program: the window can always be found.
  const SPACING = [0, 40, 12];   // Spacing: min, max, default (px).
  const MAX_SENTENCES = 30;   // The most sentences an answer can have (the service device checks the same).
  const clamp = (v, a, b) => Math.min(Math.max(v, a), b);

  // The model emits a small Markdown subset, and an answer put in with Insert may hold fenced code (```).
  // Build text nodes even for HTML-looking input.
  function appendInline(parent, text) {
    const tokens = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g;
    let end = 0;
    for (const match of text.matchAll(tokens)) {
      parent.append(text.slice(end, match.index));
      const span = document.createElement(match[1] !== undefined ? "code" : match[2] !== undefined ? "strong" : "em");
      span.textContent = match[1] ?? match[2] ?? match[3];
      parent.append(span);
      end = match.index + match[0].length;
    }
    parent.append(text.slice(end));
  }

  const renderedAnswers = new WeakMap();
  function renderAnswer(target, text, error = "") {
    const previous = renderedAnswers.get(target);
    if (previous?.text === text && previous.error === error) return;
    const fragment = document.createDocumentFragment();
    let block = null, code = null;   // code: the <code> of an open fenced block; its lines are kept as they are.
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*```/.test(line)) {
        if (code) { code = null; block = null; continue; }
        const pre = document.createElement("pre");
        pre.className = "answer-block answer-code";
        code = pre.appendChild(document.createElement("code"));
        const language = line.trim().slice(3).trim();
        if (language) pre.dataset.language = language;
        fragment.append(pre);
        continue;
      }
      if (code) { code.append((code.firstChild ? "\n" : "") + line); continue; }
      if (!line.trim()) { block = null; continue; }
      const heading = /^#{1,6}\s+(.+)$/.exec(line);
      if (heading) {
        const label = document.createElement("h4");
        label.className = "answer-block";
        appendInline(label, heading[1]);
        fragment.append(label);
        block = null;
        continue;
      }
      const marker = /^\s*(?:[-*•]|(\d{1,4})[.)])\s+(.+)$/.exec(line);
      const tag = marker ? (marker[1] ? "ol" : "ul") : "p";
      if (!block || block.localName !== tag) {
        block = document.createElement(tag);
        block.className = "answer-block";
        if (tag === "ol") block.start = Number(marker[1]);
        fragment.append(block);
      } else if (!marker) {
        block.append("\n");
      }
      if (marker) {
        const item = document.createElement("li");
        appendInline(item, marker[2]);
        block.append(item);
      } else {
        appendInline(block, line);
      }
    }
    if (error) {
      const note = document.createElement("span");
      note.className = "answer-error";
      note.textContent = error;
      fragment.append(note);
    }
    target.replaceChildren(fragment);
    renderedAnswers.set(target, {text, error});
  }

  function create(o) {
    const mode = o.mode || "overlay";
    const embedded = mode === "embedded";
    const root = o.root;
    const style = document.createElement("style");
    style.textContent = CSS;
    const el = document.createElement("div");
    el.className = "panel " + mode;
    const barButton = (a, text, title, extra = "") => `<button type="button" data-a="${a}" title="${title}"${extra}>${text}</button>`;
    el.innerHTML = `
      <div class="bar">
        <span class="dot"></span><span class="state" role="status">Connecting…</span>
        <button type="button" class="history-toggle" data-a="history" aria-expanded="false">History</button>
        <div class="btns">
          ${barButton("conv", "Hide conversation", "Hide the list of earlier questions and answers beside the answer", ' aria-pressed="false"')}
          ${barButton("settings", "Settings", "Theme, answer length and layout", ' aria-expanded="false"')}
          ${mode === "overlay" ? barButton("min", "–", "Minimize") : ""}
          ${mode === "overlay" && o.onPopout ? barButton("pop", "Pop out", "Open Questions &amp; answers in its own window") : ""}
          ${o.onClose ? barButton("close", mode === "overlay" ? "Hide" : "Close", mode === "overlay" ? "Hide the panel" : "Close the window") : ""}
        </div>
      </div>
      <div class="cases"><span class="case">New case</span><label class="pick" hidden
        title="Pick a case to see it again. Opened, it shows in every window, and Start support continues it (New starts a fresh one). While support runs, a case picked is only shown here.">Video chat case<select
        aria-label="Video chat case"></select></label><button type="button" class="save"
        title="Save the questions and answers as a text file" disabled>Save as text</button><button type="button" class="new"
        title="Start a new conversation">New</button><button type="button" class="del" data-a="clear"
        title="Delete this case and its questions and answers">Delete case</button></div>
      <div class="look tone">
        ${embedded ? "" : `<label class="alpha" title="0 %: solid. Up to 80 %: what is behind shows through, text and all.">Transparency
          <input type="range" min="0" max="${Math.round((1 - MIN_ALPHA) * 100)}" step="1" aria-label="Transparency"><output></output></label>`}
        <label class="size" title="The text of the questions and answers, in this layout. It never shrinks; what does not fit scrolls.">Text size
          <input type="range" step="1" aria-label="Text size"><output></output></label>
        <label class="space" title="The space between the question, its answer, and the questions and answers of the conversation.">Spacing
          <input type="range" min="${SPACING[0]}" max="${SPACING[1]}" step="1" aria-label="Spacing"><output></output></label>
        ${embedded ? "" : `<label class="sel" title="On: select and copy text. Off: drag anywhere to move the window."><input type="checkbox"> Select text</label>`}
      </div>
      <div class="look settings" hidden>
        <label>Theme <select class="theme" aria-label="Theme"><option value="dark">dark</option><option value="light">light</option></select></label>
        ${o.onSentences ? `<label title="How many sentences an answer has. It applies to your account, in every window.">Answer length
          <select class="sentences" aria-label="Sentences in an answer">${Array.from({ length: MAX_SENTENCES }, (_, i) =>
            `<option value="${i + 1}">${i + 1} sentence${i ? "s" : ""}</option>`).join("")}</select></label>` : ""}
        ${o.layoutChoice === false ? "" : `<label title="How the questions and answers are laid out.">Layout <select class="layout" aria-label="Layout">
          <option value="2">Question and answer</option><option value="1">List, side by side</option></select></label>`}
        ${o.onCapture ? `<label class="carea" title="What Capture-Image and Capture-Video take. One program: Chrome offers only program windows and tabs to share (the Windows app takes the program last used). Entire screen: everything on a screen.">Capture
          <select aria-label="Capture"><option value="window">One program</option><option value="screen">Entire screen</option></select></label>` : ""}
        <label class="autofit" title="On: the question has the room while the other person speaks and until its answer comes; then the question is one line and the answer has the rest. Dragging the line keeps it there until the next change. Off: the line stays where it is put."><input type="checkbox"> Fit question and answer automatically</label>
        ${mode === "window" && !o.transparentWindow ? "<small>Chrome draws this window on a solid background.</small>" : ""}
      </div>
      <div class="body">
        <div class="m2">
          <div class="head"><span class="label"></span><button type="button" class="latest" hidden>Back to the latest</button></div>
          <div class="qpane"><div class="qtext"></div></div>
          <div class="hsplit" role="separator" aria-orientation="horizontal" title="Drag to share the room between the question and its answer"></div>
          <div class="abox"></div>
        </div>
        <div class="scroll"></div><div class="split"></div>
      </div>
      <output class="msg"></output>
      <div class="foot">
        <form class="askf"><div class="chips" aria-label="Files in the question"></div><input type="file" multiple hidden
          accept="image/png,image/jpeg,image/gif,image/webp,audio/*,video/*"><textarea aria-label="Question" rows="2" maxlength="20000" autocomplete="off" spellcheck="true"
          placeholder="Type a question… (Enter asks, Shift+Enter: new line)"></textarea></form>
        <div class="fb">
          <div><button type="button" class="ask" title="Ask the question in the box (Enter)">Ask</button><button type="button" class="typ"
            title="Type the box's text like a person into the text box last used, then stop (F8 · F8 or Esc stops it early)"><span>Typing</span><kbd>F8</kbd></button><button
            type="button" class="ins" title="Put the box's text in as the answer to the latest question, in place of the model's answer">Insert</button><button
            type="button" class="gen" title="Answer what has been said so far (F9)"><span>Generate Answer</span><kbd>F9</kbd></button></div>
          <div><button type="button" class="add" title="Put pictures, recordings or videos in the question (or paste or drop them in the box)">Add file</button><button
            type="button" class="cap" data-kind="image" title="Capture the screen of this computer into the question">Capture-Image</button><button
            type="button" class="cap" data-kind="audio" title="Record the sound of this computer into the question (press again to stop; 2 minutes at most)">Capture-Audio</button><button
            type="button" class="cap" data-kind="video" title="Record the screen of this computer, with its sound, into the question (press again to stop; 2 minutes at most)">Capture-Video</button></div>
        </div>
      </div>
      ${mode === "overlay" ? ["n", "s", "e", "w", "ne", "nw", "se", "sw"].map(d => `<div class="h ${d}" data-h="${d}"></div>`).join("") : ""}`;
    root.append(style, el);
    const $ = selector => el.querySelector(selector);

    const scroll = $(".scroll");
    const rows = new Map();   // id -> { row, a, turn }
    let partialRow = null, caseId = null, draft = "", partial = "", answerMode = "current";
    let connected = false, listening = false;
    const dot = $(".bar .dot"), stateText = $(".bar .state");
    function showState() {
      dot.classList.toggle("live", listening);
      dot.classList.toggle("ok", connected && !listening);
      stateText.textContent = listening ? "Support running · listening to the call" : connected ? "Connected" : "Connecting…";
    }
    const msg = $(".msg");
    const status = (text, error = false) => { msg.textContent = text || ""; msg.classList.toggle("err", !!text && !!error); };
    const askForm = $(".askf"), askInput = askForm.querySelector("textarea");
    const askButton = $(".fb .ask"), typ = $(".fb .typ"), insert = $(".fb .ins"), generate = $(".fb .gen");
    const save = $(".cases .save"), newCase = $(".cases .new"), del = $(".cases .del"), caseLabel = $(".cases .case");
    askButton.hidden = !o.onAsk; typ.hidden = !o.onType; insert.hidden = !o.onInsert; generate.hidden = !o.onGenerate;
    newCase.hidden = !o.onNew; del.hidden = !o.onClear;
    // ---- Video chat case: the account's cases, newest first; picking one shows it ----
    const picker = $(".cases .pick"), pickBox = picker.querySelector("select");
    picker.hidden = !o.onCases; caseLabel.hidden = !!o.onCases;
    let caseList = { cases: [] }, listVersion = 0, listTimer = null, drawnFor;
    const when = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" });
    // Each case says when it began and how many questions it has; the one support listens in, or the one the next
    // Start support continues. A case shown but not continued (nothing picked, or viewed here while support ran) says
    // what Start support does instead, and picking it from the list opens it.
    const SHOWN_HERE = "Support goes on in its own case.";
    const caseText = (c, tag) => ["Case " + c.id, when.format(new Date(c.created * 1000)),
      c.turns ? c.turns + (c.turns === 1 ? " question" : " questions") : "", tag].filter(Boolean).join(" · ");
    function drawCases() {
      if (!o.onCases) return;
      const { cases = [], recording = null, continues = null } = caseList;
      const options = cases.map(c => new Option(caseText(c, c.id === recording ? "Listening"
        : recording == null && c.id === continues ? "Start support continues it" : ""), c.id));
      const shown = cases.find(c => c.id === caseId);
      let value = caseId == null ? "" : String(caseId);
      if (caseId == null) options.unshift(new Option("New case", ""));
      else if (!shown) options.unshift(new Option("Case " + caseId, caseId));
      else if (o.onOpenCase && !listening && recording == null && continues !== caseId) {
        options.unshift(new Option(caseText(shown, continues != null ? `Start support continues Case ${continues}`
          : "Start support begins a new case"), ""));
        value = "";
      }
      pickBox.replaceChildren(...options);
      pickBox.value = value;
      drawnFor = caseId;
    }
    async function refreshCases() {
      if (!o.onCases) return;
      const version = ++listVersion;
      try {
        const result = await o.onCases();
        if (version !== listVersion || !result || result.error) return;
        caseList = result;
        drawCases();
      } catch { /* The list stays as it was; the next event refreshes it. */ }
    }
    const casesSoon = () => { clearTimeout(listTimer); listTimer = setTimeout(refreshCases, 250); };
    // Picked: opened for the whole account (every window, and the next Start support continues it). While support runs
    // it is only shown here, and the live case's events wait until it is picked again; once support stops, it can be
    // picked again to open it.
    pickBox.onchange = async () => {
      const id = Number(pickBox.value);
      // The case on screen, picked again: opened, unless the next Start support continues it already.
      if (!id || (id === caseId && (listening || !o.onOpenCase || caseList.continues === id))) return;
      status("");
      try {
        const local = listening || !o.onOpenCase;
        const result = local ? { state: await o.onCase(id) } : await o.onOpenCase(id);
        if (!result || result.error || result.state?.error) throw new Error(result?.error || result?.state?.error || "Connection lost");
        if (result.state) {
          handle({ ...result.state, type: "state", listening });
          status(listening ? `Case ${id} is shown here. ${SHOWN_HERE}` : `Case ${id} is shown in this window only.`);
        } else status(`Case ${id} is open. Start support continues it; New starts a fresh case.`);
      } catch (err) { status(err.message, true); drawCases(); }
    };
    askForm.hidden = !o.onAsk && !o.onType && !o.onInsert;
    // The buttons do not take the focus from the box (Typing, from the page's text box).
    for (const b of [typ, insert, generate]) b.addEventListener("mousedown", e => e.preventDefault());
    // Save as text: the questions and answers on screen, downloaded as a .txt file.
    save.onclick = () => {
      const turns = [...rows.values()].map(r => r.turn);
      if (!turns.length) return;
      const when = turns[0].t || Date.now() / 1000;
      const blob = new Blob([conversationText({ caseId, when, turns })], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = Object.assign(document.createElement("a"), { href: url, download: conversationFile(caseId, when) });
      document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    let generating = false, asking = false, typing = false;
    function updateFooter() {
      generate.disabled = generating || caseId == null || (!draft && answerMode !== "manual");
      askButton.disabled = asking;
      del.disabled = caseId == null;
      caseLabel.textContent = caseId != null ? "Case " + caseId : "New case";
      if (o.onCases && drawnFor !== caseId) drawCases();
      typ.classList.toggle("on", typing);
      typ.firstChild.textContent = typing ? "Stop typing" : "Typing";
      typ.lastChild.hidden = typing;
    }
    // Typing a question. Keys stay in the box, so the call page's shortcuts (mute, camera…) do not fire.
    for (const type of ["keydown", "keyup", "keypress"]) askInput.addEventListener(type, e => e.stopPropagation());
    const sendDraft = () => o.onDraft?.(askInput.value);   // At once, so F8 right after typing has it.
    // The box holds two lines and grows to eight as more are typed; past that it scrolls.
    function grow() {
      askInput.style.height = "auto";
      // An empty box keeps its two lines: Chrome counts a wrapped placeholder in scrollHeight.
      const want = askInput.value ? askInput.scrollHeight + 2 : 0, max = 8 * 18 + 14;
      askInput.style.height = clamp(want, 2 * 18 + 14, max) + "px";
      askInput.style.overflowY = want > max ? "auto" : "hidden";
    }
    const clearBox = () => { askInput.value = ""; sendDraft(); grow(); };
    askInput.addEventListener("input", () => { sendDraft(); grow(); });
    askInput.addEventListener("keydown", e => {   // Enter asks; Shift+Enter is a new line.
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); askForm.requestSubmit(); }
    });
    askButton.onclick = () => askForm.requestSubmit();
    askForm.addEventListener("submit", async e => {
      e.preventDefault();
      if (!o.onAsk || asking) return;
      const text = askInput.value.trim();
      if (files.some(f => f.uploading)) { status("Wait until the files are in the question.", true); return; }
      if (!text && !files.length) { status("Type a question first.", true); askInput.focus(); return; }
      asking = true; updateFooter();
      status("");
      try {
        const result = await o.onAsk(text, caseId, files.map(f => f.id));
        if (!result || result.error) throw new Error(result?.error || "Connection lost");
        clearBox();
        for (const item of [...files]) dropFile(item, false);   // Asked: they went with the question.
      } catch (err) { status(err.message, true); }
      finally { asking = false; updateFooter(); askInput.focus(); }
    });
    // ---- files in the question box: added, pasted, dropped or captured; × takes one out ----
    const MAX_FILES = 10, CAPTURE_MAX = 120;   // Files in one question; seconds a recording lasts at most.
    const chips = $(".chips"), fileInput = askForm.querySelector("input[type=file]"), addFile = $(".fb .add");
    const capButtons = [...el.querySelectorAll(".fb .cap")];
    addFile.hidden = !o.onAttach;
    for (const b of capButtons) b.hidden = !o.onCapture;
    addFile.parentElement.hidden = !o.onAttach && !o.onCapture;
    const files = [];   // {id, kind, name, uploading, url, chip}
    const SIGN = { image: "▣", audio: "♪", video: "▶" }, WORD = { image: "Picture", audio: "Recording", video: "Video" };
    const kindOf = file => /^image\/(png|jpeg|gif|webp)$/.test(file.type) ? "image"
      : file.type.startsWith("audio/") ? "audio" : file.type.startsWith("video/") ? "video" : null;
    function showFile(item, thumb) {
      const chip = item.chip = document.createElement("div");
      chip.className = "chip" + (item.uploading ? " up" : "");
      chip.title = WORD[item.kind] + ": " + item.name;
      const picture = thumb || item.url;
      const look = document.createElement(picture ? "img" : "span");
      if (picture) { look.src = picture; look.alt = ""; } else { look.className = "ic"; look.textContent = SIGN[item.kind]; }
      const name = document.createElement("span");
      name.className = "nm"; name.textContent = item.name;
      const x = document.createElement("button");
      x.type = "button"; x.className = "x"; x.textContent = "×";
      x.title = "Take " + item.name + " out of the question"; x.setAttribute("aria-label", x.title);
      x.onclick = () => { dropFile(item, true); askInput.focus(); };
      chip.append(look, name, x);
      chips.append(chip);
    }
    function dropFile(item, tell) {
      const at = files.indexOf(item);
      if (at >= 0) files.splice(at, 1);
      item.chip?.remove();
      if (item.url) URL.revokeObjectURL(item.url);
      if (tell && item.id) o.onDetach?.(item.id);
    }
    function addAttachment(found) {
      const item = { id: found.id, kind: found.kind, name: found.name };
      files.push(item);
      showFile(item, found.thumb);
    }
    function addFiles(list) {
      for (const file of list) {
        if (files.length >= MAX_FILES) { status(`A question carries at most ${MAX_FILES} files.`, true); break; }
        const kind = kindOf(file);
        if (!kind) { status(`${file.name || "This file"}: only pictures (PNG, JPEG, GIF, WebP), recordings and videos.`, true); continue; }
        const item = { kind, name: file.name || WORD[kind].toLowerCase(), uploading: true, url: kind === "image" ? URL.createObjectURL(file) : null };
        files.push(item);
        showFile(item);
        Promise.resolve(o.onAttach(file, item.name)).then(result => {
          if (!result || result.error || !result.id) throw new Error(result?.error || "Connection lost");
          if (!files.includes(item)) { o.onDetach?.(result.id); return; }   // Taken out while it uploaded.
          Object.assign(item, { id: result.id, kind: result.kind || kind, uploading: false });
          item.chip.classList.remove("up");
        }).catch(err => { dropFile(item, false); status(`${item.name}: ${err.message}`, true); });
      }
    }
    addFile.onclick = () => fileInput.click();
    fileInput.addEventListener("change", () => { addFiles([...fileInput.files]); fileInput.value = ""; });
    askInput.addEventListener("paste", e => {
      const list = [...(e.clipboardData?.files || [])];
      if (list.length && o.onAttach) { e.preventDefault(); addFiles(list); }
    });
    const carriesFiles = e => [...(e.dataTransfer?.types || [])].includes("Files") && !!o.onAttach;
    askForm.addEventListener("dragover", e => { if (carriesFiles(e)) { e.preventDefault(); askForm.classList.add("drop"); } });
    askForm.addEventListener("dragleave", () => askForm.classList.remove("drop"));
    askForm.addEventListener("drop", e => {
      askForm.classList.remove("drop");
      if (!carriesFiles(e)) return;
      e.preventDefault();
      addFiles([...e.dataTransfer.files]);
    });
    // Capture: a picture of the screen at once; a recording of the sound or the screen from the first press to the
    // second (or CAPTURE_MAX). A result that comes later (the website asks the extension) arrives as capture_done.
    let recording = null;   // {kind, run, since, timer}
    const waiting = new Map(), early = new Map();   // run -> resolve; run -> results that came before they were awaited
    function later(run) {
      const queued = early.get(run);
      if (queued?.length) { const result = queued.shift(); if (!queued.length) early.delete(run); return Promise.resolve(result); }
      return new Promise(resolve => waiting.set(run, resolve));
    }
    function captured(ev) {
      const resolve = waiting.get(ev.run);
      if (resolve) { waiting.delete(ev.run); resolve(ev.result || {}); return; }
      if (recording?.run === ev.run && !ev.result?.recording) { finishRecording(ev.result || {}); return; }   // It stopped by itself.
      if (!early.has(ev.run)) early.set(ev.run, []);
      early.get(ev.run).push(ev.result || {});
      if (early.size > 20) early.delete(early.keys().next().value);
    }
    const settle = async result => result?.pending ? { ...(await later(result.pending)), run: result.pending } : (result || {});
    const capButton = kind => capButtons.find(b => b.dataset.kind === kind);
    function showCaptures() {
      for (const b of capButtons) {
        const on = recording?.kind === b.dataset.kind;
        b.classList.toggle("on", on);
        if (on) {
          const s = Math.floor((Date.now() - recording.since) / 1000);
          b.textContent = `Stop · ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
        } else b.textContent = "Capture-" + { image: "Image", audio: "Audio", video: "Video" }[b.dataset.kind];
      }
    }
    function finishRecording(result) {
      if (!recording) return;
      clearInterval(recording.timer);
      recording = null;
      showCaptures();
      if (result.error) status(result.error, true);
      else if (result.attachment) { addAttachment(result.attachment); status(""); }
    }
    // Settings > Capture: one program's window (the standard) or an entire screen, for Capture-Image and Capture-Video.
    const areaBox = $(".settings .carea select");
    let captureArea = "window";
    function setCaptureArea(value) { captureArea = value === "screen" ? "screen" : "window"; if (areaBox) areaBox.value = captureArea; }
    setCaptureArea(o.captureArea);
    areaBox?.addEventListener("change", () => { setCaptureArea(areaBox.value); emit({ captureArea }); });
    async function capture(kind) {
      if (recording) {
        if (recording.kind !== kind || recording.stopping) return;
        const rec = recording;
        rec.stopping = true;
        status("Saving the recording…");
        try { finishRecording(await settle(await o.onCapture(kind, "stop", rec.run, captureArea))); }
        catch (err) { finishRecording({ error: err.message }); }
        return;
      }
      if (files.length >= MAX_FILES) { status(`A question carries at most ${MAX_FILES} files.`, true); return; }
      const button = capButton(kind);
      button.disabled = true;
      status(kind !== "image" ? "Starting the recording…" : captureArea === "window" ? "Capturing the program…" : "Capturing the screen…");
      try {
        const result = await settle(await o.onCapture(kind, "start", undefined, captureArea));
        if (result.error) throw new Error(result.error);
        if (result.recording) {
          recording = { kind, run: result.run, since: Date.now() };
          recording.timer = setInterval(() => {
            showCaptures();
            if (recording && Date.now() - recording.since >= CAPTURE_MAX * 1000) capture(recording.kind);
          }, 500);
          status(`Recording ${kind === "audio" ? "the sound" : "the screen"}… Press Stop to put it in the question (2 minutes at most).`);
        } else if (result.attachment) { addAttachment(result.attachment); status(""); }
        else throw new Error("Nothing was captured");
      } catch (err) { status(err.message, true); }
      finally { button.disabled = false; showCaptures(); }
    }
    for (const b of capButtons) b.addEventListener("click", () => capture(b.dataset.kind));
    for (const b of [addFile, ...capButtons]) b.addEventListener("mousedown", e => e.preventDefault());

    // Insert: the box's text becomes the answer of the latest question, in place of the model's answer.
    insert.onclick = async () => {
      const text = askInput.value;
      if (!text.trim()) { status("Type the answer to insert first.", true); askInput.focus(); return; }
      insert.disabled = true;
      status("");
      try {
        const result = await o.onInsert(text, caseId);
        if (!result || result.error) throw new Error(result?.error || "Connection lost");
        clearBox();
        reviewed = null; render2();
        status("Inserted as the answer.");
      } catch (err) { status(err.message, true); }
      finally { insert.disabled = false; }
    };
    newCase.onclick = async () => {
      status("");
      try {
        const result = await o.onNew();
        if (!result || result.error) throw new Error(result?.error || "Connection lost");
        status("A new conversation.");
      } catch (err) { status(err.message, true); }
    };
    del.onclick = async () => {
      if (caseId == null || !confirm("Delete this case and its questions and answers?")) return;
      status("");
      try {
        const result = await o.onClear(caseId);
        if (result?.error) throw new Error(result.error);
        status("Deleted.");
      } catch (err) { status(err.message, true); }
    };
    updateFooter();   // The question box shows before the first event from the server.
    generate.onclick = async () => {
      generating = true;
      updateFooter();
      status("");
      try {
        const result = await o.onGenerate(caseId);
        if (!result || result.error) throw new Error(result?.error || "Connection lost");
      } catch (err) { status(err.message, true); }
      finally { generating = false; updateFooter(); }
    };
    function runGenerate() {   // F9: the same as pressing the button, when it can be pressed.
      if (generating) return;
      if (!o.onGenerate || generate.disabled) { status("Nothing is waiting for an answer yet."); return; }
      generate.click();
    }

    // One run types what is in the box when it is pressed, and then stops. Text added to the box
    // later is not typed until Typing is pressed again.
    let typingRun = null, typingDone = null;
    const typingEnded = new Map();   // run -> result, for an end heard before onType answered with its run.
    const finishTyping = result => typingDone?.(result);
    async function typeNow() {
      if (!o.onType) return;
      if (typing) {   // Pressed again while typing: stop.
        o.onType(null);
        setTimeout(() => finishTyping({ stopped: true }), 3000);   // In case the page never says it stopped.
        return;
      }
      const text = askInput.value.trim();
      if (!text) { status("Type a question first.", true); askInput.focus(); return; }
      const fromBox = root.activeElement === askInput;
      typing = true; updateFooter(); status("Typing… (Esc stops it)");
      let result;
      try {
        const started = await o.onType(text);
        if (!started) throw new Error("Connection lost");
        if (!started.started) result = started;
        else if (typingEnded.has(started.run)) { result = typingEnded.get(started.run); typingEnded.delete(started.run); }
        else { typingRun = started.run; result = await new Promise(resolve => { typingDone = resolve; }); }
      } catch (err) { result = { error: err.message }; }
      typingRun = typingDone = null; typing = false; updateFooter();
      if (result.error) status(result.error, true);
      else if (result.ok) {
        // Typed in full: the box is emptied for the next question. Keys go back to the box if Typing was
        // pressed from it, not to the page.
        clearBox();
        if (fromBox) askInput.focus();
        status("Typed.");
      } else if (result.stopped) status("Typing stopped" + (result.left ? `, ${result.left} characters left.` : "."));
      else status("");
    }
    typ.onclick = typeNow;
    function onKey(e) {   // In its own window the keys reach only this page.
      if (e.repeat || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      if (e.key === "F8" && o.onType) { e.preventDefault(); typeNow(); }
      else if (e.key === "F9") { e.preventDefault(); runGenerate(); }
      else if (e.key === "Escape" && typing) o.onType(null);
    }
    if (mode === "window") window.addEventListener("keydown", onKey, true);
    let rect = Object.assign({ x: null, y: null, w: 760, h: 420 }, o.rect || {});
    let split;
    const emit = (patch) => o.onChange && o.onChange(patch);

    let minimized = false;
    function applyRect() {
      if (mode !== "overlay") return;
      const vw = window.innerWidth, vh = window.innerHeight;
      rect.w = clamp(rect.w, MIN_W, Math.max(MIN_W, vw));
      rect.h = clamp(rect.h, MIN_H, Math.max(MIN_H, vh));
      if (rect.x == null) { rect.x = Math.max(8, vw - rect.w - 24); rect.y = Math.max(8, vh - rect.h - 24); }
      rect.x = clamp(rect.x, 40 - rect.w, vw - 40);   // can be pushed mostly off-screen, never lost
      rect.y = clamp(rect.y, 0, vh - 38);
      Object.assign(el.style, { left: rect.x + "px", top: rect.y + "px", width: rect.w + "px", height: minimized ? "40px" : rect.h + "px" });
    }
    function setSplit(value) {
      split = clamp(Number.isFinite(value) ? value : 50, 12, 88);
      el.style.setProperty("--split", split + "%");
    }
    // The conversation's width, as a % of the panel. Until it is set, the layout's own width.
    let rail = null;
    function setRail(value) {
      value = Number(value);
      if (!Number.isFinite(value) || value <= 0) return;
      rail = Math.round(clamp(value, 15, 65) * 10) / 10;
      el.style.setProperty("--rail", rail + "%");
    }

    // ---- the row under the bar, and Settings ----
    const tone = $(".look.tone"), settings = $(".look.settings");
    for (const row of [tone, settings]) {
      for (const type of ["keydown", "keyup", "keypress"]) row.addEventListener(type, e => e.stopPropagation());
      row.addEventListener("pointerdown", e => e.stopPropagation());   // Sliding is not dragging the panel.
    }
    // Transparency: 0 % is solid; up to 80 % lets what is behind show through. It never goes further, so the
    // window can always be found again.
    const alphaRange = $(".alpha input"), alphaOut = $(".alpha output");
    function setOpacity(v) {
      if (embedded) return;
      const n = v == null || v === "" ? NaN : Number(v);
      const alpha = Number.isFinite(n) ? clamp(n, MIN_ALPHA, 1) : 1;
      el.style.setProperty("--alpha", String(alpha));
      el.classList.toggle("seethru", (mode === "overlay" || o.transparentWindow) && alpha < 0.55);
      const percent = Math.round((1 - alpha) * 100);
      alphaRange.value = String(percent); alphaOut.textContent = percent + " %";
    }
    alphaRange?.addEventListener("input", () => {
      const alpha = Math.round(100 - alphaRange.value) / 100;
      setOpacity(alpha); emit({ opacity: alpha });
    });
    let theme = "dark";
    const themePick = $(".settings .theme");
    function setTheme(t) {
      theme = t === "light" ? "light" : "dark";
      el.classList.toggle("light", theme === "light");
      themePick.value = theme;
      if (mode === "window" && !o.transparentWindow) {
        document.body.style.background = theme === "light" ? "#eef3f1" : "#151c23";
        document.documentElement.style.colorScheme = theme;
      }
    }
    themePick.addEventListener("change", () => { setTheme(themePick.value); emit({ theme }); });
    const selectBox = $(".sel input");
    selectBox?.addEventListener("change", () => el.classList.toggle("select", selectBox.checked));
    // Spacing: between what is being said, the question and its answer, and between the questions and answers
    // of the conversation.
    let spacing = SPACING[2];
    const spaceRange = $(".space input"), spaceOut = $(".space output");
    function setSpacing(v) {
      const n = Math.round(Number(v));
      if (v != null && v !== "" && Number.isFinite(n)) spacing = clamp(n, SPACING[0], SPACING[1]);
      el.style.setProperty("--gap", spacing + "px");
      spaceRange.value = String(spacing); spaceOut.textContent = spacing + " px";
    }
    spaceRange.addEventListener("input", () => { setSpacing(+spaceRange.value); emit({ spacing }); });
    const layoutPick = $(".settings .layout");
    layoutPick?.addEventListener("change", () => { setMethod(+layoutPick.value); emit({ method }); });

    // ---- the question in view and its answer; the conversation ----
    const m2 = $(".m2"), label = m2.querySelector(".head .label"), back = m2.querySelector(".latest");
    const qtext = m2.querySelector(".qtext"), abox = m2.querySelector(".abox");
    const historyToggle = $(".history-toggle"), convButton = $('[data-a="conv"]');
    let reviewed = null;      // A question picked in the conversation, or null for the latest.
    let latest = null;        // The last question asked: { id, question, answer, error, done }.
    let answerId = null;      // The question whose answer is in view.
    function showHistory(open) {
      el.classList.toggle("history-open", open);
      historyToggle.textContent = open ? "Back to answer" : "History";
      historyToggle.setAttribute("aria-expanded", String(open));
    }
    // Hide conversation: the list of questions and answers is put away, and the answer has the room.
    function setHistoryHidden(hidden) {
      el.classList.toggle("history-hidden", !!hidden);
      convButton.textContent = hidden ? "Show conversation" : "Hide conversation";
      convButton.setAttribute("aria-pressed", String(!!hidden));
      convButton.title = (hidden ? "Show" : "Hide") + " the list of earlier questions and answers beside the answer";
      if (hidden) showHistory(false);
    }
    let method = 2;
    const said = () => [draft, partial].filter(Boolean).join(" ");
    function setMethod(m) {
      method = o.layoutChoice !== false && +m === 1 ? 1 : 2;
      el.classList.toggle("method1", method === 1);
      el.classList.toggle("method2", method === 2);
      if (layoutPick) layoutPick.value = String(method);
      if (method === 1) scroll.scrollTop = scroll.scrollHeight;
      setTextSize(textSize);
      render2();
    }
    back.onclick = () => { reviewed = null; render2(); };

    // ---- the line between the question and its answer ----
    // view: "said" while the other person speaks (their words fill the question view), "question" while their
    // question waits for its answer, "answer" once it comes (the question is then one line). New words take the
    // question view back at once, also while an answer is written: that answer goes on in the conversation, and the
    // next question stops it (the service device does). Fit automatically gives the question view the room for
    // "said" and "question", the answer for "answer"; a dragged line stays until the view changes.
    // As Conversation.view in windows/qa_core.py.
    let autoFit = true, held = false, view = "question", qSize = 40;
    const autoFitBox = $(".settings .autofit input"), qpane = $(".qpane"), hsplit = $(".hsplit");
    const answered = t => !!(t && (t.answer || t.error || t.done));
    function setView(v) { if (v !== view) held = false; view = v; }
    // Words being recognized that are not the question already asked.
    const fresh = () => { const now = said(); return !!now && !(latest && latest.question.includes(now)); };
    function newWords(before) {
      if (said() === before) return;
      if (fresh()) setView("said");
      else if (view === "said") setView(answered(latest) ? "answer" : "question");   // The words are gone.
    }
    function fitState() { return !autoFit || held ? "line" : reviewed ? "answer" : view === "said" ? "question" : view; }
    function setAutoFit(on) { autoFit = on !== false; held = false; autoFitBox.checked = autoFit; render2(); }
    function setQuestionSize(value) {
      value = Number(value);
      if (Number.isFinite(value) && value > 0) qSize = Math.round(clamp(value, 10, 90) * 10) / 10;
      el.style.setProperty("--qsize", qSize + "%");
    }
    autoFitBox.addEventListener("change", () => { setAutoFit(autoFitBox.checked); emit({ autoFit }); });
    // The drag is followed on the whole window until the button is let go: the line moves under the pointer.
    let hdrag = null;
    const moveLine = (e) => { if (hdrag) setQuestionSize((e.clientY - hdrag.top) / hdrag.height * 100); };
    function endLine() {
      if (!hdrag) return;
      hdrag = null;
      hsplit.classList.remove("drag");
      window.removeEventListener("pointermove", moveLine, true);
      window.removeEventListener("pointerup", endLine, true);
      window.removeEventListener("pointercancel", endLine, true);
      emit({ questionSize: qSize });
    }
    hsplit.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.stopPropagation(); e.preventDefault();
      hdrag = { top: qpane.getBoundingClientRect().top, height: m2.getBoundingClientRect().height };
      setQuestionSize(qpane.getBoundingClientRect().height / hdrag.height * 100);   // From where the line is now.
      if (autoFit) held = true;
      hsplit.classList.add("drag");
      window.addEventListener("pointermove", moveLine, true);
      window.addEventListener("pointerup", endLine, true);
      window.addEventListener("pointercancel", endLine, true);
      render2();
    });
    // What the other person is saying now, in grey, above the latest question; under it, that question's answer.
    // A question picked in the conversation takes their place until Back to the latest.
    function render2() {
      for (const r of rows.values()) r.row.classList.toggle("picked", r.turn === reviewed);
      if (method !== 2) return;
      const fit = fitState();
      for (const f of ["question", "answer", "line"]) el.classList.toggle("fit-" + f, fit === f);
      const now = !reviewed && view === "said" ? said() : "";   // Their words, in place of the question.
      const current = reviewed || latest;
      label.textContent = reviewed ? "Earlier question" : current || now ? "Question" : "";
      back.hidden = !reviewed;
      qtext.hidden = false;
      qtext.classList.toggle("speech", !!now);
      qtext.classList.toggle("wait", !current && !now);
      if (now) {
        if (qtext.textContent !== now) qtext.textContent = now;
        qtext.scrollTop = qtext.scrollHeight;   // The newest words in view.
      }
      if (!current) {
        if (!now) qtext.textContent = "Waiting for the other person to talk…";
        renderAnswer(abox, "");
        abox.classList.remove("live");
        answerId = null;
        return;
      }
      if (!now && qtext.textContent !== current.question) qtext.textContent = current.question;
      // While an answer comes in, it stays at its end if it was read there, as in the Windows program.
      const same = answerId === current.id;
      const atEnd = abox.scrollHeight - abox.scrollTop - abox.clientHeight < 30;
      renderAnswer(abox, current.answer || "", current.error);
      abox.classList.toggle("live", !current.done && !current.error);
      if (!same) abox.scrollTop = 0;   // Another answer is read from its start.
      else if (atEnd && !current.done) abox.scrollTop = abox.scrollHeight;
      answerId = current.id;
    }

    // Text size of the questions and answers, one for each layout. It is never made smaller to fit.
    const TEXT = { 1: [12, 32, 15], 2: [12, 40, 20] };   // min, max, default (px)
    let textSize = { 1: TEXT[1][2], 2: TEXT[2][2] };
    const sizeRange = $(".size input"), sizeOut = $(".size output");
    function setTextSize(sizes) {
      for (const m of [1, 2]) {
        const v = Math.round(Number(sizes?.[m]));
        textSize[m] = Number.isFinite(v) ? clamp(v, TEXT[m][0], TEXT[m][1]) : textSize[m];
        el.style.setProperty("--fs" + m, textSize[m] + "px");
      }
      sizeRange.min = TEXT[method][0]; sizeRange.max = TEXT[method][1];
      sizeRange.value = textSize[method]; sizeOut.textContent = textSize[method] + " px";
    }
    sizeRange.addEventListener("input", () => {
      setTextSize({ ...textSize, [method]: +sizeRange.value });
      emit({ textSize: { ...textSize } });
    });

    // How many sentences an answer has: the account's own setting, kept on the service device.
    const sentencePick = $(".settings .sentences");
    let sentences = 3;
    function showSentences(n) {
      if (Number.isInteger(n) && n >= 1 && n <= MAX_SENTENCES) sentences = n;
      if (sentencePick) sentencePick.value = String(sentences);
    }
    sentencePick?.addEventListener("change", async () => {
      const n = +sentencePick.value;
      status("");
      try {
        const result = await o.onSentences(n);
        if (!result || result.error) throw new Error(result?.error || "Connection lost");
        sentences = n;
      } catch (err) { status(err.message, true); showSentences(sentences); }
    });

    applyRect(); setSplit(o.split); setOpacity(o.opacity == null ? 0.85 : o.opacity); setTheme(o.theme);
    setTextSize(o.textSize); setSpacing(o.spacing); showSentences(3); setHistoryHidden(!!(o.hideConversation ?? o.historyHidden)); setRail(o.rail);
    setQuestionSize(o.questionSize); autoFit = o.autoFit !== false; autoFitBox.checked = autoFit;
    setMethod(o.method ?? 2); showState(); grow();
    if (mode === "overlay") window.addEventListener("resize", applyRect);
    // A small panel keeps its room for the answer: Transparency, Text size and Spacing move under Settings.
    const fit = new ResizeObserver(() => {
      el.classList.toggle("compact", el.clientHeight > 0 && (el.clientHeight < 420 || el.clientWidth < 560));
    });
    fit.observe(el);

    // ---- the conversation ----
    const nearBottom = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 60;
    const stick = (was) => { if (was) scroll.scrollTop = scroll.scrollHeight; };

    function addRow(it) {
      const was = nearBottom();
      scroll.querySelector(".empty")?.remove();
      const row = document.createElement("div");
      row.className = "row";
      const turn = {id: it.id, question: it.question ?? it.text ?? "", answer: it.answer || "", error: it.error, done: !!it.done, t: it.t};
      const q = document.createElement("button");
      q.type = "button"; q.className = "q"; q.textContent = turn.question;
      q.title = "Show this question and its answer";
      q.onclick = () => {
        if (method !== 2) return;
        reviewed = turn === latest ? null : turn;
        showHistory(false);
        render2();
      };
      const a = document.createElement("div"); a.className = "a";
      renderAnswer(a, turn.answer, turn.error);
      if (!it.done && !it.error) a.classList.add("live");
      row.append(q, a);
      if (partialRow) scroll.insertBefore(row, partialRow); else scroll.append(row);
      rows.set(it.id, { row, a, turn });
      save.disabled = false;
      stick(was);
      return turn;
    }
    function showEmpty() {
      if (!rows.size && !partialRow && !scroll.querySelector(".empty")) {
        const d = document.createElement("div");
        d.className = "empty"; d.textContent = "No questions yet.";
        scroll.append(d);
      }
    }
    function reset() {
      const title = document.createElement("h3");
      title.className = "history-title"; title.textContent = "Conversation";
      scroll.replaceChildren(title);
      rows.clear(); partialRow = null; showEmpty();
      save.disabled = true;
    }
    reset();

    function handle(ev) {
      if (["state", "question", "recording", "case_deleted"].includes(ev.type)) casesSoon();   // The list, up to date.
      // Support starting or stopping is heard also while another case is shown here.
      if (ev.type === "recording" && ev.case_id !== caseId) {
        listening = !!ev.listening; showState();
        if (!listening && msg.textContent.endsWith(SHOWN_HERE)) status("");   // Support stopped: no longer so.
      }
      // The case shown here was deleted elsewhere: show the account's open case instead.
      if (ev.type === "case_deleted" && ev.case_id === caseId && o.onCases && o.onCase) {
        o.onCases().then(async list => {
          if (caseId !== ev.case_id || !list || list.error) return;
          const state = list.open != null ? await o.onCase(list.open) : { case_id: null, items: [] };
          if (caseId === ev.case_id && state && !state.error) handle({ ...state, type: "state", listening });
        }).catch(() => {});
        return;
      }
      if (ev.type !== "state" && ev.case_id != null && ev.case_id !== caseId) return;
      if (ev.mode) answerMode = ev.mode;
      if (ev.sentences) showSentences(ev.sentences);
      const was = nearBottom();
      switch (ev.type) {
        case "state": {
          caseId = ev.case_id;
          connected = true; listening = !!ev.listening; showState();
          draft = ev.draft || "";
          reset();
          latest = reviewed = null;
          for (const item of ev.items || []) latest = addRow(item);
          handle({type: "partial", text: ev.partial || ""});
          held = false;
          view = fresh() ? "said" : answered(latest) ? "answer" : "question";
          stick(true);
          break;
        }
        case "question":
          reviewed = null;   // A question asked brings its answer into view.
          if (!ev.keep_draft) {
            draft = partial = "";
            if (partialRow) { partialRow.remove(); partialRow = null; }
          }
          latest = addRow({ id: ev.id, question: ev.text });
          setView("question"); held = false;
          break;
        case "draft":
        case "partial": {
          const before = said();
          if (ev.type === "draft") { draft = ev.text || ""; partial = ""; }
          else partial = ev.text || "";
          newWords(before);
        }
          if (!draft && !partial) { partialRow?.remove(); partialRow = null; showEmpty(); break; }
          scroll.querySelector(".empty")?.remove();
          if (!partialRow) {   // Shown in the List layout; the other shows it in the question view.
            partialRow = document.createElement("div");
            partialRow.className = "row partial";
            partialRow.innerHTML = '<div class="q"></div><div class="a"></div>';
            scroll.append(partialRow);
          }
          partialRow.firstChild.textContent = said();
          stick(was);
          break;
        case "answer_delta": {
          const r = rows.get(ev.id);
          if (r) {
            if (r.turn === latest && view === "question") setView("answer");   // The answer comes: it has the room.
            r.turn.answer += ev.delta;
            renderAnswer(r.a, r.turn.answer);
            stick(was);
          }
          break;
        }
        case "recording":
          listening = !!ev.listening; showState();
          break;
        case "answer_done": {
          const r = rows.get(ev.id);
          if (r) { r.a.classList.remove("live"); r.turn.done = true; if (r.turn === latest && view === "question") setView("answer"); }
          break;
        }
        case "capture_done":   // The extension captured for the website's question box (or could not).
          captured(ev);
          break;
        case "typing_done":   // A run of Typing ended: typed in full, stopped, or failed.
          if (ev.run && ev.run === typingRun) finishTyping(ev.result || {});
          else if (ev.run && typing) {
            typingEnded.set(ev.run, ev.result || {});
            if (typingEnded.size > 20) typingEnded.delete(typingEnded.keys().next().value);
          }
          break;
        case "answer_error": {
          const r = rows.get(ev.id);
          if (r) {
            r.turn.done = true;
            r.turn.error = ev.error || "Failed";
            if (r.turn === latest && view === "question") setView("answer");
            r.a.classList.remove("live");
            renderAnswer(r.a, r.turn.answer, r.turn.error);
          }
          break;
        }
      }
      updateFooter();
      render2();
    }

    // ---- the bar's buttons ----
    $(".bar").addEventListener("click", (e) => {
      const button = e.target.closest("button[data-a]");
      const a = button?.dataset.a;
      if (a === "history") showHistory(!el.classList.contains("history-open"));
      else if (a === "conv") {
        const hidden = !el.classList.contains("history-hidden");
        setHistoryHidden(hidden); emit({ hideConversation: hidden });
      }
      else if (a === "settings") {
        settings.hidden = !settings.hidden;
        el.classList.toggle("settings-open", !settings.hidden);
        button.setAttribute("aria-expanded", String(!settings.hidden));
      }
      else if (a === "min") {
        minimized = !minimized;
        el.classList.toggle("mini", minimized);
        button.textContent = minimized ? "+" : "–";
        button.title = minimized ? "Expand" : "Minimize";
        applyRect();
      }
      else if (a === "pop") o.onPopout();
      else if (a === "close") o.onClose();
    });

    // ---- drag-anywhere (move) ----
    let drag = null;
    el.addEventListener("pointerdown", async (e) => {
      if (embedded || e.button !== 0 || e.target.closest("button,input,textarea,select,.split,.hsplit,.h,.chip") || e.target === scroll) return;
      // A press on a scroll bar scrolls; it does not move the panel.
      if (e.target.clientWidth && e.offsetX > e.target.clientWidth && e.target.scrollHeight > e.target.clientHeight) return;
      const inBar = !!e.target.closest(".bar");
      if (el.classList.contains("select") && !inBar) return;
      drag = { sx: e.screenX, sy: e.screenY, x: rect.x, y: rect.y };
      el.setPointerCapture(e.pointerId);
      if (mode === "window" && o.beginMove) {
        const currentDrag = drag;
        currentDrag.mover = await o.beginMove();
      }
      if (!inBar) e.preventDefault();
    });
    el.addEventListener("pointermove", (e) => {
      if (!drag || !(e.buttons & 1)) return;
      const dx = e.screenX - drag.sx, dy = e.screenY - drag.sy;
      if (mode === "window") drag.mover && drag.mover(dx, dy);
      else { rect.x = drag.x + dx; rect.y = drag.y + dy; applyRect(); }
    });
    const endDrag = () => { if (drag && mode === "overlay") emit({ rect: { ...rect } }); drag = null; };
    el.addEventListener("pointerup", endDrag);
    el.addEventListener("pointercancel", endDrag);

    // ---- resize (overlay) ----
    let rs = null;
    el.querySelectorAll(".h").forEach(h => {
      h.addEventListener("pointerdown", (e) => {
        e.stopPropagation(); e.preventDefault();
        h.setPointerCapture(e.pointerId);
        rs = { d: h.dataset.h, sx: e.clientX, sy: e.clientY, r: { ...rect } };
      });
      h.addEventListener("pointermove", (e) => {
        if (!rs) return;
        const dx = e.clientX - rs.sx, dy = e.clientY - rs.sy, d = rs.d, r = rs.r;
        let { x, y, w, h: hh } = r;
        if (d.includes("e")) w = r.w + dx;
        if (d.includes("s")) hh = r.h + dy;
        if (d.includes("w")) { w = Math.max(MIN_W, r.w - dx); x = r.x + r.w - w; }
        if (d.includes("n")) { hh = Math.max(MIN_H, r.h - dy); y = r.y + r.h - hh; }
        rect = { x, y, w: Math.max(MIN_W, w), h: Math.max(MIN_H, hh) };
        applyRect();
      });
      const end = () => { if (rs) emit({ rect: { ...rect } }); rs = null; };
      h.addEventListener("pointerup", end);
      h.addEventListener("pointercancel", end);
    });

    // ---- the divider: between questions and answers in the List layout; at the conversation's edge in the other ----
    const sp = $(".split");
    let sd = null;
    sp.addEventListener("pointerdown", (e) => {
      e.stopPropagation(); e.preventDefault();
      sp.setPointerCapture(e.pointerId);
      sd = $(".body").getBoundingClientRect();
    });
    sp.addEventListener("pointermove", (e) => {
      if (!sd) return;
      const at = ((e.clientX - sd.left) / sd.width) * 100;
      if (method === 2) setRail(100 - at); else setSplit(at);
    });
    const endSplit = () => { if (sd) emit(method === 2 ? { rail } : { split }); sd = null; };
    sp.addEventListener("pointerup", endSplit);
    sp.addEventListener("pointercancel", endSplit);

    return {
      handle, setOpacity, setTheme, setMethod, setTextSize, setSpacing, setSplit, setRail, setHistoryHidden, setAutoFit,
      setQuestionSize, setCaptureArea,
      setConnection(ok) { connected = !!ok; showState(); },
      generate: runGenerate, typeNow, status, el,
      stopTyping() { if (typing) o.onType(null); },
      destroy() {
        if (recording) clearInterval(recording.timer);
        fit.disconnect(); el.remove(); style.remove();
        window.removeEventListener("resize", applyRect);
        window.removeEventListener("keydown", onKey, true);
      },
    };
  }

  // A file sent in pieces of base64 text, for a way that carries only JSON: extension messages, and the desktop
  // window's port to Chrome (which takes 1 MB a message). send(piece) answers each piece; the last answer is the result.
  async function sendInParts(file, send, size = 512 * 1024) {
    const upload = Math.random().toString(36).slice(2) + Date.now().toString(36);
    let result = null;
    for (let at = 0; ; at += size) {
      const bytes = new Uint8Array(await file.slice(at, at + size).arrayBuffer());
      let text = "";
      for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const last = at + size >= file.size;
      result = await send({ upload, data: btoa(text), first: at === 0, last, name: file.name || "file", mime: file.type || "" });
      if (!result || result.error || last) return result;
    }
  }

  if (typeof module !== "undefined") module.exports = { conversationText, conversationFile };
  else window.VCPanel = { create, conversationText, sendInParts };
})();
