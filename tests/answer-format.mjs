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

  // The website's Q&A window (Open window, /panel): its own Hide conversation button, and a divider that is dragged
  // to make the conversation list wider or narrower. Both choices go to onChange, to be remembered.
  const windowPage = await browser.newPage({viewport: {width: 1200, height: 720}});   // On its own page, as in the window.
  const open = async options => {
    await windowPage.setContent('<div style="position:relative;width:1000px;height:500px"><div id="win"></div></div>');
    await windowPage.addScriptTag({path: fileURLToPath(new URL("../extension/panel-ui.js", import.meta.url))});
    await windowPage.evaluate(options => {
      window.changes = [];
      window.win = VCPanel.create({root: document.querySelector("#win").attachShadow({mode: "open"}), mode: "window",
        reader: true, conversationButton: true, opacity: 1, onChange: p => window.changes.push(p), ...options});
    }, options);
    await windowPage.evaluate(ev => window.win.handle({...ev, case_id: 1}), {type: "state", items: [old]});
  };
  const listWidth = () => windowPage.locator(".scroll").evaluate(e => e.getBoundingClientRect().width);
  await open({});
  const hide = windowPage.locator('button[data-a="conversation"]');
  assert.equal(await hide.innerText(), "Hide conversation");
  assert.equal(await windowPage.locator(".scroll").isVisible(), true);
  await hide.click();
  assert.equal(await windowPage.locator(".scroll").isVisible(), false);
  assert.equal(await hide.innerText(), "Show conversation");
  assert.equal(await windowPage.locator(".split").isVisible(), false, "no divider while the conversation is hidden");
  await hide.click();
  assert.equal(await windowPage.locator(".scroll").isVisible(), true);
  assert.deepEqual(await windowPage.evaluate(() => window.changes), [{historyHidden: true}, {historyHidden: false}]);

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

  // Opened again with what was remembered.
  await open({historyHidden: true, rail: 40});
  assert.equal(await hide.innerText(), "Show conversation");
  assert.equal(await windowPage.locator(".scroll").isVisible(), false);
  await hide.click();
  assert.ok(Math.abs(await listWidth() - 400) < 3, "the remembered width");
  // Method 1 lists everything already: the button is not shown there.
  await windowPage.evaluate(() => window.win.setMethod(1));
  assert.equal(await hide.isVisible(), false);

  // The website's window is laid out as the website's Questions & answers, always: a Method 1 remembered from
  // before is not used, and there is no Method 1 to choose. Its settings keep the text size.
  await open({layoutChoice: false, method: 1});
  assert.ok(await windowPage.evaluate(() => window.win.el.classList.contains("method2")), "the website's layout");
  assert.equal(await windowPage.locator(".scroll").isVisible(), true);
  await windowPage.evaluate(() => window.win.setMethod(1));
  assert.ok(await windowPage.evaluate(() => window.win.el.classList.contains("method2")), "and it stays so");
  await windowPage.locator('.bar [data-a="method"]').click();
  assert.equal(await windowPage.locator("[data-method]").count(), 0, "no Method 1 / Method 2 choice");
  assert.equal(await windowPage.locator(".meth .size").isVisible(), true, "Text size is still there");
  console.log("Passed desktop/mobile, streaming, restored answers, history, literal HTML, code block, hidden conversation " +
    "and Q&A window (Hide conversation, divider) checks.");
} finally {
  await browser.close();
}
