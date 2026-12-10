/* Types the question box's text into the page like a person (see humantype.js), as a keyboard would:
 * key events and the text go to whatever has the focus, with no check of what that is. Runs in every
 * frame, so the focus inside an iframe works too.
 *
 * A run stops at once when the focus moves, a key is pressed, or the mouse moves on the page. It
 * reports what was left, so the next press of Typing goes on from there (background.js keeps that).
 *
 * Hotkeys on the page: F8 types the question box's text (F8 again or Esc stops), F9 asks for an answer.
 */
(() => {
  // Once per page. A copy left from before the extension was updated no longer works: replace it.
  const alive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };
  if (window.__vcaTyper?.alive?.()) return;
  let last = null, lastRange = null, running = null, signedIn = false, mouse = null;
  // F8 and F9 are taken from the page only while the extension is signed in.
  chrome.storage.local.get("signedIn").then(s => { signedIn = !!s.signedIn; }, () => {});
  chrome.storage.onChanged.addListener((c, area) => { if (area === "local" && c.signedIn) signedIn = !!c.signedIn.newValue; });

  const deepActive = () => {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return el || document.body;
  };
  const inOverlay = el => !!window.__vcaHost && el === window.__vcaHost;
  // The service's own Q&A window handles F8 and F9 and its question box is not a place to type into.
  const ownPage = () => document.documentElement.hasAttribute("data-vca-panel");
  const toBg = msg => chrome.runtime.sendMessage({ to: "bg", ...msg }).catch(err => ({ error: err.message }));

  // Remember what last had the focus on the page (and the caret in an editable box), for when the
  // overlay's question box has taken it, and tell the background which tab and frame that was.
  function note(el) {
    if (ownPage() || !el || inOverlay(el)) return;
    if (el !== last) { last = el; lastRange = null; }
    toBg({ type: "typing-target" });
  }
  document.addEventListener("focusin", e => note(e.composedPath()[0]), true);
  window.addEventListener("focus", () => note(deepActive()));
  document.addEventListener("pointerdown", () => setTimeout(() => note(deepActive())), true);
  document.addEventListener("selectionchange", () => {
    if (!last?.isContentEditable || deepActive() !== last) return;
    const sel = (last.getRootNode().getSelection?.() || document.getSelection());
    if (sel?.rangeCount && last.contains(sel.getRangeAt(0).startContainer)) lastRange = sel.getRangeAt(0).cloneRange();
  });
  // Where the mouse is, so that a run can tell a real move from Chrome re-sending the same position.
  window.addEventListener("mousemove", e => { if (e.isTrusted) mouse = { x: e.screenX, y: e.screenY }; }, { capture: true, passive: true });

  function focusBack(el) {
    const range = lastRange;   // Where the caret was. An input keeps its own; an editable box does not.
    el.focus({ preventScroll: true });
    if (!el.isContentEditable) return;
    const sel = el.getRootNode().getSelection?.() || document.getSelection();
    if (range && el.contains(range.startContainer)) { sel.removeAllRanges(); sel.addRange(range); }
    else sel.selectAllChildren(el), sel.collapseToEnd();
  }

  // One key, as a keyboard sends it: keydown, keypress, the text, keyup. A page that cancels the
  // keydown gets no text, as with a real key. A line break is Shift+Enter, so a chat box does not send.
  const SHIFTED = /[A-Z~!@#$%^&*()_+{}|:"<>?]/;
  function keyOf(ch) {
    if (ch === "\n") return { key: "Enter", code: "Enter", shiftKey: true };
    if (ch === "\b") return { key: "Backspace", code: "Backspace" };
    const code = /^[a-z]$/i.test(ch) ? "Key" + ch.toUpperCase() : /^[0-9]$/.test(ch) ? "Digit" + ch : ch === " " ? "Space" : "";
    return { key: ch, code, shiftKey: SHIFTED.test(ch) };
  }
  function press(el, ch, apply) {
    const init = { ...keyOf(ch), bubbles: true, cancelable: true, composed: true, view: window };
    const down = el.dispatchEvent(new KeyboardEvent("keydown", init));
    if (down && (ch === "\b" || el.dispatchEvent(new KeyboardEvent("keypress", { ...init, charCode: ch.codePointAt(0) })))) {
      try { apply(); } catch {}
    }
    el.dispatchEvent(new KeyboardEvent("keyup", init));
  }
  // execCommand makes the page see real text input (input events), so React and chat apps take it.
  // Where the focus cannot take text, the keys arrive and no text does, as with a keyboard. (execCommand
  // alone would put the text, and the focus, into a box the page's selection was last in.)
  const takesText = el => el.isContentEditable || ((el.tagName === "INPUT" || el.tagName === "TEXTAREA") && !el.readOnly && !el.disabled);
  function insert(el, ch) {
    if (!takesText(el)) return;
    if (ch === "\n" && el.isContentEditable && document.execCommand("insertLineBreak")) return;
    if (ch === "\n" && el.tagName === "INPUT") ch = " ";
    if (document.execCommand("insertText", false, ch)) return;
    if (!(el.tagName === "INPUT" || el.tagName === "TEXTAREA") || el.readOnly || el.disabled) return;
    try {
      const at = el.selectionStart ?? el.value.length;
      el.setRangeText(ch, at, el.selectionEnd ?? at, "end");
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: ch }));
    } catch {}   // An input type without a caret, such as a number.
  }
  function backspace(el) {
    if (!takesText(el)) return;
    if (document.execCommand("delete")) return;
    if (!(el.tagName === "INPUT" || el.tagName === "TEXTAREA") || el.readOnly || el.disabled) return;
    try {
      const end = el.selectionEnd ?? el.value.length, start = el.selectionStart === end ? Math.max(0, end - 1) : el.selectionStart;
      el.setRangeText("", start, end, "end");
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
    } catch {}
  }

  const sleep = (ms, signal) => new Promise(res => {
    const t = setTimeout(res, ms);
    signal.addEventListener("abort", () => { clearTimeout(t); res(); }, { once: true });
  });

  // What the person did that stops a run. Our own key events are not trusted, so they do not count.
  function watch(target, ctl, stop) {
    // Chrome sends a mouse event of its own when a tab comes to the front, at wherever the pointer is.
    // The first one just after the start only says where the mouse is; a real move sends more at once.
    let from = mouse, settled = false;
    const started = performance.now();
    const onKey = e => { if (e.isTrusted && !e.repeat) stop("key"); };
    const onMove = e => {
      if (!e.isTrusted) return;
      const at = { x: e.screenX, y: e.screenY };
      if (!settled && (!from || performance.now() - started < 400)) { from = at; settled = true; return; }
      settled = true;
      if (Math.abs(at.x - from.x) + Math.abs(at.y - from.y) > 2) stop("mouse");
    };
    const onClick = e => { if (e.isTrusted) stop("mouse"); };
    const onFocus = () => setTimeout(() => { if (!ctl.signal.aborted && deepActive() !== target) stop("focus"); });
    const on = [["keydown", onKey], ["mousemove", onMove], ["pointerdown", onClick], ["wheel", onClick], ["focusin", onFocus], ["focusout", onFocus]];
    for (const [type, fn] of on) window.addEventListener(type, fn, true);
    return () => { for (const [type, fn] of on) window.removeEventListener(type, fn, true); };
  }
  const STOPPED = {
    key: "Stopped: a key was pressed.", mouse: "Stopped: the mouse moved.", focus: "Stopped: the focus moved.", stop: "Stopped.",
  };

  // One run: the text given (after erasing `erase` characters left from a slip), typed once, then it
  // stops. The answer comes at once; the end of the run is reported to the background with its id.
  function type(text, erase, run, cps = 12) {
    if (running) { running.abort(); return { stopped: true }; }   // Pressed again: stop.
    if (!text && !erase) return { error: "Type a question first." };
    // The overlay's question box is not the page: go back to what had the focus on the page.
    if (inOverlay(deepActive())) {
      if (last?.isConnected) focusBack(last); else document.activeElement?.blur();
    }
    const ctl = running = new AbortController();
    typeRun(deepActive(), text || "", erase || 0, ctl, cps).then(result => toBg({ type: "typed", run, result }));
    return { started: true, run };
  }
  async function typeRun(target, text, erase, ctl, cps) {
    if (cps === 0) return pasteRun(target, text, erase, ctl);
    const fix = Array.from({ length: erase }, (_, i) => ({ op: "back", wait: i ? 70 + Math.random() * 70 : 350 + Math.random() * 400 }));
    const actions = fix.concat(text ? HumanType.plan(text, { cps }) : []);
    let done = 0, why = "stop";
    const unwatch = watch(target, ctl, reason => { if (!ctl.signal.aborted) { why = reason; ctl.abort(); } });
    try {
      for (const a of actions) {
        await sleep(a.wait, ctl.signal);
        if (!ctl.signal.aborted && deepActive() !== target) { why = "focus"; ctl.abort(); }
        if (ctl.signal.aborted) {
          const left = leftover(actions, done);
          return { stopped: true, ...left, error: STOPPED[why] + (left.rest || left.erase ? " Press Typing to go on from there." : "") };
        }
        if (a.op === "type") press(target, a.text, () => insert(target, a.text));
        else press(target, "\b", () => backspace(target));
        done++;
      }
      return { ok: true };
    } catch (err) {
      return { error: err.message, ...leftover(actions, done) };
    } finally {
      unwatch();
      if (running === ctl) running = null;
    }
  }
  // Typing speed 0: the whole text goes in at once, as a paste would put it, after erasing what a run
  // that stopped left uncorrected. Lines are kept.
  async function pasteRun(target, text, erase, ctl) {
    try {
      for (let i = 0; i < erase; i++) press(target, "\b", () => backspace(target));
      text.split("\n").forEach((line, i) => {
        if (i) press(target, "\n", () => insert(target, "\n"));
        if (line && takesText(target)) insert(target, line);
      });
      return { ok: true };
    } catch (err) {
      return { error: err.message, rest: text, erase };
    } finally { if (running === ctl) running = null; }
  }

  // What is still to do from action `from` on: the text to type, and how many characters typed
  // already (a slip not yet corrected) to erase first.
  function leftover(actions, from) {
    const out = [];
    let erase = 0;
    for (let i = from; i < actions.length; i++) {
      if (actions[i].op === "type") out.push(actions[i].text);
      else if (out.length) out.pop();
      else erase++;
    }
    return { rest: out.join(""), erase };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg.to !== "typer") return;
    if (msg.type === "type") reply(type(msg.text, msg.erase, msg.run, Number.isInteger(msg.cps) ? msg.cps : 12));
    if (msg.type === "stop") { running?.abort(); reply({ ok: true }); }
  });

  window.addEventListener("keydown", e => {
    if (e.key === "Escape" && running) { e.preventDefault(); e.stopPropagation(); running.abort(); return; }
    if (ownPage() || (!signedIn && !running) || e.repeat || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    if (e.key === "F8") {
      e.preventDefault(); e.stopPropagation();
      if (running) { running.abort(); return; }
      // In the overlay's question box: what is in that box, into what had the focus on the page.
      if (window.__vcaOverlay && inOverlay(deepActive())) { window.__vcaOverlay.typeNow(); return; }
      // Typed where the focus is in this frame.
      toBg({ type: "type", here: true }).then(r => r?.error && !r.stopped && window.__vcaOverlay?.status(r.error));
    } else if (e.key === "F9") {
      e.preventDefault(); e.stopPropagation();
      if (window.__vcaOverlay) window.__vcaOverlay.generate();
      else toBg({ type: "offscreen", cmd: { type: "generate" } });
    }
  }, true);

  window.__vcaTyper = { type, alive };   // Lets content.js and tests reach it.
})();
