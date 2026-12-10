// End-to-end check of Typing (F8), F9, and the Q&A window's theme and transparency, in a real
// Chromium with the real extension. Typing needs a window, so run it under xvfb-run without a display:
//
//   cd tests && xvfb-run -a node typing.mjs
//
// It starts a private assistant server (its own port and data directory) and a test page with an
// input, a textarea, a contenteditable box and an iframe, then types into them like a user would.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert";
import { chromium } from "playwright";

// SKIPPED: it is a debug copy of typing.mjs that signs in with the removed offscreen 'connect' command (admin account); the operator build signs in only from its stamped config.json.
// Typing (F8/F9) and the Q&A window's look are not covered by tests/e2e.mjs; restore this against a stamped operator build.
console.log("SKIPPED: dbg.mjs is not run: it still drives the pre-operator sign-in (removed). See the comment at the top of the guard in this file.");
process.exit(0);

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(tmpdir(), "vca-typing-"));
const PORT = 18795, PASSWORD = "typing-check";
const serverUrl = `http://127.0.0.1:${PORT}`;
const step = t => console.log("• " + t);
const wait = ms => new Promise(r => setTimeout(r, ms));

const page1 = `<!doctype html><title>call</title><style>body{background:linear-gradient(135deg,#f6c,#3cf);font:16px sans-serif}</style>
<p><input id=i size=60> <input id=i2 size=60></p><p><textarea id=t cols=70 rows=4></textarea></p>
<div id=ce contenteditable style="border:1px solid;min-height:40px;background:#fff"></div>
<iframe src="/frame" style="width:500px;height:60px"></iframe><button id=b>other</button>
<script>window.events=[];addEventListener("input",e=>events.push(e.inputType),true)</script>`;
const frame = `<!doctype html><input id=fi size=50>`;
const http = createServer((req, res) => { res.setHeader("Content-Type", "text/html"); res.end(req.url === "/frame" ? frame : page1); });
await new Promise(r => http.listen(0, "127.0.0.1", r));
const pageUrl = `http://127.0.0.1:${http.address().port}/`;

const server = spawn(join(root, "server/.venv/bin/python"), [join(root, "server/server.py")], {
  env: { ...process.env, HOST: "127.0.0.1", PORT: String(PORT), DATA_DIR: mkdtempSync(join(scratch, "data-")), ADMIN_PASSWORD: PASSWORD },
  stdio: "ignore" });
for (let i = 0; ; i++) { try { await fetch(serverUrl + "/api/me"); break; } catch { if (i > 150) throw new Error("server"); await wait(200); } }

const ext = join(root, "extension");
const context = await chromium.launchPersistentContext(mkdtempSync(join(scratch, "profile-")), {
  channel: "chromium", headless: false, viewport: { width: 1100, height: 700 },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
try {
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent("serviceworker");
  const id = sw.url().split("/")[2];
  await sw.evaluate(url => chrome.storage.local.set({ serverUrl: url }), serverUrl);

  const page = await context.newPage(); page.on("console", m => /VCADBG/.test(m.text()) && console.log(m.text()));
  await page.goto(pageUrl);
  await wait(500);
  const fi = page.frameLocator("iframe").locator("#fi");

  step("Signed out, F8 and F9 stay the page's own");
  await page.evaluate(() => { window.fkeys = 0; addEventListener("keydown", e => { if (/^F[89]$/.test(e.key)) fkeys++; }); });
  await page.click("#i");
  await page.keyboard.press("F8");
  await page.keyboard.press("F9");
  await wait(800);
  assert.equal(await page.evaluate(() => window.fkeys), 2, "the page got both keys");
  assert.equal(await page.inputValue("#i"), "");
  // Signed in for real, as the popup does, so the keys belong to the extension from here on.
  const signin = await sw.evaluate(async ([url, password]) => {
    await ensureOffscreen();
    return chrome.runtime.sendMessage({ to: "offscreen", type: "connect", url, username: "admin", password });
  }, [serverUrl, PASSWORD]);
  assert.ok(signin?.ok, JSON.stringify(signin));
  await sw.evaluate(() => new Promise(r => { const check = () => chrome.storage.local.get("signedIn")
    .then(s => s.signedIn ? r() : setTimeout(check, 100)); check(); }));

  step("Pop-out window: Typing types the question box into the last text box used on the page");
  await page.click("#t");
  const pop = await context.newPage();
  await pop.goto(`chrome-extension://${id}/panel.html`);
  const text1 = "Hello there, how are you doing today? I think the weather is lovely.";
  await pop.fill(".askf input", text1);
  const t0 = Date.now();
  await pop.click(".foot .typ");
  await pop.waitForFunction(() => document.querySelector("div").shadowRoot.querySelector(".typ").textContent === "Stop typing");
  await page.waitForFunction(t => document.querySelector("#t").value === t, text1, { timeout: 90000 });
  step(`  typed in ${((Date.now() - t0) / 1000).toFixed(1)} s; input events: ${await page.evaluate(() => events.length)}, `
    + `backspaces: ${await page.evaluate(() => events.filter(e => e === "deleteContentBackward").length)}`);
  await pop.waitForFunction(() => document.querySelector("div").shadowRoot.querySelector(".typ").textContent === "Typing");

  step("The box used last wins, also when it was used before (tab A, tab B, then A again)");
  const other = await context.newPage();
  await other.goto(pageUrl + "?b");
  await wait(500);
  await other.click("#i");
  await page.bringToFront();
  await page.fill("#t", "");
  await page.click("#t");
  await pop.bringToFront();
  await pop.fill(".askf input", "Back in tab A.");
  await pop.click(".foot .typ");
  await page.waitForFunction(() => document.querySelector("#t").value === "Back in tab A.", null, { timeout: 60000 });
  assert.equal(await other.inputValue("#i"), "", "nothing typed in tab B");
  await other.close();

  step("The real pop-out window types into the call page while that page does not have the focus");
  await page.bringToFront();
  await page.fill("#t", "");
  await page.click("#t");
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });   // Real window focus from here on.
  const [win] = await Promise.all([context.waitForEvent("page"), sw.evaluate(() => openPopout())]);
  await win.waitForSelector(".askf input");
  await win.fill(".askf input", "Typed from the pop-out window.");
  await win.click(".foot .typ");
  step("  the call page has the focus: " + await page.evaluate(() => document.hasFocus()));
  await page.waitForFunction(() => document.querySelector("#t").value === "Typed from the pop-out window.", null, { timeout: 60000 });
  await win.close();
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });

  step("F8 on the page types the question box's text into the focused input");
  const text2 = "Short answer: yes, we open at nine.";
  await pop.fill(".askf input", text2);
  await wait(400);
  await page.bringToFront();
  await page.click("#i");
  await page.keyboard.press("F8");
  await page.waitForFunction(t => document.querySelector("#i").value === t, text2, { timeout: 60000 });

  step("F8 into a contenteditable box and into an input inside an iframe");
  await page.click("#ce");
  await page.keyboard.press("F8");
  await page.waitForFunction(t => document.querySelector("#ce").innerText.trim() === t, text2, { timeout: 60000 });
  await fi.click();
  await page.keyboard.press("F8");
  await page.waitForFunction(t => document.querySelector("iframe").contentDocument.querySelector("#fi").value === t, text2, { timeout: 60000 });

  step("Esc stops typing; moving the focus stops it too");
  await pop.fill(".askf input", "This is a much longer sentence that will certainly not finish before the escape key is pressed.");
  await wait(400);
  await page.bringToFront();
  await page.click("#i2");
  await page.keyboard.press("F8");
  await wait(2500);
  await page.keyboard.press("Escape");
  const partial = await page.inputValue("#i2");
  await wait(1500);
  assert.equal(await page.inputValue("#i2"), partial, "nothing typed after Esc");
  assert.ok(partial.length > 0 && partial.length < 60, "partial: " + partial);
  await page.fill("#i2", "");
  await page.keyboard.press("F8");
  await wait(2000);
  await page.click("#b");
  const partial2 = await page.inputValue("#i2");
  await wait(1500);
  assert.equal(await page.inputValue("#i2"), partial2, "nothing typed after the focus moved");
  step(`  stopped at "${partial}" and "${partial2}"`);

  step("F9 in the pop-out says when nothing waits for an answer; the theme switches to light");
  await pop.bringToFront();
  await pop.keyboard.press("F9");
  const out = await pop.evaluate(() => document.querySelector("div").shadowRoot.querySelector(".foot output").textContent);
  step("  F9: " + out);
  await pop.click('button[data-a="look"]');
  await pop.click('button[data-theme="light"]');
  assert.ok(await pop.evaluate(() => document.querySelector("div").shadowRoot.querySelector(".panel").classList.contains("light")));
  assert.equal(await sw.evaluate(() => chrome.storage.local.get("theme").then(s => s.theme)), "light");

  step("Overlay: see-through, light theme from storage; F8 in its question box types into the page");
  await sw.evaluate(() => chrome.storage.local.set({ overlayRect: { x: 40, y: 330, w: 640, h: 260 }, opacity: 0.35 }));
  const [tab] = await sw.evaluate(url => chrome.tabs.query({ url }).then(t => t.map(x => x.id)), pageUrl);
  await page.bringToFront();
  await page.click("#t");
  await page.fill("#t", "");
  await sw.evaluate(tab => chrome.tabs.sendMessage(tab, { to: "content", type: "overlay", show: true }), tab);
  await wait(800);
  await page.mouse.click(200, 330 + 260 - 18);   // The overlay's question box.
  await page.keyboard.type("Typed from the overlay.");
  await page.keyboard.press("F8");
  await page.waitForFunction(() => document.querySelector("#t").value === "Typed from the overlay.", null, { timeout: 60000 });
  await sw.evaluate(() => chrome.storage.local.set({ theme: "dark" }));
  await wait(300);

  step("Overlay's Typing button, by mouse: appends at the caret of a filled contenteditable box and input");
  console.log("VCADBG ---- ce step"); await page.evaluate(() => { document.querySelector("#ce").textContent = "Hi. "; });
  await page.click("#ce");
  await page.keyboard.press("End");
  await page.mouse.click(200, 330 + 260 - 18);   // Into the overlay's question box: the page box loses the focus.
  await page.keyboard.press("Control+A");
  await page.keyboard.type("Then this.");
  await page.mouse.click(628, 330 + 260 - 22);   // Typing.
  await wait(15000); console.log("CE:", JSON.stringify(await page.evaluate(() => document.querySelector("#ce").innerText))); process.exit(1);
  await page.fill("#i2", "abc ");
  await page.click("#i2");
  await page.keyboard.press("End");
  await page.mouse.click(628, 330 + 260 - 22);
  await page.waitForFunction(() => document.querySelector("#i2").value === "abc Then this.", null, { timeout: 60000 });

  step("F9 with no case named answers in the one on screen");
  await sw.evaluate(() => toOffscreen({ type: "ask", text: "What time do you open?" }));
  const gen = await sw.evaluate(() => toOffscreen({ type: "generate" }));
  step("  " + JSON.stringify(gen));
  assert.ok(!/ask a question first|Case not found/i.test(gen?.error || ""), "the case on screen was used");

  step("Panel: Ask | Typing | Generate Answer; the look row switches theme and transparency");
  const plain = await context.newPage();
  await plain.goto(pageUrl + "?plain");
  await plain.addScriptTag({ path: join(root, "extension", "panel-ui.js") });
  const order = await plain.evaluate(() => {
    const host = document.body.appendChild(document.createElement("div"));
    window.p = VCPanel.create({ root: host.attachShadow({ mode: "open" }), mode: "overlay", rect: { x: 10, y: 10, w: 640, h: 260 },
      onAsk: async () => ({ ok: true }), onGenerate: async () => ({ ok: true }), onType: async () => ({ ok: true }), onChange: c => (window.changed = c) });
    p.handle({ type: "state", case_id: 1, items: [], draft: "Waiting words", mode: "current" });
    return [...p.el.querySelectorAll(".foot button")].filter(b => !b.hidden && b.offsetParent).map(b => b.textContent);
  });
  assert.deepEqual(order, ["Ask", "Typing", "Generate Answer"]);
  await plain.click('button[data-a="look"]');
  await plain.click('button[data-theme="light"]');
  assert.ok(await plain.evaluate(() => p.el.classList.contains("light") && changed.theme === "light"));
  await plain.locator(".look input").fill("80");
  assert.equal(await plain.evaluate(() => getComputedStyle(p.el).getPropertyValue("--bga").trim()), "0.2");
  assert.ok(await plain.evaluate(() => p.el.classList.contains("seethru") && Math.abs(changed.opacity - 0.2) < 1e-9));
  await plain.close();

  step("The service's own Q&A window types through the extension");
  const sp = await context.newPage();
  await sp.goto(serverUrl + "/");
  await sp.evaluate(p => fetch("/api/login", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: p }) }).then(r => r.status), PASSWORD);
  await sp.goto(serverUrl + "/panel");
  await wait(800);
  await page.bringToFront(); await page.click("#i"); await page.fill("#i", "");
  await sp.bringToFront();
  await sp.fill(".askf input", "From the server window.");
  await sp.click(".foot .typ");
  await page.waitForFunction(() => document.querySelector("#i").value === "From the server window.", null, { timeout: 60000 });
  step("  ok");
  step("A page on another origin cannot use the bridge");
  await page.evaluate(() => postMessage({ vca: "type", id: 1, text: "evil" }, "*"));
  await wait(1500);
  assert.equal(await page.inputValue("#i"), "From the server window.");
  console.log("ALL OK");
} finally {
  await context.close(); server.kill(); http.close();
  rmSync(scratch, { recursive: true, force: true });
}
