// Run with node tests/answer-format.mjs. Exercise live deltas and saved turns in the shared Q&A panel.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 720 } });
  await page.setContent('<div id="host" style="height:600px"></div>');
  await page.addScriptTag({path: fileURLToPath(new URL("../extension/panel-ui.js", import.meta.url))});
  await page.evaluate(() => {
    window.panel = VCPanel.create({root: document.querySelector("#host").attachShadow({mode:"open"}), mode:"embedded", reader:true});
  });
  const send = event => page.evaluate(ev => window.panel.handle({...ev, case_id: 1}), event);
  const old = {id: 1, question: "Which field identifies a request?", answer: "I use the `request_id` field.", done: true};
  await send({type: "state", items: [old]});
  await send({type: "question", id: 2, text: "How do you decide whether to retry a request?"});
  const chunks = ["I check **idempo", "tency** first.\n\n1. **Check the response:** Inspect the `",
    "status` field.\n2. **Limit retries:** Use a deadline.\n\n- *Example*: Treat <img src=x> as text."];
  for (const delta of chunks) await send({type: "answer_delta", id: 2, delta});
  await send({type: "answer_done", id: 2});
  const answer = page.locator(".abox");
  assert.equal(await answer.locator("strong").first().innerText(), "idempotency");
  assert.equal(await answer.locator("ol > li").count(), 2);
  assert.equal(await answer.locator("ul > li em").innerText(), "Example");
  assert.equal(await answer.locator("code").innerText(), "status");
  assert.equal(await answer.locator("img").count(), 0);
  assert.match(await answer.innerText(), /<img src=x>/);
  assert.equal(await page.locator(".scroll").isVisible(), true);
  assert.equal(await page.locator(".history-toggle").isVisible(), false);
  await page.setViewportSize({width: 390, height: 700});
  await page.locator(".history-toggle").click();
  await page.getByRole("button", {name:old.question}).click();
  assert.equal(await answer.locator("code").innerText(), "request_id");
  assert.equal(await page.locator(".scroll").isVisible(), false);
  await send({type: "state", items: [old, {id: 2, question:"Retry?", answer: chunks.join(""), done:true}]});
  assert.equal(await answer.locator("ol > li").count(), 2);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  // An inserted answer of program code: a fenced block, shown line for line as code, with no list or markup.
  const code = "def add(a, b):\n    # *not* emphasis, - not a list\n\n    return a + b";
  await send({type: "state", items: [old, {id: 2, question: "Add?", answer: "Here:\n```python\n" + code + "\n```\nDone.", done: true}]});
  assert.equal(await answer.locator("pre.answer-code code").innerText(), code);
  assert.equal(await answer.locator("pre.answer-code").getAttribute("data-language"), "python");
  assert.equal(await answer.locator("pre em, pre li").count(), 0);
  assert.equal(await answer.locator("p").count(), 2);
  assert.equal(await answer.locator("pre.answer-code").evaluate(e => getComputedStyle(e).whiteSpace), "pre");
  await send({type: "state", items: [{id: 3, question: "Open?", answer: "```\nx = 1\n<b>y</b>", done: true}]});   // Never closed.
  assert.equal(await answer.locator("pre.answer-code code").innerText(), "x = 1\n<b>y</b>");
  assert.equal(await answer.locator("b").count(), 0);

  // Hide conversation: the list goes, in a wide panel and behind History in a narrow one, and comes back.
  await page.setViewportSize({width: 1200, height: 720});
  assert.equal(await page.locator(".scroll").isVisible(), true);
  await page.evaluate(() => window.panel.setHistoryHidden(true));
  assert.equal(await page.locator(".scroll").isVisible(), false);
  const wide = await page.locator(".m2").evaluate(e => e.getBoundingClientRect().width);
  assert.ok(wide > 1150, "the answer takes the whole width: " + wide);
  await page.setViewportSize({width: 390, height: 700});
  assert.equal(await page.locator(".history-toggle").isVisible(), false);
  assert.equal(await page.locator(".m2").isVisible(), true);
  await page.evaluate(() => window.panel.setHistoryHidden(false));
  assert.equal(await page.locator(".history-toggle").isVisible(), true);
  await page.setViewportSize({width: 1200, height: 720});
  assert.equal(await page.locator(".scroll").isVisible(), true);

  // The face of the Windows program: what is being said in the question view, Spacing, scroll bars that show, and
  // only the buttons the page can do.
  await send({type: "state", items: [old, {id: 2, question: "Retry?", answer: "Yes.", done: true}], partial: "and what"});
  assert.equal(await page.locator(".said").count(), 0, "no area of its own for what is being said");
  assert.equal(await page.locator(".qtext").innerText(), "and what", "their words are in the question view");
  assert.ok(await page.locator(".qtext").evaluate(e => e.classList.contains("speech")), "marked as being said");
  assert.equal(await answer.innerText(), "Yes.");
  const gap = () => page.locator(".row").first().evaluate(r => getComputedStyle(r).marginBottom);
  assert.equal(await gap(), "12px");
  await page.locator(".space input").fill("30");
  assert.equal(await gap(), "30px");
  assert.equal(await page.locator(".space output").innerText(), "30 px");
  assert.equal(await page.locator(".qtext").evaluate(e => getComputedStyle(e).marginBottom), "30px");
  for (const box of [".abox", ".scroll"])
    assert.equal(await page.locator(box).evaluate(e => getComputedStyle(e).overflowY), "scroll", box + " shows its scroll bar");
  assert.equal(await page.locator(".fb .ask").isVisible(), false, "no onAsk: no Ask");
  assert.equal(await page.locator(".cases .save").isVisible(), true);
  await page.getByRole("button", {name: old.question}).click();
  assert.equal(await page.locator(".head .label").innerText(), "Earlier question");
  assert.equal(await page.locator(".qtext").innerText(), old.question);
  await page.getByRole("button", {name: "Back to the latest"}).click();
  assert.equal(await page.locator(".qtext").innerText(), "and what");

  // A window (Open window, /panel; also the pop-out and the desktop window): Hide conversation, and a divider at the
  // conversation's edge that is dragged to make it wider or narrower. Both choices go to onChange, to be remembered.
  const windowPage = await browser.newPage({viewport: {width: 1200, height: 720}});   // On its own page, as in the window.
  const open = async options => {
    await windowPage.setContent('<div style="position:relative;width:1000px;height:500px"><div id="win"></div></div>');
    await windowPage.addScriptTag({path: fileURLToPath(new URL("../extension/panel-ui.js", import.meta.url))});
    await windowPage.evaluate(options => {
      window.changes = [];
      window.win = VCPanel.create({root: document.querySelector("#win").attachShadow({mode: "open"}), mode: "window",
        opacity: 1, onChange: p => window.changes.push(p), ...options});
    }, options);
    await windowPage.evaluate(ev => window.win.handle({...ev, case_id: 1}), {type: "state", items: [old]});
  };
  const listWidth = () => windowPage.locator(".scroll").evaluate(e => e.getBoundingClientRect().width);
  await open({});
  const hide = windowPage.locator('.bar [data-a="conv"]');
  assert.equal(await hide.innerText(), "Hide conversation");
  assert.equal(await windowPage.locator(".scroll").isVisible(), true);
  await hide.click();
  assert.equal(await windowPage.locator(".scroll").isVisible(), false);
  assert.equal(await hide.innerText(), "Show conversation");
  assert.equal(await windowPage.locator(".split").isVisible(), false, "no divider while the conversation is hidden");
  await hide.click();
  assert.equal(await windowPage.locator(".scroll").isVisible(), true);
  assert.deepEqual(await windowPage.evaluate(() => window.changes), [{hideConversation: true}, {hideConversation: false}]);

  const divider = windowPage.locator(".split");
  assert.equal(await divider.isVisible(), true, "a divider between the answer and the conversation");
  const before = await listWidth(), at = await divider.boundingBox();
  await windowPage.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  await windowPage.mouse.down();
  await windowPage.mouse.move(at.x + at.width / 2 - 200, at.y + at.height / 2, {steps: 5});
  await windowPage.mouse.up();
  const after = await listWidth();
  assert.ok(Math.abs(after - before - 200) < 6, `dragged 200 px to the left, the list is 200 px wider: ${before} → ${after}`);
  const rail = (await windowPage.evaluate(() => window.changes)).at(-1).rail;
  assert.ok(Math.abs(rail - after / 10) < 1, "the width is told as a share of the window: " + rail);
  assert.ok(await windowPage.locator(".m2").isVisible(), "dragging the divider does not move or hide the answer");

  // Opened again with what was remembered (historyHidden is the older name of hideConversation).
  await open({historyHidden: true, rail: 40});
  assert.equal(await hide.innerText(), "Show conversation");
  assert.equal(await windowPage.locator(".scroll").isVisible(), false);
  await hide.click();
  assert.ok(Math.abs(await listWidth() - 400) < 3, "the remembered width");

  // One layout everywhere, as the Windows app: the question and its answer. A List remembered from before is not
  // used, and Settings has no Layout. Its settings keep the rest.
  await open({method: 1});
  assert.ok(await windowPage.evaluate(() => window.win.el.classList.contains("method2")), "the question and answer layout");
  assert.equal(await windowPage.locator(".scroll").isVisible(), true);
  assert.equal(await windowPage.evaluate(() => typeof window.win.setMethod), "undefined", "no layout to switch to");
  await windowPage.locator('.bar [data-a="settings"]').click();
  assert.equal(await windowPage.locator(".settings .layout").count(), 0, "no Layout choice");
  assert.equal(await windowPage.locator(".settings .theme").isVisible(), true, "Theme is still there");

  // The line between the question and its answer, and Fit automatically (on unless switched off): the question view
  // has the room while the other person speaks (their words fill it) and while their question waits for its answer,
  // then it is one line once the answer comes. New words take it back at once, also while an answer is written.
  await open({});
  const fitPanel = () => windowPage.evaluate(() => ["question", "answer", "line"].find(f => window.win.el.classList.contains("fit-" + f)));
  const height = sel => windowPage.locator(sel).evaluate(e => e.getBoundingClientRect().height);
  const winSend = ev => windowPage.evaluate(ev => window.win.handle({...ev, case_id: 1}), ev);
  const shown = () => windowPage.locator(".qtext").innerText();
  const speech = () => windowPage.locator(".qtext").evaluate(e => e.classList.contains("speech"));
  assert.equal(await fitPanel(), "answer", "a restored, answered question: the answer has the room");
  assert.equal(await windowPage.locator(".cases .case").innerText(), "Case 1");
  await winSend({type: "partial", text: "and how do you"});
  assert.equal(await fitPanel(), "question", "they speak: the question view has the room");
  assert.deepEqual([await shown(), await speech()], ["and how do you", true], "with their words in it");
  assert.ok(await height(".qpane") > 300 && await height(".abox") < 2, "the answer is folded away");
  await winSend({type: "draft", text: "and how do you"});
  await winSend({type: "partial", text: "scale it"});
  assert.equal(await shown(), "and how do you scale it", "between phrases the words stay");
  await winSend({type: "question", id: 7, text: "How do you scale it across regions?"});
  assert.equal(await fitPanel(), "question", "asked, its answer not here yet");
  assert.deepEqual([await shown(), await speech()], ["How do you scale it across regions?", false], "the words became the question");
  await winSend({type: "answer_delta", id: 7, delta: "Each region keeps its own bucket."});
  assert.equal(await fitPanel(), "answer", "the answer comes");
  const line = await windowPage.locator(".qtext").evaluate(e => parseFloat(getComputedStyle(e).lineHeight));
  assert.ok(Math.abs(await height(".qtext") - line) < 2, "the question is one line");
  assert.ok(await height(".abox") > 250, "and the answer has the rest");
  await winSend({type: "partial", text: "and then what"});
  assert.equal(await fitPanel(), "question", "they speak while the answer is written: their words take the room");
  assert.deepEqual([await shown(), await speech()], ["and then what", true]);
  await winSend({type: "answer_delta", id: 7, delta: " Requests over the limit wait."});
  await winSend({type: "answer_done", id: 7});
  assert.equal(await fitPanel(), "question", "the answer goes on, and ends, in the conversation");
  assert.match(await windowPage.locator(".scroll").innerText(), /Requests over the limit wait\./);
  await winSend({type: "partial", text: ""});
  assert.equal(await fitPanel(), "answer", "the words are gone (the connection dropped): the latest answer again");
  await winSend({type: "partial", text: "and then what about"});
  assert.equal(await fitPanel(), "question");

  // Dragging the line: it stays there until the next question, and the share is told to onChange.
  const hsplit = windowPage.locator(".hsplit"), at2 = await hsplit.boundingBox();
  await windowPage.mouse.move(at2.x + 100, at2.y + 2);
  await windowPage.mouse.down();
  await windowPage.mouse.move(at2.x + 100, 250, {steps: 4});
  await windowPage.mouse.up();
  assert.equal(await fitPanel(), "line");
  const size = (await windowPage.evaluate(() => window.changes)).at(-1).questionSize;
  assert.ok(size > 25 && size < 50, "the question's share: " + size);
  await winSend({type: "partial", text: "and then what about the rest"});
  assert.equal(await fitPanel(), "line", "held where it was put");
  assert.equal(await shown(), "and then what about the rest", "above it, their words");
  await winSend({type: "question", id: 8, text: "And the rest?"});
  assert.equal(await fitPanel(), "question", "the next question: fitted again");

  // Fit automatically off: the line stays where it was put, through questions and answers; the choice is told.
  await windowPage.locator('.bar [data-a="settings"]').click();
  await windowPage.locator(".autofit input").uncheck();
  assert.equal((await windowPage.evaluate(() => window.changes)).at(-1).autoFit, false);
  assert.equal(await fitPanel(), "line");
  const qHeight = await height(".qpane");
  await winSend({type: "answer_delta", id: 8, delta: "The rest follows."});
  await winSend({type: "question", id: 9, text: "Anything else?"});
  assert.equal(await fitPanel(), "line");
  assert.ok(Math.abs(await height(".qpane") - qHeight) < 2, "the line did not move");
  await open({autoFit: false, questionSize: 30});
  assert.equal(await fitPanel(), "line");
  assert.equal(await windowPage.locator(".autofit input").isChecked(), false);
  const m2Height = await height(".m2");
  assert.ok(Math.abs(await height(".qpane") / m2Height * 100 - 30) < 2, "the remembered share");

  // Files in the question: added (several at once) or pasted, × takes one out, Ask sends their ids. Capture-Image
  // puts a picture in at once; Capture-Audio records until Stop. On the website, the extension's answer comes later
  // as capture_done, also before it is awaited; a recording that ends by itself says why.
  await windowPage.setContent('<div style="position:relative;width:1000px;height:500px"><div id="win"></div></div>');
  await windowPage.addScriptTag({path: fileURLToPath(new URL("../extension/panel-ui.js", import.meta.url))});
  await windowPage.evaluate(() => {
    window.calls = [];
    let n = 0, runs = 0;
    const kind = type => type.startsWith("image/") ? "image" : type.startsWith("audio/") ? "audio" : "video";
    window.win = VCPanel.create({root: document.querySelector("#win").attachShadow({mode: "open"}), mode: "window", opacity: 1,
      onAsk: (text, caseId, ids) => (calls.push(["ask", text, ids]), {ok: true}),
      onAttach: file => new Promise(resolve => setTimeout(() => resolve({id: "f" + ++n, kind: kind(file.type)}), 150)),
      onDetach: id => calls.push(["detach", id]),
      onChange: p => { if (p.captureArea) calls.push(["captureArea", p.captureArea]); },
      onCapture: async (k, action, run, area) => {
        calls.push(["capture", k, action, run || null]);
        (window.areas ||= []).push(area);
        if (k === "image") return {attachment: {id: "c1", kind: "image", name: "screen-1.jpg",
          thumb: "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AN//Z"}};
        if (k === "audio") return action === "start" ? {recording: true, run: "a1"} : {attachment: {id: "c2", kind: "audio", name: "sound-1.webm"}};
        const r = run || "w" + ++runs;   // The website: the extension answers later, as capture_done.
        if (action === "stop" && r === "w1")   // This answer comes before the panel waits for it.
          window.win.handle({type: "capture_done", run: r, result: {attachment: {id: "c3", kind: "video", name: "screen-2.webm"}}});
        return {pending: r};
      }});
    window.win.handle({type: "state", items: [], case_id: 1});
  });
  const chipNames = () => windowPage.locator(".chip .nm").allInnerTexts();
  const calls = () => windowPage.evaluate(() => window.calls);
  const message = () => windowPage.locator(".msg").innerText();
  const file = (name, mimeType) => ({name, mimeType, buffer: Buffer.from("x")});
  await windowPage.locator(".askf input[type=file]").setInputFiles([file("photo.png", "image/png"), file("notes.txt", "text/plain")]);
  assert.deepEqual(await chipNames(), ["photo.png"], "a picture goes in; a text file does not");
  assert.match(await message(), /notes\.txt: only pictures/);
  assert.equal(await windowPage.locator(".chip.up").count(), 1, "uploading");
  await windowPage.locator(".askf textarea").fill("What is this?");
  await windowPage.locator(".fb .ask").click();
  assert.equal(await message(), "Wait until the files are in the question.");
  await windowPage.locator(".chip.up").waitFor({state: "detached"});
  await windowPage.evaluate(() => {   // Paste a recording into the box.
    const data = new DataTransfer();
    data.items.add(new File(["x"], "call.webm", {type: "audio/webm"}));
    window.win.el.querySelector(".askf textarea").dispatchEvent(new ClipboardEvent("paste", {clipboardData: data, bubbles: true}));
  });
  assert.deepEqual(await chipNames(), ["photo.png", "call.webm"]);
  await windowPage.locator(".chip").nth(1).locator(".x").click();   // Out while it uploads: let go once it is in.
  await windowPage.waitForFunction(() => window.calls.some(c => c[0] === "detach"));
  assert.deepEqual((await calls()).filter(c => c[0] === "detach"), [["detach", "f2"]]);
  assert.deepEqual(await chipNames(), ["photo.png"]);

  const cap = kind => windowPage.locator(`.fb .cap[data-kind="${kind}"]`);
  await cap("image").click();
  await windowPage.locator(".chip img").nth(1).waitFor();
  assert.deepEqual(await chipNames(), ["photo.png", "screen-1.jpg"], "Capture-Image: a picture with its thumbnail");
  await cap("audio").click();
  await windowPage.waitForFunction(() => window.win.el.querySelector('.cap[data-kind="audio"]').textContent.startsWith("Stop · 0:0"));
  assert.ok(await cap("audio").evaluate(b => b.classList.contains("on")), "red while it records");
  assert.match(await message(), /Recording the sound… Press Stop/);
  await cap("audio").click();
  await windowPage.waitForFunction(() => window.win.el.querySelectorAll(".chip").length === 3);
  assert.equal(await cap("audio").innerText(), "Capture-Audio");
  assert.deepEqual((await calls()).filter(c => c[1] === "audio"), [["capture", "audio", "start", null], ["capture", "audio", "stop", "a1"]]);

  // The website: start answers {pending}, and the extension's capture_done follows.
  await cap("video").click();
  await windowPage.waitForFunction(() => window.calls.some(c => c[1] === "video"));
  await windowPage.evaluate(() => window.win.handle({type: "capture_done", run: "w1", result: {recording: true}}));
  await windowPage.waitForFunction(() => window.win.el.querySelector('.cap[data-kind="video"]').textContent.startsWith("Stop"));
  await cap("video").click();
  await windowPage.waitForFunction(() => window.win.el.querySelectorAll(".chip").length === 4);
  assert.deepEqual((await chipNames()).at(-1), "screen-2.webm", "an answer that came before it was awaited is kept");
  await cap("video").click();   // A second recording ends by itself (Chrome stopped sharing).
  await windowPage.evaluate(() => window.win.handle({type: "capture_done", run: "w2", result: {recording: true}}));
  await windowPage.waitForFunction(() => window.win.el.querySelector('.cap[data-kind="video"]').textContent.startsWith("Stop"));
  await windowPage.evaluate(() => window.win.handle({type: "capture_done", run: "w2", result: {error: "Sharing stopped."}}));
  await windowPage.waitForFunction(() => window.win.el.querySelector('.cap[data-kind="video"]').textContent === "Capture-Video");
  assert.equal(await message(), "Sharing stopped.");

  await windowPage.locator(".fb .ask").click();
  await windowPage.waitForFunction(() => window.calls.some(c => c[0] === "ask"));
  assert.deepEqual((await calls()).find(c => c[0] === "ask"), ["ask", "What is this?", ["f1", "c1", "c2", "c3"]]);
  assert.equal(await windowPage.locator(".chip").count(), 0, "asked: the files went with the question");
  assert.equal(await windowPage.locator(".askf textarea").inputValue(), "");
  // Settings > Capture: one program unless the entire screen is chosen; the choice goes with each capture and is kept.
  assert.ok((await windowPage.evaluate(() => window.areas)).every(a => a === "window"), "the standard is one program");
  const areaBox = windowPage.locator(".settings .carea select");
  assert.equal(await areaBox.inputValue(), "window");
  await windowPage.locator('[data-a="settings"]').click();
  await areaBox.selectOption("screen");
  assert.deepEqual((await calls()).at(-1), ["captureArea", "screen"]);
  await cap("image").click();
  await windowPage.waitForFunction(() => window.areas.at(-1) === "screen" && window.win.el.querySelectorAll(".chip").length === 1);
  await windowPage.locator(".chip .x").click();
  await windowPage.evaluate(() => window.win.setCaptureArea("window"));
  assert.equal(await areaBox.inputValue(), "window", "set from another window");

  await windowPage.locator(".askf input[type=file]").setInputFiles(Array.from({length: 11}, (_, i) => file(`p${i}.png`, "image/png")));
  assert.equal(await windowPage.locator(".chip").count(), 10);
  assert.equal(await message(), "A question carries at most 10 files.");
  // Video chat case: the picker lists the account's cases. Start support continues the account's open case, the one
  // on screen; picking another opens it for the account. While support runs a pick is only shown here. The shown case
  // deleted elsewhere gives way to the account's open case.
  const pickPage = await browser.newPage({ viewport: { width: 1000, height: 500 } });
  await pickPage.setContent('<div style="position:relative;width:1000px;height:500px"><div id="win"></div></div>');
  await pickPage.addScriptTag({path: fileURLToPath(new URL("../extension/panel-ui.js", import.meta.url))});
  await pickPage.evaluate(() => {
    window.calls = [];
    const t = 1765000000, item = (id, q) => ({id, question: q, answer: "Answer to " + q, done: true});
    window.list = {cases: [{id: 3, created: t + 200, turns: 0}, {id: 2, created: t + 100, turns: 1}, {id: 1, created: t, turns: 2}],
      recording: null, open: 3, continues: 3};
    window.states = {1: {type: "state", case_id: 1, items: [item(1, "First case, first?"), item(2, "First case, second?")], draft: ""},
      2: {type: "state", case_id: 2, items: [item(3, "Second case?")], draft: ""}, 3: {type: "state", case_id: 3, items: [], draft: ""}};
    window.win = VCPanel.create({root: document.querySelector("#win").attachShadow({mode: "open"}), mode: "window", opacity: 1,
      onNew: () => ({ok: true}),
      onCases: async () => (calls.push(["cases"]), structuredClone(list)),
      onCase: async id => (calls.push(["case", id]), states[id]),
      onOpenCase: async id => {   // The service opens it and sends its state to every window.
        calls.push(["open", id]); list.open = list.continues = id;
        setTimeout(() => window.win.handle(states[id]), 30);
        return {ok: true, case_id: id};
      }});
    window.win.handle(states[3]);
  });
  const pick = pickPage.locator(".cases .pick select");
  const pickCalls = () => pickPage.evaluate(() => window.calls.filter(c => c[0] !== "cases"));
  const shownQuestions = () => pickPage.evaluate(() => [...window.win.el.querySelectorAll(".scroll .q")].map(q => q.textContent));
  const pickMessage = () => pickPage.evaluate(() => window.win.el.querySelector(".msg").textContent);
  const pickOptions = () => pick.locator("option").allInnerTexts();
  const optionCount = n => pickPage.waitForFunction(n => window.win.el.querySelectorAll(".cases .pick option").length === n, n);
  await optionCount(3);
  assert.ok(await pick.isVisible(), "the picker is in the case bar");
  assert.ok(!(await pickPage.locator(".cases .case").isVisible()), "the picker stands in for the case label");
  let options = await pickOptions();
  assert.match(options[0], /^Case 3 · .* · Start support continues it$/, "the case on screen is the one continued");
  assert.match(options[1], /^Case 2 · .* · 1 question$/);
  assert.match(options[2], /^Case 1 · .* · 2 questions$/);
  assert.equal(await pick.inputValue(), "3");
  assert.ok(!(await pickOptions()).some(o => /new case/i.test(o)), "Start support never begins a new case here");
  assert.match(await pick.locator("xpath=..").getAttribute("title"), /^Start support continues the case open here; it makes no new case\./);

  await pick.selectOption("2");
  await pickPage.waitForFunction(() => window.win.el.querySelector(".cases .pick select").value === "2" &&
    window.win.el.querySelectorAll(".scroll .q").length === 1);
  assert.deepEqual(await pickCalls(), [["open", 2]]);
  assert.equal(await pickMessage(), "Case 2 is open. Start support continues it.");
  assert.deepEqual(await shownQuestions(), ["Second case?"]);
  await pickPage.waitForTimeout(400);
  assert.match((await pickOptions())[1], /^Case 2 · .* · Start support continues it$/);
  await pick.selectOption("2");   // Picked again: it is continued already, nothing to do.
  assert.equal((await pickCalls()).length, 1);

  // Support runs in Case 2: Case 1 is only shown here, and Case 2's questions are not mixed in. Once support stops,
  // Case 1 says Start support continues Case 2, and picking Case 1 opens it.
  await pickPage.evaluate(() => { list.recording = 2; window.win.handle({type: "recording", case_id: 2, listening: true}); });
  await pick.selectOption("1");
  await pickPage.waitForFunction(() => window.win.el.querySelectorAll(".scroll .q").length === 2);
  assert.deepEqual((await pickCalls()).slice(1), [["case", 1]], "only shown: nothing opened while support runs");
  assert.equal(await pickMessage(), "Case 1 is shown here. Support goes on in its own case.");
  assert.equal(await pick.inputValue(), "1");
  await pickPage.evaluate(() => window.win.handle({type: "question", case_id: 2, id: 9, text: "Live question?"}));
  assert.deepEqual(await shownQuestions(), ["First case, first?", "First case, second?"], "the live case's question is not mixed in");
  await pickPage.evaluate(() => { list.recording = null; window.win.handle({type: "recording", case_id: 2, listening: false}); });
  await pickPage.waitForFunction(() => window.win.el.querySelector(".cases .pick select").value === "");
  assert.match((await pickOptions())[0], /^Case 1 · .* · Start support continues Case 2$/);
  assert.equal((await pickCalls()).length, 2, "stopping support opens nothing by itself");
  assert.equal(await pickMessage(), "", "the shown-here note goes once support stops");
  await pick.selectOption("1");
  await pickPage.waitForFunction(() => window.calls.some(c => c[0] === "open" && c[1] === 1));
  await pickPage.waitForFunction(() => window.win.el.querySelector(".msg").textContent.startsWith("Case 1 is open"));

  await pickPage.waitForTimeout(100);   // The service's state for the opened case has come.
  // Case 1 deleted in another window: the account's open case is shown instead.
  await pickPage.evaluate(() => { list.cases = list.cases.filter(c => c.id !== 1); list.open = list.continues = 2;
    window.win.handle({type: "case_deleted", case_id: 1}); });
  await pickPage.waitForFunction(() => window.win.el.querySelectorAll(".scroll .q").length === 1);
  assert.deepEqual(await shownQuestions(), ["Second case?"]);
  await pickPage.waitForFunction(() => window.win.el.querySelectorAll(".cases .pick option").length === 2);
  options = await pickOptions();
  assert.match(options[1], /^Case 2 · .* · Start support continues it$/);
  assert.equal(await pick.inputValue(), "2");

  // Settings has the account's answer settings, as the Windows app: Answer generation, Answer length and Depth of
  // thinking, in that order, before Theme. A change refused (Answer generation while support runs) is put back.
  const setPage = await browser.newPage({ viewport: { width: 1000, height: 500 } });
  await setPage.setContent('<div style="position:relative;width:1000px;height:500px"><div id="win"></div></div>');
  await setPage.addScriptTag({path: fileURLToPath(new URL("../extension/panel-ui.js", import.meta.url))});
  await setPage.evaluate(() => {
    window.sent = [];
    window.win = VCPanel.create({root: document.querySelector("#win").attachShadow({mode: "open"}), mode: "window", opacity: 1,
      onSentences: async n => (sent.push(["sentences", n]), {ok: true}),
      onMode: async m => (sent.push(["mode", m]), m === "manual" ? {error: "Stop support before changing answer mode"} : {ok: true}),
      onEffort: async e => (sent.push(["effort", e]), {ok: true})});
    window.win.handle({type: "state", case_id: 1, items: [], mode: "paragraph", sentences: 4, effort: "medium"});
  });
  await setPage.locator('.bar [data-a="settings"]').click();
  const labels = await setPage.locator(".settings > label").evaluateAll(all => all.map(l => l.firstChild.textContent.trim()));
  assert.deepEqual(labels.slice(0, 4), ["Answer generation", "Answer length", "Depth of thinking", "Theme"]);
  assert.deepEqual([await setPage.locator(".settings .amode").inputValue(), await setPage.locator(".settings .sentences").inputValue(),
    await setPage.locator(".settings .effort").inputValue()], ["paragraph", "4", "medium"], "the account's settings shown");
  await setPage.locator(".settings .effort").selectOption("high");
  await setPage.locator(".settings .amode").selectOption("manual");
  await setPage.waitForFunction(() => window.win.el.querySelector(".msg").textContent.startsWith("Stop support"));
  assert.equal(await setPage.locator(".settings .amode").inputValue(), "paragraph", "refused: put back");
  await setPage.evaluate(() => window.win.handle({type: "effort", effort: "low"}));
  assert.equal(await setPage.locator(".settings .effort").inputValue(), "low", "a change made in another window shows");
  assert.deepEqual(await setPage.evaluate(() => window.sent), [["effort", "high"], ["mode", "manual"]]);

  console.log("Passed desktop/mobile, streaming, restored answers, history, literal HTML, code block, hidden conversation, " +
    "spacing, scroll bar, window (Hide conversation, divider, fixed layout), case bar, question/answer line, " +
    "Fit automatically, files in the question, capture and Video chat case checks.");
} finally {
  await browser.close();
}
