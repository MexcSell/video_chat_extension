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
  console.log("Passed desktop/mobile, streaming, restored answers, history and literal HTML checks.");
} finally {
  await browser.close();
}
