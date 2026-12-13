/* Shared Q&A panel. Used by: the in-page overlay (content.js), the pop-out
 * window (panel.html) and the server's own Q&A window (/panel).
 *
 *   const p = VCPanel.create({ root, mode, rect, split, opacity, ... });
 *   p.handle(serverEvent)   // state | question | partial | recording | answer_delta | answer_done | answer_error
 *
 * Optional: theme ("dark" | "light"), method (1 | 2, the layout; 2 unless embedded), textSize ({1: px, 2: px},
 * the text of questions and answers in each method), onSentences(n) sets how many sentences an answer has, onType(text) types the question box's text into the page (F8),
 * onDraft(text) hears the question box as it is typed. setHistoryHidden(true) puts the reader's conversation list away.
 * conversationButton puts a Hide conversation button in the bar (historyHidden: hidden at the start), and in a reader
 * window a divider sets the conversation list's width (rail: % of the window); onChange hears {historyHidden} and
 * {rail}. layoutChoice: false keeps the panel in Method 2 and leaves the Method 1 / Method 2 choice out of its
 * settings. F9 is Generate Answer. In "window" mode the
 * panel listens for F8 and F9 itself; on a page, typer.js does and calls p.generate().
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
.panel{position:fixed;display:flex;flex-direction:column;overflow:hidden;color:#e9edf5;
  background:rgba(14,17,24,var(--alpha,1));border:1px solid rgba(255,255,255,calc(.18*var(--alpha,1)));border-radius:10px;
  font:15px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,calc(.45*var(--alpha,1)));
  user-select:none;-webkit-user-select:none;cursor:move;--split:50%}
.panel.window{position:absolute;inset:0;border:0;border-radius:0;box-shadow:none}
/* Transparency is the panel's alpha: 1 is solid, 0 is completely transparent, text included. The
   settings rows stay solid while open, so the slider can always bring it back; so does the title bar
   while the mouse is over it, when the panel is all but gone. */
.panel>.bar,.panel>.body,.panel>.foot{opacity:var(--alpha,1)}
.panel.gone>.bar:hover{opacity:1}
.panel.faint .look{background:rgb(24,28,38)}
.panel.light.faint .look{background:#f4f6f9}
.panel.select{user-select:text;-webkit-user-select:text;cursor:auto}
.bar{display:flex;align-items:center;height:28px;flex:none;background:rgba(140,160,180,.055);
  font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#9fb0c8}
.bar .l{width:var(--split);padding-left:12px;flex:none}
.bar .r{flex:1;padding-left:12px;min-width:0}
.bar .rec{flex:none;padding-right:10px;color:#ff9a9a;letter-spacing:0;text-transform:none;white-space:nowrap}
.bar .rec[hidden]{display:none}
.bar .rec::before{content:"●";margin-right:5px;animation:b 1.6s steps(2) infinite}
.bar .btns{display:flex;gap:2px;padding-right:6px;flex:none}
.bar button{all:unset;cursor:pointer;padding:2px 7px;border-radius:5px;font-size:12px;color:#c7d3e6;
  letter-spacing:0;text-transform:none}
.bar button:hover{background:rgba(255,255,255,.16)}
.bar button.on{background:rgba(59,130,246,.55);color:#fff}
.scroll,.m2 .qtext,.m2 .abox,.m2 .qfull{scrollbar-color:rgba(190,210,220,.38) transparent;scrollbar-width:thin}
.scroll::-webkit-scrollbar,.m2 ::-webkit-scrollbar{width:8px}
.scroll::-webkit-scrollbar-track,.m2 ::-webkit-scrollbar-track{background:transparent}
.scroll::-webkit-scrollbar-thumb,.m2 ::-webkit-scrollbar-thumb{background:rgba(190,210,220,.38);border-radius:8px}
.foot{flex:none;display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:6px 12px;
  border-top:1px solid rgba(180,200,210,.18);background:rgba(140,160,180,.05)}
.foot[hidden]{display:none}
.foot button{background:rgba(130,175,165,.18);border:1px solid rgba(170,210,200,.38);
  color:inherit;font:inherit;font-size:12px;padding:4px 10px;border-radius:5px;cursor:pointer}
.foot button:disabled{opacity:.45;cursor:default}
.foot output{font-size:12px;max-width:45%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.foot .gen[hidden],.askf[hidden]{display:none}
.askf{flex:1;display:flex;gap:6px;min-width:0;margin:0}
.askbox{position:relative;flex:1;min-width:0;height:28px;z-index:5}
.askf textarea{position:absolute;left:0;right:0;bottom:0;height:28px;resize:none;overflow-y:hidden;line-height:18px;
  margin:0;display:block;background:rgba(0,0,0,.28);border:1px solid rgba(170,210,200,.32);border-radius:5px;
  color:inherit;font:inherit;font-size:13px;padding:4px 8px;outline:none;user-select:text;-webkit-user-select:text;cursor:text}
.askf textarea:focus{border-color:rgba(150,200,255,.75)}
.askf textarea::placeholder{color:rgba(200,215,230,.55)}
.panel.mini .body,.panel.mini .foot,.panel.mini .h,.panel.mini .look{display:none}
.look{flex:none;display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:5px 12px;font-size:12px;
  border-bottom:1px solid rgba(180,200,210,.18);background:rgba(140,160,180,.05);cursor:auto}
.look[hidden]{display:none}
.look .seg{display:flex;border:1px solid rgba(170,210,200,.38);border-radius:5px;overflow:hidden}
.look .seg button{all:unset;cursor:pointer;padding:2px 9px;font-size:12px}
.look .seg button.on{background:rgba(59,130,246,.55);color:#fff}
.look label{display:flex;align-items:center;gap:6px}
.look input{width:110px;accent-color:#60a5fa;cursor:pointer}
.look output{min-width:3.2em;font-variant-numeric:tabular-nums}
.look small{opacity:.75}
.look select{font:inherit;font-size:12px;color:inherit;background:rgba(0,0,0,.25);border:1px solid rgba(170,210,200,.38);border-radius:5px;padding:1px 4px}
.panel.light .look select{background:#fff;border-color:rgba(47,111,222,.35)}
.look select option{color:#18202c}
.askf textarea.tall{background:rgb(20,24,33);box-shadow:0 -6px 22px rgba(0,0,0,.45)}
.panel.light .askf textarea.tall{background:#fff;box-shadow:0 -6px 22px rgba(0,0,0,.18)}
.embedded .askf textarea.tall{background:#fff}
.foot kbd{font:600 10px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;margin-left:6px;padding:2px 4px;
  border:1px solid currentColor;border-radius:3px;opacity:.65;vertical-align:1px}
.foot .typ.on{background:rgba(239,120,100,.3);border-color:rgba(255,150,130,.6)}
.foot .typ[hidden]{display:none}
.panel.seethru .q,.panel.seethru .a,.panel.seethru .bar,.panel.seethru .look,.panel.seethru .empty{text-shadow:0 1px 2px rgba(0,0,0,.9),0 0 6px rgba(0,0,0,.6)}
.panel.light{color:#18202c;background:rgba(248,249,251,var(--alpha,1));border-color:rgba(20,30,45,calc(.2*var(--alpha,1)));box-shadow:0 8px 30px rgba(0,0,0,calc(.18*var(--alpha,1)))}
.panel.light .bar{background:rgba(20,40,70,.05);color:#4d5c72}
.panel.light .bar button{color:#33445c}
.panel.light .bar button:hover{background:rgba(20,40,70,.1)}
.panel.light .bar button.on,.panel.light .look .seg button.on{background:#2f6fde;color:#fff}
.panel.light .bar .rec{color:#c23b30}
.panel.light .q{color:#46556b}
.panel.light .a{color:#0d141d}
.panel.light .a.err{color:#c23b30}
.panel.light .row{border-color:rgba(20,30,45,.09)}
.panel.light .empty{color:#5d6a7c}
.panel.light .split::after{background:rgba(20,30,45,.18)}
.panel.light .foot,.panel.light .look{border-color:rgba(20,30,45,.12);background:rgba(20,40,70,.035)}
.panel.light .foot button{background:rgba(47,111,222,.1);border-color:rgba(47,111,222,.35)}
.panel.light .look .seg{border-color:rgba(47,111,222,.35)}
.panel.light .askf textarea{background:rgba(255,255,255,.85);border-color:rgba(20,30,45,.22)}
.panel.light .askf textarea::placeholder{color:rgba(40,55,75,.5)}
.panel.light .scroll,.panel.light.scroll,.panel.light .m2 .qtext,.panel.light .m2 .abox,.panel.light .m2 .qfull{scrollbar-color:rgba(30,45,65,.3) transparent}
.panel.light.seethru .q,.panel.light.seethru .a,.panel.light.seethru .bar,.panel.light.seethru .look,.panel.light.seethru .empty{text-shadow:0 0 2px #fff,0 0 6px rgba(255,255,255,.9)}
.embedded .askf textarea{background:#fff;border-color:#bccac0}
.panel.embedded{position:relative;inset:auto;height:100%;border:0;border-radius:0;box-shadow:none;
  background:#fff;color:#19342b;cursor:auto;user-select:text}
.embedded .bar{height:36px;background:#f4f7f4;color:#50645a}
.embedded .btns,.embedded .split,.embedded .h{display:none}
.embedded .rec{color:#ac3c32}
.embedded .q{color:#394a42}.embedded .a{color:#182c24}
.embedded .a.err{color:#ac3c32}.embedded .row{border-color:#e4e8e2}
.embedded .empty{color:#65736b}.embedded .foot button{background:#e5f1eb}
.body{position:relative;flex:1;min-height:0}
.scroll{position:absolute;inset:0;overflow-y:auto;scrollbar-width:thin}
.row{display:grid;grid-template-columns:var(--split) 1fr;border-bottom:1px solid rgba(255,255,255,.07)}
.q,.a{padding:8px 12px;white-space:pre-wrap;word-break:break-word;font-size:var(--fs1,15px)}
.q{color:#aab8cf}
.a{color:#fff;font-weight:500}
.a.err{color:#ff8c8c}
.a.live::after{content:"▍";opacity:.7;animation:b 1s steps(2) infinite}
.row.partial .q{font-style:italic;opacity:.65}
.empty{padding:14px;color:#7f8ea6;font-size:13px}
@keyframes b{50%{opacity:0}}
/* Method 2: one question and its answer, in the text size chosen (it never shrinks; what does not fit
   scrolls). While the other person talks the question fills the panel; once it is asked, it shrinks to
   one line ("…" drops it down in full) and the answer is shown below it. */
.m2{display:none}
.panel.method2 .scroll,.panel.method2 .split{display:none}
.panel.method2 .m2{position:absolute;inset:0;display:flex;flex-direction:column}
.panel.method2 .bar .r{display:none}
.panel.method2 .bar .l{flex:1;width:auto}
.m2 .qbox{position:relative;flex:1;min-height:0;display:flex}
.m2 .qtext{flex:1;min-width:0;overflow-x:hidden;overflow-y:auto;padding:10px 14px;line-height:1.35;white-space:pre-wrap;word-break:break-word;color:#e3eaf5;font-size:var(--fs2,26px)}
.m2 .qtext.wait{color:#7f8ea6;font-size:13px}
.m2 .more{all:unset;display:none;flex:none;align-items:center;padding:0 12px;cursor:pointer;font-size:17px;line-height:1;color:#c7d3e6;border-radius:5px}
.m2 .more:hover{background:rgba(255,255,255,.16)}
.m2 .qbox.open .more{background:rgba(59,130,246,.55);color:#fff}
.m2 .qfull{position:absolute;left:0;right:0;top:100%;z-index:4;max-height:0;overflow-x:hidden;overflow-y:auto;padding:0 14px;
  background:rgb(20,24,33);box-shadow:0 10px 22px rgba(0,0,0,.45);color:#e3eaf5;font-size:var(--fs2,26px);line-height:1.35;
  white-space:pre-wrap;word-break:break-word;transition:max-height .18s ease-out,padding .18s ease-out;cursor:auto;user-select:text;-webkit-user-select:text}
.m2 .qbox.open .qfull{max-height:var(--qmax,200px);padding:10px 14px}
.m2 .abox{display:none;flex:1;min-height:0;overflow-x:hidden;overflow-y:auto;padding:10px 14px;line-height:1.35;
  white-space:pre-wrap;word-break:break-word;color:#fff;font-weight:500;font-size:var(--fs2,26px)}
.m2 .abox.err{color:#ff8c8c}
.m2 .abox.live::after{content:"▍";opacity:.7;animation:b 1s steps(2) infinite}
.panel.answering .m2 .qbox{flex:none;height:34px;align-items:stretch;border-bottom:1px solid rgba(255,255,255,.12)}
.panel.answering .m2 .qtext{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;align-self:center;padding:0 6px 0 14px;font-size:15px;color:#aab8cf}
.panel.answering .m2 .more{display:flex}
.panel.answering .m2 .abox{display:block}
.panel.light .m2 .qtext,.panel.light .m2 .qfull{color:#1d2735}
.panel.light.answering .m2 .qtext{color:#46556b}
.panel.light .m2 .qtext.wait{color:#5d6a7c}
.panel.light .m2 .abox{color:#0d141d}
.panel.light .m2 .abox.err{color:#c23b30}
.panel.light .m2 .more{color:#33445c}
.panel.light .m2 .more:hover{background:rgba(20,40,70,.1)}
.panel.light .m2 .qbox.open .more{background:#2f6fde;color:#fff}
.panel.light .m2 .qfull{background:#fff;box-shadow:0 10px 22px rgba(0,0,0,.16)}
.panel.light.answering .m2 .qbox{border-color:rgba(20,30,45,.12)}
.panel.seethru .m2 .qtext,.panel.seethru .m2 .abox{text-shadow:0 1px 2px rgba(0,0,0,.9),0 0 6px rgba(0,0,0,.6)}
.panel.light.seethru .m2 .qtext,.panel.light.seethru .m2 .abox{text-shadow:0 0 2px #fff,0 0 6px rgba(255,255,255,.9)}
.split{position:absolute;top:0;bottom:0;left:var(--split);width:11px;margin-left:-5px;cursor:col-resize;z-index:2}
.split::after{content:"";position:absolute;left:5px;top:0;bottom:0;width:1px;background:rgba(255,255,255,.22)}
.split:hover::after{background:#60a5fa;width:2px;left:4px}
.h{position:absolute;z-index:3}
.h.n,.h.s{left:10px;right:10px;height:8px;cursor:ns-resize}.h.n{top:-3px}.h.s{bottom:-3px}
.h.e,.h.w{top:10px;bottom:10px;width:8px;cursor:ew-resize}.h.e{right:-3px}.h.w{left:-3px}
.h.ne,.h.nw,.h.se,.h.sw{width:16px;height:16px}
.h.ne{top:-3px;right:-3px;cursor:nesw-resize}.h.sw{bottom:-3px;left:-3px;cursor:nesw-resize}
.h.nw{top:-3px;left:-3px;cursor:nwse-resize}.h.se{bottom:-3px;right:-3px;cursor:nwse-resize}
/* Only answer content supports markup; transcripts and service errors are ordinary text. */
.panel{--answer-accent:#b2e887;--code-bg:rgba(162,186,215,.12)}
.panel.light,.panel.embedded{--answer-accent:#276739;--code-bg:rgba(68,111,85,.09)}
.a,.m2 .abox{white-space:normal;line-height:1.55;overflow-wrap:anywhere}
.answer-block{margin:0;white-space:pre-line}
.answer-block + .answer-block{margin-top:.55em}
ul.answer-block,ol.answer-block{padding-inline-start:1.45em}
.answer-block li+li{margin-top:.32em}
.answer-block strong,.answer-block li::marker{font-weight:700;color:var(--answer-accent)}
h4.answer-block{font-size:1em;color:var(--answer-accent)}
.answer-block code{font:500 .85em/1.45 ui-monospace,Consolas,monospace;background:var(--code-bg);
  border:1px solid rgba(127,149,140,.35);border-radius:.32em;padding:.04em .28em;white-space:pre-wrap}
.answer-error{display:block;color:#ffaaa3}.light .answer-error{color:#982d29}
/* A fenced block (three backticks before and after): program code, kept line for line in a monospaced box that scrolls sideways. */
pre.answer-code{white-space:pre;overflow-x:auto;overflow-wrap:normal;tab-size:4;padding:.6em .8em;border-radius:.4em;
  background:var(--code-bg);border:1px solid rgba(127,149,140,.35);font:500 .82em/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  user-select:text;-webkit-user-select:text;cursor:text}
pre.answer-code code{font:inherit;background:none;border:0;padding:0;white-space:inherit}
.panel.reader{container-type:inline-size}
.panel.reader.method2{--rail:clamp(195px,26%,310px);--paper:#1b222b;--rail-bg:#151c23;
  --reading-ink:#edf1f3;--reading-muted:#b1bfca;--edge:rgba(159,178,180,.2);--question-accent:#8cc9c1;
  --answer-accent:#b2e887;--code-bg:rgba(162,186,215,.12);background:var(--paper);color:var(--reading-ink)}
.panel.reader.light.method2{--paper:#f8faf8;--rail-bg:#eef3f1;--reading-ink:#172821;--reading-muted:#52645d;
  --question-accent:#247166;--edge:#ccd8d1;--answer-accent:#276739;--code-bg:rgba(68,111,85,.09)}
.reader.method2 .bar{background:var(--rail-bg);color:var(--reading-muted);border-bottom:1px solid var(--edge)}
.reader.method2 .body{display:grid;grid-template-columns:minmax(0,1fr) var(--rail)}
.reader.method2 .m2{position:relative;grid-column:1;grid-row:1;min-width:0;min-height:0}
.reader.method2 .scroll{position:relative;inset:auto;display:block;grid-column:2;grid-row:1;min-width:0;
  background:var(--rail-bg);border-inline-start:1px solid var(--edge);padding:10px;overflow:auto}
.reader.method2 .scroll .empty{color:var(--reading-muted)}
.reader .history-title{display:none}
.reader.method2 .history-title{display:block;position:sticky;top:-10px;z-index:1;background:var(--rail-bg);
  color:var(--reading-muted);font:600 12px/1.4 system-ui,sans-serif;margin:-10px -10px 8px;padding:7px 10px;border-bottom:1px solid var(--edge)}
.reader button.q{font:inherit;text-align:start;background:none;border:0}
.reader.method2 .row{display:flex;flex-direction:column;align-items:flex-start;gap:6px;border:0;margin:0 0 12px}
.reader.method2 .row .q,.reader.method2 .row .a{max-width:96%;font:400 12px/1.45 system-ui,sans-serif;
  padding:7px 9px;border-radius:7px;border:1px solid var(--edge);color:var(--reading-ink);text-align:left}
.reader.method2 .row .q{background:rgba(116,177,167,.13);cursor:pointer}
.reader.method2 .row button.q:hover,.reader.method2 .row button.q:focus-visible{border-color:var(--question-accent)}
.reader.method2 .row .a{align-self:flex-end;background:rgba(143,161,185,.08)}
.reader.method2 .row strong,.reader.method2 .row li::marker{font-weight:600;color:inherit}
.reader.method2 .row .a:empty:not(.live){display:none}
.reader.method2 .m2 .qtext,.reader.method2 .m2 .qfull,.reader.method2 .m2 .abox{color:var(--reading-ink)}
.reader.method2 .m2 .qtext.wait{color:var(--reading-muted)}
.reader.method2 .m2 .abox{font-weight:400;padding:12px 18px 18px;line-height:1.58}
.embedded.reader.method2 .m2 .abox,.embedded.reader.method2 .m2 .qtext:not(.wait){font-size:17px}
.reader.method2.answering .m2 .qbox{height:auto;max-height:34%;padding:10px 12px;border-color:var(--edge)}
.reader.method2.answering .m2 .qtext{align-self:stretch;white-space:pre-wrap;overflow:auto;font-size:clamp(16px,var(--fs2),26px);font-weight:650;
  border-inline-start:3px solid var(--question-accent);padding:0 5px 0 9px}
.embedded.reader.method2.answering .m2 .qtext{font-size:18px}
.reader.method2 .m2 .more,.reader.method2 .m2 .qfull{display:none}
.reader.method2 .foot{border-color:var(--edge);background:var(--rail-bg)}
.reader.method2 .foot button{background:rgba(116,177,167,.15);color:var(--reading-ink)}
.bar .history-toggle{display:none}
.panel:not(.method2) .bar [data-a="conversation"]{display:none}
/* A reader window: the divider between the answer and the conversation list sets the list's width. */
.panel.reader.method2:not(.embedded):not(.history-hidden) .split{display:block;left:calc(100% - var(--rail))}
/* Conversation hidden: the answer takes the whole width, and History does not show it either. */
.reader.method2.history-hidden .body{grid-template-columns:minmax(0,1fr)}
.reader.method2.history-hidden .scroll{display:none}
@container(max-width:650px){
  .reader.method2 .body{display:block}
  .reader.method2 .m2,.reader.method2.history-open .scroll{position:absolute;inset:0}
  .reader.method2 .scroll,.reader.method2.history-open .m2{display:none}
  .reader.method2.history-open .scroll{display:block;border:0}
  .reader.method2 .bar .history-toggle{display:block;color:var(--reading-ink);padding:4px 10px}
  .reader.method2.history-hidden .bar .history-toggle,.reader.method2.history-hidden .scroll{display:none}
  .panel.reader.method2:not(.embedded):not(.history-hidden) .split{display:none}
}

`;

  const MIN_W = 260, MIN_H = 120;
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
    const root = o.root;
    const style = document.createElement("style");
    style.textContent = CSS;
    const el = document.createElement("div");
    el.className = "panel " + mode;
    el.classList.toggle("reader", !!o.reader);
    el.innerHTML = `
      <div class="bar" data-nodrag-text>
        <div class="l">Question</div><div class="r">Answer</div>
        <div class="rec" hidden title="The other person's audio is being turned into text">Transcribing</div>
        ${o.reader ? '<button class="history-toggle" data-a="history" aria-expanded="false">History</button>' : ""}
        <div class="btns">
          ${o.conversationButton ? '<button data-a="conversation" aria-pressed="false">Hide conversation</button>' : ""}
          <button data-a="select" title="Text-select mode (drag-to-move is off)">Aa</button>
          ${mode !== "embedded" ? (o.layoutChoice === false ? '<button data-a="method" title="Text size and answer length">⚙</button>'
            : '<button data-a="method" title="Method settings: how questions and answers are laid out">M2</button>') : ""}
          ${mode !== "embedded" ? '<button data-a="look" title="Light or dark, and transparency">◐</button>' : ""}
          ${mode === "overlay" ? '<button data-a="min" title="Minimize">–</button>' : ""}
          <button data-a="clear" title="Delete this case">⌫</button>
          ${mode === "overlay" && o.onPopout ? '<button data-a="pop" title="Pop out to own window">⧉</button>' : ""}
          ${o.onClose ? '<button data-a="close" title="Close">✕</button>' : ""}
        </div>
      </div>
      ${mode !== "embedded" ? `<div class="look meth" hidden>
        ${o.layoutChoice === false ? "" : '<div class="seg" role="group" aria-label="Method"><button data-method="1">Method 1</button><button data-method="2">Method 2</button></div>'}
        <label class="size" title="The text of the questions and answers, in this method. It never shrinks; what does not fit scrolls.">Text size
          <input type="range" min="12" max="48" step="1" aria-label="Text size"><output></output></label>
        ${o.onSentences ? `<label title="How many sentences an answer has. It applies to your account, in every window.">Answer
          <select aria-label="Sentences in an answer">${Array.from({ length: MAX_SENTENCES }, (_, i) =>
            `<option value="${i + 1}">${i + 1} sentence${i ? "s" : ""}</option>`).join("")}</select></label>` : ""}
        <small></small>
      </div>
      <div class="look tone" hidden>
        <div class="seg" role="group" aria-label="Theme"><button data-theme="dark">Dark</button><button data-theme="light">Light</button></div>
        <label title="100%: solid. 0%: completely transparent.">Transparency <input type="range" min="0" max="100" step="1" aria-label="Transparency"><output></output></label>
        ${mode === "window" && !o.transparentWindow ? "<small>Chrome draws this window on a solid background.</small>" : ""}
      </div>` : ""}
      <div class="body"><div class="scroll"></div><div class="split"></div>
        <div class="m2"><div class="qbox"><div class="qtext"></div><button type="button" class="more" title="Show the whole question">…</button><div class="qfull"></div></div><div class="abox"></div></div></div>
      <div class="foot" hidden><form class="askf" hidden><div class="askbox"><textarea aria-label="Question" rows="1"
        placeholder="Type a question… (Shift+Enter: new line)" maxlength="20000" autocomplete="off" spellcheck="true"></textarea></div><button
        type="submit">Ask</button></form><button type="button" class="typ" hidden
        title="Type the question box's text into the page like a person, then stop (F8 · F8 or Esc stops it early)"><span>Typing</span><kbd>F8</kbd></button><button
        type="button" class="gen" title="Generate Answer (F9)"><span>Generate Answer</span><kbd>F9</kbd></button><button
        type="button" class="save" title="Save the questions and answers as a text file" disabled>Save as text</button><output role="status"></output></div>
      ${mode === "overlay" ? ["n", "s", "e", "w", "ne", "nw", "se", "sw"].map(d => `<div class="h ${d}" data-h="${d}"></div>`).join("") : ""}`;
    root.append(style, el);

    const scroll = el.querySelector(".scroll");
    const rows = new Map();
    let partialRow = null, caseId = null, draft = "", partial = "", answerMode = "current";
    const foot = el.querySelector(".foot");
    const live = el.querySelector(".rec");   // Shown for as long as the call is being transcribed.
    const generate = foot.querySelector(".gen");
    const askForm = foot.querySelector(".askf"), askInput = askForm.querySelector("textarea");
    const typ = foot.querySelector(".typ"), out = foot.querySelector("output");
    // Save as text: the questions and answers on screen, downloaded as a .txt file.
    const save = foot.querySelector(".save");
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
    askForm.hidden = !o.onAsk;
    typ.hidden = !o.onType;
    const status = (text) => { out.textContent = text || ""; out.title = text || ""; };
    function updateFooter() {
      const showGenerate = !!o.onGenerate && (answerMode === "manual" || !!draft);
      generate.hidden = !showGenerate;
      foot.hidden = !showGenerate && !o.onAsk && !o.onType;
      generate.disabled = generating || caseId == null || (!draft && answerMode !== "manual");
      askForm.querySelector("button").disabled = asking;
      typ.classList.toggle("on", typing);
      typ.firstChild.textContent = typing ? "Stop typing" : "Typing";
    }
    // Typing a question. Keys stay in the box, so the call page's shortcuts (mute, camera…) do not fire.
    for (const type of ["keydown", "keyup", "keypress"]) askInput.addEventListener(type, e => e.stopPropagation());
    const sendDraft = () => o.onDraft?.(askInput.value);   // At once, so F8 right after typing has it.
    // A question of several lines: the box grows upward over the panel, which keeps its layout.
    function grow() {
      askInput.style.height = "28px";
      const max = Math.max(28, el.clientHeight - 40);
      const want = askInput.scrollHeight + 2;
      askInput.style.height = Math.min(want, max) + "px";
      askInput.style.overflowY = want > max ? "auto" : "hidden";
      askInput.classList.toggle("tall", want > 30);
    }
    askInput.addEventListener("input", () => { sendDraft(); grow(); });
    askInput.addEventListener("keydown", e => {   // Enter asks; Shift+Enter is a new line.
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); askForm.requestSubmit(); }
    });
    askForm.addEventListener("submit", async e => {
      e.preventDefault();
      const text = askInput.value.trim();
      if (!text || asking) return;
      asking = true; updateFooter();
      status("");
      try {
        const result = await o.onAsk(text, caseId);
        if (!result || result.error) throw new Error(result?.error || "Connection lost");
        askInput.value = ""; sendDraft(); grow();
      } catch (err) { status(err.message); }
      finally { asking = false; updateFooter(); askInput.focus(); }
    });
    updateFooter();   // The question box shows before the first event from the server.
    generate.onclick = async () => {
      generating = true;
      updateFooter();
      status("");
      asked(true);   // Method 2: the answer comes to the front at once.
      try {
        const result = await o.onGenerate(caseId);
        if (!result || result.error) throw new Error(result?.error || "Connection lost");
      } catch (err) { status(err.message); asked(false); }
      finally { generating = false; updateFooter(); }
    };
    function runGenerate() {   // F9: the same as pressing the button, when it can be pressed.
      if (generating) return;
      if (!o.onGenerate || generate.hidden || generate.disabled) { status("Nothing is waiting for an answer yet."); return; }
      generate.click();
    }

    // Typing keeps the page's text box focused: the button does not take the focus when pressed.
    typ.addEventListener("mousedown", e => e.preventDefault());
    // One run types what is in the box when it is pressed, and then stops. Text added to the box
    // later is not typed until Typing is pressed again.
    let typingRun = null, typingDone = null;
    const finishTyping = result => typingDone?.(result);
    async function typeNow() {
      if (typing) {   // Pressed again while typing: stop.
        o.onType(null);
        setTimeout(() => finishTyping({ stopped: true }), 3000);   // In case the page never says it stopped.
        return;
      }
      const text = askInput.value.trim();
      if (!text) { status("Type a question first."); askInput.focus(); return; }
      const fromBox = root.activeElement === askInput;
      typing = true; updateFooter(); status("");
      let result;
      try {
        const started = await o.onType(text);
        if (!started) throw new Error("Connection lost");
        if (!started.started) result = started;
        else { typingRun = started.run; result = await new Promise(resolve => { typingDone = resolve; }); }
      } catch (err) { result = { error: err.message }; }
      typingRun = typingDone = null; typing = false; updateFooter();
      if (result.error) status(result.error);
      if (result.ok) {
        // Typed in full: it stops, and the box is emptied for the next question. Keys go back to the
        // box if Typing was pressed from it, not to the page.
        askInput.value = ""; sendDraft(); grow();
        if (fromBox) askInput.focus();
      }
    }
    typ.onclick = typeNow;
    if (mode === "window") {   // In its own window the keys reach only this page.
      window.addEventListener("keydown", e => {
        if (e.repeat || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
        if (e.key === "F8" && o.onType) { e.preventDefault(); typeNow(); }
        else if (e.key === "F9") { e.preventDefault(); runGenerate(); }
        else if (e.key === "Escape" && typing) o.onType(null);
      }, true);
    }
    let rect = Object.assign({ x: null, y: null, w: 640, h: 300 }, o.rect || {});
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
      rect.y = clamp(rect.y, 0, vh - 28);
      Object.assign(el.style, { left: rect.x + "px", top: rect.y + "px", width: rect.w + "px", height: minimized ? "30px" : rect.h + "px" });
      if (askInput.classList.contains("tall")) grow();
    }
    function setSplit(value) {
      split = clamp(Number.isFinite(value) ? value : 50, 12, 88);
      el.style.setProperty("--split", split + "%");
    }
    // The reader's conversation list, as a % of the panel's width. Until it is set, the layout's own width.
    let rail = null;
    function setRail(value) {
      if (!Number.isFinite(value) || value <= 0) return;
      rail = Math.round(clamp(value, 15, 65) * 10) / 10;
      el.style.setProperty("--rail", rail + "%");
    }
    const look = el.querySelector(".look.tone"), range = look?.querySelector("input"), rangeOut = look?.querySelector("output");
    const methRow = el.querySelector(".look.meth");
    let theme = "dark";
    function setOpacity(v) {
      if (mode === "embedded") return;
      const n = v == null || v === "" ? NaN : Number(v);
      const alpha = Number.isFinite(n) ? clamp(n, 0, 1) : 1;
      el.style.setProperty("--alpha", String(alpha));
      el.classList.toggle("seethru", (mode === "overlay" || o.transparentWindow) && alpha < 0.55);
      el.classList.toggle("faint", alpha < 0.5);
      el.classList.toggle("gone", alpha < 0.2);
      if (range) { range.value = String(Math.round(alpha * 100)); rangeOut.textContent = range.value + "%"; }
    }
    function setTheme(t) {
      theme = t === "light" ? "light" : "dark";
      if (mode !== "embedded") el.classList.toggle("light", theme === "light");
      look?.querySelectorAll("[data-theme]").forEach(b => b.classList.toggle("on", b.dataset.theme === theme));
      if (mode === "window" && !o.transparentWindow) {
        document.body.style.background = theme === "light" ? "#eef1f5" : "#0b0d12";
        document.documentElement.style.colorScheme = theme;
      }
    }
    if (look) {
      look.addEventListener("click", e => {
        const t = e.target.closest("[data-theme]")?.dataset.theme;
        if (t && t !== theme) { setTheme(t); emit({ theme: t }); }
      });
      for (const type of ["keydown", "keyup", "keypress"]) look.addEventListener(type, e => e.stopPropagation());
      range?.addEventListener("input", () => { setOpacity(range.value / 100); emit({ opacity: range.value / 100 }); });
      look.addEventListener("pointerdown", e => e.stopPropagation());   // Sliding is not dragging the panel.
    }
    if (methRow) {
      methRow.addEventListener("click", e => {
        const m = +e.target.closest("[data-method]")?.dataset.method;
        if (m && m !== method) { setMethod(m); emit({ method: m }); }
      });
      methRow.addEventListener("pointerdown", e => e.stopPropagation());
    }

    // ---- Method 2: the question being said, or the last question asked and its answer ----
    const body = el.querySelector(".body"), m2 = el.querySelector(".m2");
    const qbox = m2.querySelector(".qbox"), qtext = m2.querySelector(".qtext"), more = m2.querySelector(".more");
    const qfull = m2.querySelector(".qfull"), abox = m2.querySelector(".abox"), heading = el.querySelector(".bar .l");
    const historyToggle = el.querySelector(".history-toggle");
    let reviewed = null;
    function showHistory(open) {
      el.classList.toggle("history-open", open);
      if (historyToggle) {
        historyToggle.textContent = open ? "Back to answer" : "History";
        historyToggle.setAttribute("aria-expanded", String(open));
      }
    }
    // Hide conversation (reader): the list of questions and answers is put away, and the answer has the room.
    const conversationButton = el.querySelector('.bar [data-a="conversation"]');
    function setHistoryHidden(hidden) {
      el.classList.toggle("history-hidden", !!hidden);
      if (hidden) showHistory(false);
      if (conversationButton) {
        conversationButton.textContent = hidden ? "Show conversation" : "Hide conversation";
        conversationButton.setAttribute("aria-pressed", String(!!hidden));
        conversationButton.title = hidden ? "Show the list of earlier questions and answers beside the answer"
          : "Hide the list of earlier questions and answers beside the answer";
      }
    }
    let method = mode === "embedded" ? 1 : 2;
    let latest = null;        // The last question asked: { id, question, answer, error, done }.
    let view = "q";           // "q": the question fills the panel. "a": one line of question, the answer large.
    let pending = false, pendingTimer = null, before = "q";   // Generate Answer pressed; its question is on its way.
    const said = () => [draft, partial].filter(Boolean).join(" ");
    const METHODS = { 1: "Every question and answer, side by side in a list.",
      2: "The question fills the panel while it is said. Generate Answer shows the answer large." };
    function setMethod(m) {
      method = mode === "embedded" ? (o.reader ? 2 : 1) : o.layoutChoice === false ? 2 : +m === 1 ? 1 : 2;
      el.classList.toggle("method2", method === 2);
      const btn = el.querySelector('.bar [data-a="method"]');
      if (btn && o.layoutChoice !== false) btn.textContent = "M" + method;
      methRow?.querySelectorAll("[data-method]").forEach(b => b.classList.toggle("on", +b.dataset.method === method));
      if (methRow) methRow.querySelector("small").textContent = o.layoutChoice === false ? "" : METHODS[method];
      if (method === 1) { scroll.scrollTop = scroll.scrollHeight; heading.textContent = "Question"; }
      if (sizeRange) setTextSize(textSize);
      render2();
    }
    // Generate Answer pressed (on) or failed (off). If no question comes of it, the view is as before.
    function asked(on) {
      if (!on && !pending) return;
      if (on && method !== 2) return;
      clearTimeout(pendingTimer);
      pending = on;
      if (on) { before = view; view = "a"; pendingTimer = setTimeout(() => asked(false), 15000); }
      else view = before;
      render2();
    }
    function render2() {
      if (method !== 2) return;
      const now = said();
      const current = reviewed || latest;
      // Nothing being said now: the last answer, if there is one, rather than an empty panel.
      const showing = reviewed || pending || latest && (view === "a" || !now) ? "a" : "q";
      el.classList.toggle("answering", showing === "a");
      heading.textContent = showing === "a" ? "Answer" : "Question";
      if (showing === "q") {
        // The newest words stay in view, unless the question was scrolled back to read it.
        const end = !el.classList.contains("q-shown") || qtext.scrollHeight - qtext.scrollTop - qtext.clientHeight < 40;
        qbox.classList.remove("open");
        qtext.classList.toggle("wait", !now);
        qtext.textContent = now || "Waiting for the other person to talk…";
        if (end) qtext.scrollTop = qtext.scrollHeight;
      } else {
        const waiting = pending && !reviewed;
        const question = waiting ? now || latest?.question || "" : current.question;
        qtext.classList.remove("wait");
        qtext.textContent = question;
        qfull.textContent = question;
        const it = waiting ? null : current;
        renderAnswer(abox, it?.answer || "", it?.error);
        abox.classList.toggle("err", !!it?.error);
        abox.classList.toggle("live", !it || !it.done);
        if (!el.classList.contains("a-shown") || answerId !== it?.id) abox.scrollTop = 0;   // A new answer is read from its start.
        answerId = it?.id;
      }
      el.classList.toggle("q-shown", showing === "q");
      el.classList.toggle("a-shown", showing === "a");
    }
    let answerId = null;

    // Text size of the questions and answers, one for each method. It is never made smaller to fit.
    const TEXT = { 1: [12, 32, 15], 2: [12, 48, 26] };   // min, max, default (px)
    let textSize = { 1: TEXT[1][2], 2: TEXT[2][2] };
    const sizeRange = methRow?.querySelector(".size input"), sizeOut = methRow?.querySelector(".size output");
    function setTextSize(sizes) {
      for (const m of [1, 2]) {
        const v = Math.round(Number(sizes?.[m]));
        textSize[m] = Number.isFinite(v) ? clamp(v, TEXT[m][0], TEXT[m][1]) : textSize[m];
        el.style.setProperty("--fs" + m, textSize[m] + "px");
      }
      if (sizeRange) {
        sizeRange.min = TEXT[method][0]; sizeRange.max = TEXT[method][1];
        sizeRange.value = textSize[method]; sizeOut.textContent = textSize[method] + " px";
      }
    }
    sizeRange?.addEventListener("input", () => {
      setTextSize({ ...textSize, [method]: +sizeRange.value });
      emit({ textSize: { ...textSize } });
    });

    // How many sentences an answer has: the account's own setting, kept on the service device.
    const sentencePick = methRow?.querySelector("select");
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
      } catch (err) { status(err.message); showSentences(sentences); }
    });
    for (const type of ["keydown", "keyup", "keypress"]) methRow?.addEventListener(type, e => e.stopPropagation());
    more.addEventListener("click", () => {
      const open = !qbox.classList.contains("open");
      if (open) qbox.style.setProperty("--qmax", Math.max(60, body.clientHeight - qbox.offsetHeight) + "px");
      qbox.classList.toggle("open", open);
      more.title = open ? "Hide the whole question" : "Show the whole question";
    });
    // A click anywhere else in the panel folds the question back up.
    el.addEventListener("pointerdown", e => {
      if (qbox.classList.contains("open") && !e.target.closest(".qfull,.more")) qbox.classList.remove("open");
    }, true);

    applyRect(); setSplit(o.split); setRail(o.rail); setHistoryHidden(o.historyHidden); setOpacity(o.opacity == null ? 0.85 : o.opacity); setTheme(o.theme);
    setTextSize(o.textSize); showSentences(3);
    setMethod(o.method ?? 2);
    if (mode === "overlay") window.addEventListener("resize", applyRect);
    if (mode === "window") window.addEventListener("resize", grow);

    // ---- rendering ----
    const nearBottom = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 60;
    const stick = (was) => { if (was) scroll.scrollTop = scroll.scrollHeight; };

    function addRow(it) {
      const was = nearBottom();
      scroll.querySelector(".empty")?.remove();
      const row = document.createElement("div");
      row.className = "row";
      const turn = {id: it.id, question: it.question ?? it.text ?? "", answer: it.answer || "", error: it.error, done: !!it.done, t: it.t};
      const q = document.createElement(o.reader ? "button" : "div"); q.className = "q"; q.textContent = turn.question;
      if (o.reader) {
        q.type = "button";
        q.onclick = () => {
          if (method !== 2) setMethod(2);
          reviewed = turn === latest ? null : turn;
          view = "a";
          showHistory(false);
          render2();
        };
      }
      const a = document.createElement("div"); a.className = "a";
      renderAnswer(a, turn.answer, turn.error);
      if (it.error) a.classList.add("err");
      if (!it.done) a.classList.add("live");
      row.append(q, a);
      if (partialRow) scroll.insertBefore(row, partialRow); else scroll.append(row);
      rows.set(it.id, { a, turn });
      save.disabled = false;
      stick(was);
      return turn;
    }
    function showEmpty() {
      if (!rows.size && !partialRow && !scroll.querySelector(".empty")) {
        const d = document.createElement("div");
        d.className = "empty"; d.textContent = "Waiting for the other person to talk…";
        scroll.append(d);
      }
    }
    function reset() {
      scroll.replaceChildren();
      if (o.reader) {
        const label = document.createElement("h3");
        label.className = "history-title"; label.textContent = "Conversation";
        scroll.append(label);
      }
      rows.clear(); partialRow = null; showEmpty();
      save.disabled = true;
    }
    showEmpty();

    function handle(ev) {
      if (ev.type !== "state" && ev.case_id != null && ev.case_id !== caseId) return;
      if (ev.mode) answerMode = ev.mode;
      if (ev.sentences) showSentences(ev.sentences);
      const was = nearBottom();
      switch (ev.type) {
        case "state": {
          caseId = ev.case_id;
          live.hidden = !ev.listening;
          draft = ev.draft || "";
          status("");
          reset();
          latest = reviewed = null;
          for (const item of ev.items || []) latest = addRow(item);
          clearTimeout(pendingTimer); pending = false;
          view = draft || ev.partial || !latest ? "q" : "a";
          handle({type: "partial", text: ev.partial || ""});
          stick(true);
          break;
        }
        case "question":
          // Method 2: a question asked brings its answer to the front, until the other person talks again.
          reviewed = null;
          clearTimeout(pendingTimer); pending = false; view = "a";
          if (!ev.keep_draft) {
            draft = partial = "";
            if (partialRow) { partialRow.remove(); partialRow = null; }
          }
          latest = addRow({ id: ev.id, question: ev.text });
          break;
        case "draft":
        case "partial":
          {
            const before = said();
            if (ev.type === "draft") { draft = ev.text || ""; partial = ""; }
            else partial = ev.text || "";
            // New words from the other person: the question takes the panel again (Method 2). Not while
            // Generate Answer finishes the sentence in progress.
            const now = said();
            if (!pending && now && now !== before && !latest?.question.includes(now)) view = "q";
          }
          if (!draft && !partial) { partialRow?.remove(); partialRow = null; showEmpty(); break; }
          scroll.querySelector(".empty")?.remove();
          if (!partialRow) {
            partialRow = document.createElement("div");
            partialRow.className = "row partial";
            partialRow.innerHTML = '<div class="q"></div><div class="a"></div>';
            scroll.append(partialRow);
          }
          partialRow.firstChild.textContent = [draft, partial].filter(Boolean).join(" ");
          stick(was);
          break;
        case "answer_delta": {
          const r = rows.get(ev.id);
          if (r) {
            r.turn.answer += ev.delta;
            renderAnswer(r.a, r.turn.answer);
            stick(was);
          }
          break;
        }
        case "recording":
          live.hidden = !ev.listening;
          break;
        case "answer_done": {
          const r = rows.get(ev.id);
          if (r) { r.a.classList.remove("live"); r.turn.done = true; }
          break;
        }
        case "typing_done":   // A run of Typing ended: typed in full, stopped, or failed.
          if (ev.run && ev.run === typingRun) finishTyping(ev.result || {});
          break;
        case "answer_error": {
          const r = rows.get(ev.id);
          if (r) {
            r.turn.done = true;
            r.turn.error = ev.error || "Failed";
            r.a.classList.remove("live");
            r.a.classList.add("err");
            renderAnswer(r.a, r.turn.answer, r.turn.error);
          }
          break;
        }
      }
      updateFooter();
      render2();
    }

    // ---- buttons ----
    el.querySelector(".bar").addEventListener("click", (e) => {
      const a = e.target.closest("button")?.dataset.a;
      if (a === "select") { el.classList.toggle("select"); e.target.classList.toggle("on"); }
      else if (a === "history") showHistory(!el.classList.contains("history-open"));
      else if (a === "conversation") {
        const hidden = !el.classList.contains("history-hidden");
        setHistoryHidden(hidden);
        emit({ historyHidden: hidden });
      }
      else if (a === "look") { look.hidden = !look.hidden; e.target.classList.toggle("on", !look.hidden); }
      else if (a === "method") { methRow.hidden = !methRow.hidden; e.target.classList.toggle("on", !methRow.hidden); }
      else if (a === "clear" && caseId != null && confirm("Delete this case and its Q&A history?")) {
        Promise.resolve(o.onClear?.(caseId)).then(r => { if (r?.error) alert(r.error); }).catch(err => alert(err.message));
      }
      else if (a === "min") {
        minimized = !minimized;
        el.classList.toggle("mini", minimized);
        e.target.textContent = minimized ? "+" : "–";
        e.target.title = minimized ? "Expand" : "Minimize";
        applyRect();
      }
      else if (a === "pop") o.onPopout();
      else if (a === "close") o.onClose();
    });

    // ---- drag-anywhere (move) ----
    let drag = null;
    el.addEventListener("pointerdown", async (e) => {
      if (mode === "embedded" || e.button !== 0 || e.target.closest("button,input,textarea,.split,.h,.qfull") || e.target === scroll) return;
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

    // ---- splitter between the left and right areas ----
    const sp = el.querySelector(".split");
    let sd = null;
    sp.addEventListener("pointerdown", (e) => {
      e.stopPropagation(); e.preventDefault();
      sp.setPointerCapture(e.pointerId);
      sd = el.querySelector(".body").getBoundingClientRect();
    });
    // In Method 2 of a reader window it is the edge of the conversation list, measured from the right.
    const railDivider = () => method === 2 && !!o.reader;
    sp.addEventListener("pointermove", (e) => {
      if (!sd) return;
      const at = ((e.clientX - sd.left) / sd.width) * 100;
      if (railDivider()) setRail(100 - at); else setSplit(at);
    });
    const endSplit = () => { if (sd) emit(railDivider() ? { rail } : { split }); sd = null; };
    sp.addEventListener("pointerup", endSplit);
    sp.addEventListener("pointercancel", endSplit);

    return { handle, setOpacity, setTheme, setMethod, setTextSize, setSplit, setHistoryHidden, generate: runGenerate, typeNow, status, el, destroy() { el.remove(); style.remove(); window.removeEventListener("resize", applyRect); } };
  }

  if (typeof module !== "undefined") module.exports = { conversationText, conversationFile };
  else window.VCPanel = { create, conversationText };
})();
