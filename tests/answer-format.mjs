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

  // The face of the Windows program: what is being said above the question, Spacing, scroll bars that show, and only
  // the buttons the page can do.
  await send({type: "state", items: [old, {id: 2, question: "Retry?", answer: "Yes.", done: true}], partial: "and what"});
  assert.equal(await page.locator(".said").innerText(), "and what");
  assert.equal(await page.locator(".qtext").innerText(), "Retry?");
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
  assert.equal(await page.locator(".fb .save").isVisible(), true);
  await page.getByRole("button", {name: old.question}).click();
  assert.equal(await page.locator(".head .label").innerText(), "Earlier question");
  assert.equal(await page.locator(".said").isVisible(), false);
  await page.getByRole("button", {name: "Back to the latest"}).click();
  assert.equal(await page.locator(".qtext").innerText(), "Retry?");
  console.log("Passed desktop/mobile, streaming, restored answers, history, literal HTML, code block, hidden conversation, spacing and scroll bar checks.");
} finally {
  await browser.close();
}
