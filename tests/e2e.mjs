// End-to-end check of in-browser transcription, in a real Chromium with the real extension.
//
//   cd tests && npm install && npx playwright install chromium
//   node e2e.mjs                    # Whisper and Vosk in the browser, then manual mode
//   node e2e.mjs --server-method    # also send audio to the server's own recognizer
//   node e2e.mjs --headed           # also capture a real tab (use xvfb-run without a display)
//   node e2e.mjs --headed --screenshot overlay.png   # save a picture of the in-page overlay
//   node e2e.mjs --download small   # test the console's "Small STT" download instead of extension/
//   node e2e.mjs --download none    # test the "No STT" download
//
// It starts a private assistant server (its own port and data directory), a stand-in
// LLM, and the desktop helper playing a recording, then drives the popup like a user.
// With --headed, a page that plays the recording stands in for a meeting tab and is
// captured after a simulated click on the toolbar button. Headless Chromium captures
// tabs as silence, so that step needs a window.
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert";
import { chromium } from "playwright";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let extension = join(root, "extension");
const download = process.argv.includes("--download") ? process.argv[process.argv.indexOf("--download") + 1] : "";
const python = join(root, "server", ".venv", "bin", "python");
const sample = join(root, "tests", "sample.wav");
const SAMPLE_URL = "https://huggingface.co/datasets/Xenova/transformers.js-docs/resolve/main/jfk.wav";
const PORT = 18790, HELPER_PORT = 8791, PASSWORD = "e2e-admin";
const work = mkdtempSync(join(tmpdir(), "vca-e2e-"));
const children = [];
const step = (text) => console.log("• " + text);

function run(name, args, env, ready) {
  const child = spawn(python, ["-u", ...args], { env: { ...process.env, ...env }, cwd: join(root, "server") });
  children.push(child);
  let output = "";
  return new Promise((resolve, reject) => {
    const read = (data) => {
      output += data;
      const match = output.match(ready);
      if (match) resolve(match);
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("exit", (code) => reject(new Error(`${name} exited with ${code}\n${output}`)));
    setTimeout(() => reject(new Error(`${name} did not start\n${output}`)), 60000);
  });
}

// Evaluate an expression inside the extension's offscreen document, which Playwright does not list.
async function inOffscreen(browser, expression) {
  const { targetInfos } = await browser.send("Target.getTargets");
  const target = targetInfos.find((t) => t.url.endsWith("/offscreen.html"));
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId: target.targetId, flatten: false });
  const reply = new Promise((resolve) => browser.on("Target.receivedMessageFromTarget", (event) => {
    const message = JSON.parse(event.message);
    if (event.sessionId === sessionId && message.id === 1) resolve(message);
  }));
  await browser.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({
    id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }) });
  const { result, error } = await reply;
  await browser.send("Target.detachFromTarget", { sessionId });
  if (error || result.exceptionDetails) throw new Error(JSON.stringify(error || result.exceptionDetails));
  return result.result.value;
}

async function main() {
  if (!download && !existsSync(join(extension, "models", "index.json"))) throw new Error("Run python3 server/fetch_assets.py first");
  if (!existsSync(sample)) {
    step("Downloading the sample recording");
    writeFileSync(sample, Buffer.from(await (await fetch(SAMPLE_URL)).arrayBuffer()));
  }

  // A stand-in for the LLM: it repeats the question so the test can match answers to speech.
  const asked = [];
  const llm = createServer((request, response) => {
    if (request.url.endsWith("/models")) {
      response.setHeader("Content-Type", "application/json");
      return response.end(JSON.stringify({ data: [{ id: "echo" }] }));
    }
    let body = "";
    request.on("data", (part) => body += part);
    request.on("end", () => {
      const question = JSON.parse(body).messages.at(-1).content;
      asked.push(question);
      response.setHeader("Content-Type", "text/event-stream");
      for (const delta of ["Reply to: ", question]) response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => llm.listen(0, "127.0.0.1", resolve));

  const meeting = createServer((request, response) => {
    if (request.url.endsWith(".wav")) return response.setHeader("Content-Type", "audio/wav").end(readFileSync(sample));
    response.setHeader("Content-Type", "text/html").end('<title>Meeting</title><body style="background:#f3f0e8;font:20px sans-serif">' +
      '<h1>Stand-in meeting tab</h1><audio src="/talk.wav" autoplay loop controls></audio>');
  });
  await new Promise((resolve) => meeting.listen(0, "127.0.0.1", resolve));

  step("Starting a private assistant server and the desktop helper");
  const serverUrl = `http://127.0.0.1:${PORT}`;
  const server = run("server", ["server.py"], {
    HOST: "127.0.0.1", PORT: String(PORT), DATA_DIR: join(work, "data"), ADMIN_PASSWORD: PASSWORD,
    LLM_URL: `http://127.0.0.1:${llm.address().port}`, STT_MODEL: "tiny.en", HF_HOME: join(root, "tests", ".cache"),
  }, /Running on|=====/);
  server.catch(() => {});
  for (let i = 0; ; i++) {   // aiohttp prints nothing useful when piped; wait for the port instead.
    try { await fetch(serverUrl + "/api/me"); break; } catch { if (i > 100) await server; await new Promise((r) => setTimeout(r, 200)); }
  }
  const [, token] = await run("helper", [join(root, "helper", "desktop_audio.py"), "--file", sample, "--loop", "--port", String(HELPER_PORT)],
    { HOME: work, USERPROFILE: work }, /Helper token: (\S+)/);

  if (download) {
    step(`Downloading the "${download}" extension from the server, as the console button does`);
    const login = await (await fetch(serverUrl + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: PASSWORD, client: "extension" }) })).json();
    const zip = await fetch(`${serverUrl}/download/extension.zip?speech=${download}`, { headers: { Authorization: "Bearer " + login.token } });
    assert.equal(zip.status, 200);
    writeFileSync(join(work, "extension.zip"), Buffer.from(await zip.arrayBuffer()));
    execFileSync(python, ["-m", "zipfile", "-e", join(work, "extension.zip"), join(work, "unzipped")]);
    extension = join(work, "unzipped", "video-chat-extension");
    assert.deepEqual(JSON.parse(readFileSync(join(extension, "config.json"), "utf8")), { serverUrl });
  }
  // What this copy of the extension can recognize in the browser.
  const index = existsSync(join(extension, "models", "index.json"))
    ? JSON.parse(readFileSync(join(extension, "models", "index.json"), "utf8")) : {};
  const whisper = (index.whisper || []).map((m) => m.id).reverse(), vosk = (index.vosk || []).length > 0;
  step(`In-browser models: ${[...whisper.map((m) => "Whisper " + m), ...(index.vosk || []).map((m) => "Vosk " + m.id)].join(", ") || "none"}`);

  step("Loading the extension in Chromium");
  const context = await chromium.launchPersistentContext(join(work, "profile"), {
    channel: "chromium", headless: !process.argv.includes("--headed"),
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, "--autoplay-policy=no-user-gesture-required"],
  });
  const outside = new Set();
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (!["chrome-extension:", "blob:", "data:"].includes(url.protocol) && url.hostname !== "127.0.0.1") outside.add(url.origin);
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  const id = new URL(worker.url()).host;
  const popup = await context.newPage();
  const errors = [];
  context.on("weberror", (error) => errors.push(error.error().message));
  await popup.goto(`chrome-extension://${id}/popup.html`);
  await popup.fill("#url", serverUrl);
  await popup.fill("#username", "admin");
  await popup.fill("#password", PASSWORD);
  await popup.click("#signForm button.primary");
  await popup.waitForSelector("#controls:not([hidden])");
  // This run reads the list of questions and answers, which is Method 1. (tests/typing.mjs checks Method 2.)
  await popup.evaluate(() => chrome.storage.local.set({ method: 1 }));
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${id}/panel.html`);
  const rows = () => panel.locator(".row:not(.partial)").evaluateAll((all) => all.map((row) => ({
    question: row.querySelector(".q").textContent, answer: row.querySelector(".a").textContent,
    done: !row.querySelector(".a").matches(".live, .err") })));
  const answered = async (pattern, timeout = 90000) => {
    const deadline = Date.now() + timeout;
    for (;;) {
      const hit = (await rows()).find((row) => pattern.test(row.question) && row.done && row.answer);
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error(`No answered question matched ${pattern}: ${JSON.stringify(await rows())}\n${await popup.textContent("#msg")}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  };

  let consented = new Set();
  async function start(stt, model, source = "helper") {
    await popup.selectOption("#stt", stt);
    if (model) await popup.selectOption("#model", model);
    await popup.selectOption("#source", source);
    if (source === "helper") {
      await popup.fill("#helperToken", token);
      await popup.dispatchEvent("#helperToken", "change");
    }
    await popup.click("#start");
    const flow = stt === "server" ? "audio" : "text";
    if (!consented.has(flow)) {   // Asked once per way the call leaves the computer.
      await popup.waitForSelector("#consentDialog[open]");
      const what = await popup.textContent("#consentWhat");
      assert.match(what, flow === "text" ? /Only the text is sent/ : /send that audio/);
      await popup.click("#consentForm button.primary");   // Refused until the box is ticked.
      assert.ok(await popup.locator("#consentDialog[open]").count(), "consent needs the checkbox");
      await popup.check("#consentBox");
      await popup.click("#consentForm button.primary");
      consented.add(flow);
    } else assert.equal(await popup.locator("#consentDialog[open]").count(), 0);
    await popup.waitForFunction(() => /Listening to (desktop audio|this tab)/.test(document.querySelector("#msg").textContent), null, { timeout: 90000 });
    return popup.textContent("#msg");
  }
  async function clearCase() {
    await panel.locator('button[data-a="clear"]').evaluate((button) => { window.confirm = () => true; button.click(); });
    await panel.waitForFunction(() => !document.querySelector("div").shadowRoot.querySelector(".row:not(.partial)"));
  }
  // Returns how long the server took to report that the call is no longer transcribed.
  async function stop() {
    const pressed = Date.now();
    await popup.click("#start");
    await panel.waitForSelector(".rec", { state: "hidden", timeout: 20000 });
    return ((Date.now() - pressed) / 1000).toFixed(1) + " s";
  }

  // The popup offers exactly the installed recognizers.
  const offered = await popup.evaluate(() => [...document.querySelectorAll("#stt option")].filter((o) => !o.disabled).map((o) => o.value));
  assert.deepEqual(offered, ["server", ...(whisper.length ? ["whisper"] : []), ...(vosk ? ["vosk"] : [])]);
  if (whisper.length) {
    await popup.selectOption("#stt", "whisper");
    assert.deepEqual(await popup.evaluate(() => [...document.querySelectorAll("#model option")].map((o) => o.value).sort()), [...whisper].sort());
  }
  const cdp = await context.browser().newBrowserCDPSession();
  // How fast Whisper turns finished sentences into text on this computer.
  const speed = async () => {
    const all = await inOffscreen(cdp, "capture?.engine?.timings?.filter((t) => !t.partial) || []");
    return all.map((t) => `${t.seconds.toFixed(1)} s of audio in ${(t.ms / 1000).toFixed(2)} s`).join(", ");
  };
  let engines = [...whisper.map((m) => ["whisper", m]), ...(vosk ? [["vosk", null]] : [])];
  if (process.argv.includes("--server-method") || !engines.length) engines = [["server", null], ...engines];
  for (const [stt, model] of engines) {
    const began = Date.now();
    const message = await start(stt, model);
    await panel.waitForSelector(".rec", { state: "visible" });        // The overlay says it is transcribing.
    const partial = panel.waitForSelector(".row.partial", { timeout: 60000 }).then(() => true, () => false);
    const hit = await answered(/country/i);
    assert.match(hit.answer, /^Reply to: /);
    // The service device's default sends call audio as soon as it is compressed.
    if (stt === "server") assert.match(message, /Opus audio, sent at once/);
    assert.ok(await partial, "live partial text appeared");
    step(`${stt}${model ? " " + model : ""}: "${hit.question}" → answered in ${((Date.now() - began) / 1000).toFixed(1)} s (${message})`);
    if (stt === "whisper") step(`  recognized ${await speed()}`);
    step(`  stop recognized after ${await stop()}`);
    await clearCase();
  }

  step("Service device with call audio gathered for 3000 ms, the longest setting");
  const admin = (await (await fetch(serverUrl + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: PASSWORD, client: "extension" }) })).json()).token;
  const setEvery = async (ms) => assert.equal((await fetch(serverUrl + "/api/models", { method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + admin }, body: JSON.stringify({ audio_every: ms }) })).status, 200);
  await setEvery(3000);
  {
    const began = Date.now();
    const message = await start("server", null);
    assert.match(message, /Opus audio every 3000 ms/);
    const hit = await answered(/country/i);
    step(`server, 3000 ms: "${hit.question}" → answered in ${((Date.now() - began) / 1000).toFixed(1)} s (${message})`);
    step(`  stop recognized after ${await stop()}`);
    await clearCase();
  }
  await setEvery(0);

  step("Manual mode: speech waits for Generate Answer");
  await popup.selectOption("#mode", "manual");
  await start(...(whisper.length ? ["whisper", whisper[0]] : ["server", null]));
  await panel.waitForSelector(".row.partial", { timeout: 60000 });
  await panel.waitForFunction(() => /american/i.test(document.querySelector("div").shadowRoot.querySelector(".row.partial")?.textContent || ""), null, { timeout: 60000 });
  assert.deepEqual(await rows(), [], "nothing is answered before the button");
  const clicked = Date.now();
  await panel.click(".foot .gen");
  await panel.waitForFunction(() => [...document.querySelector("div").shadowRoot.querySelectorAll(".row:not(.partial) .a")]
    .some((a) => a.textContent), null, { timeout: 60000, polling: 50 });
  const first = ((Date.now() - clicked) / 1000).toFixed(1);
  const manual = await answered(/american/i);
  step(`manual: "${manual.question}" → "${manual.answer.slice(0, 40)}…", first answer text ${first} s after the click`);
  await stop();
  await clearCase();

  step("Method 2 with the server's own events: the question fills the panel, Generate Answer shows the answer");
  await popup.evaluate(() => chrome.storage.local.set({ method: 2 }));
  await start(...(whisper.length ? ["whisper", whisper[0]] : ["server", null]));
  const inPanel = (fn) => panel.waitForFunction(fn, null, { timeout: 60000, polling: 50 });
  await inPanel(() => { const p = document.querySelector("div").shadowRoot.querySelector(".panel");
    return p.classList.contains("method2") && !p.classList.contains("answering") && /american/i.test(p.querySelector(".qtext").textContent); });
  await panel.click(".foot .gen");
  // The recording loops, so the other person "talks" again soon after: the answer must show before that.
  await inPanel(() => { const p = document.querySelector("div").shadowRoot.querySelector(".panel");
    return p.classList.contains("answering") && /american/i.test(p.querySelector(".qtext").textContent) && p.querySelector(".abox").textContent.length > 5; });
  step("  the answer showed large under its question");
  await stop();
  await clearCase();
  await popup.evaluate(() => chrome.storage.local.set({ method: 1 }));
  await panel.waitForFunction(() => !document.querySelector("div").shadowRoot.querySelector(".panel").classList.contains("method2"));
  await popup.selectOption("#mode", "current");

  step("A question typed in the overlay's question box");
  await panel.fill(".askf textarea", "What is the shop's address?");
  await panel.press(".askf textarea", "Enter");
  const typed = await answered(/shop's address/, 30000);
  assert.equal(await panel.inputValue(".askf textarea"), "", "the box empties once the question is sent");
  step(`typed: "${typed.question}" → "${typed.answer.slice(0, 40)}…"`);
  await clearCase();

  if (process.argv.includes("--headed")) {
    step("Tab capture: a page playing the recording stands in for a meeting tab");
    const call = await context.newPage();
    await call.goto(`http://127.0.0.1:${meeting.address().port}/`);
    await call.bringToFront();
    // Capturing a tab requires the user to click the extension's button on it.
    const browser = await context.browser().newBrowserCDPSession();
    const { targetInfos } = await browser.send("Target.getTargets", { filter: [{ type: "tab", exclude: false }] });
    await browser.send("Extensions.triggerAction", { id, targetId: targetInfos.find((t) => t.url === call.url()).targetId });
    const tabId = await worker.evaluate(async (url) => (await chrome.tabs.query({ url: url + "*" }))[0].id, call.url());
    for (const [stt, model] of [["server", null], ...(whisper.length ? [["whisper", whisper[0]]] : [])]) {
      const began = Date.now();
      const message = await start(stt, model, "tab");
      const heard = await answered(/country/i);
      step(`tab, ${stt}: "${heard.question}" → answered in ${((Date.now() - began) / 1000).toFixed(1)} s (${message})`);
      // The page keeps playing while it is captured.
      const position = () => call.evaluate(() => { const a = document.querySelector("audio"); return a.paused ? -1 : a.currentTime; });
      const before = await position();
      await call.waitForTimeout(1500);
      assert.ok(before >= 0 && await position() !== before, "the meeting keeps playing");
      // And the listener still hears it: inside the offscreen document, the playback context
      // runs at the device's rate and carries the call, apart from the 16 kHz recognition context.
      const sound = await inOffscreen(browser, `(async () => {
        const play = capture.play, meter = play.createAnalyser(), data = new Float32Array(meter.fftSize);
        const source = play.createMediaStreamSource(capture.stream);
        source.connect(meter);
        let peak = 0;
        for (let i = 0; i < 30; i++) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          meter.getFloatTimeDomainData(data);
          for (const v of data) peak = Math.max(peak, Math.abs(v));
        }
        source.disconnect();
        return { state: play.state, rate: play.sampleRate, peak, recognition: capture.ctx.sampleRate };
      })()`);
      assert.equal(sound.state, "running");
      assert.ok(sound.rate >= 44100 && sound.recognition === 16000, JSON.stringify(sound));
      assert.ok(sound.peak > 0.05, "the playback context carries the call: " + JSON.stringify(sound));
      step(`  playback: ${sound.rate} Hz context ${sound.state}, peak level ${sound.peak.toFixed(2)}`);
      const shown = await worker.evaluate((tabId) => chrome.tabs.sendMessage(tabId, { to: "content", type: "overlay", show: true }), tabId);
      assert.deepEqual(shown, { shown: true });
      await call.waitForTimeout(1500);
      const picture = process.argv.indexOf("--screenshot");
      if (picture > 0) await call.screenshot({ path: process.argv[picture + 1] });
      step(`  stop recognized after ${await stop()}`);
      await clearCase();
    }
  } else step("Tab capture skipped: run with --headed (xvfb-run -a node e2e.mjs --headed)");

  step("Console: the two extension downloads");
  const consolePage = await context.newPage();
  await consolePage.goto(serverUrl);
  await consolePage.fill("#username", "admin");
  await consolePage.fill("#password", PASSWORD);
  await consolePage.click("#authSubmit");
  await consolePage.waitForFunction(() => /KB/.test(document.querySelector("#downloadNone")?.textContent || ""));
  const buttons = await consolePage.evaluate(() => ["downloadNone", "downloadSmall"].map((id) => {
    const a = document.getElementById(id);
    return a.textContent + " → " + a.getAttribute("href");
  }));
  assert.match(buttons[0], /^No STT · \d+ KB ↓ → \/download\/extension\.zip\?speech=none$/);
  assert.match(buttons[1], /^Small STT · \d+ MB ↓ → \/download\/extension\.zip\?speech=small$/);
  const [saved] = await Promise.all([consolePage.waitForEvent("download"), consolePage.click("#downloadNone")]);
  assert.equal(saved.suggestedFilename(), "video-chat-extension-none-stt.zip");
  step("  " + buttons.join("; ") + " · " + await consolePage.textContent("#downloadMsg"));
  // The administrator manages models and how often call audio is sent. The page has its icon.
  await consolePage.waitForFunction(() => document.querySelector("#audioEvery").value !== "");
  assert.ok(await consolePage.isVisible("#models"), "the Models card is shown to the administrator");
  assert.equal(await consolePage.inputValue("#audioEvery"), "0");
  // So do the Windows app's download and its translation and voice models.
  await consolePage.waitForFunction(() => /KB/.test(document.querySelector("#downloadWindows")?.textContent || ""));
  assert.match(await consolePage.textContent("#downloadWindows"), /^Windows · \d+ KB ↓$/);

  step("Overlay: the question box takes typing, keeps keys from the page, and the overlay minimizes");
  const page = await context.newPage();
  await page.setContent("<!doctype html><body></body>");
  await page.addScriptTag({ url: serverUrl + "/panel-ui.js" });
  const overlay = await page.evaluate(() => {
    window.keys = 0; window.asked = [];
    document.addEventListener("keydown", () => window.keys++);
    const host = document.body.appendChild(document.createElement("div"));
    window.p = VCPanel.create({ root: host.attachShadow({ mode: "open" }), mode: "overlay", rect: { x: 100, y: 100, w: 500, h: 260 },
      onAsk: async (text) => { window.asked.push(text); return { ok: true }; } });
    return { height: p.el.getBoundingClientRect().height, foot: !p.el.querySelector(".foot").hidden };
  });
  assert.ok(overlay.foot, "the question box shows without a draft");
  const box = page.locator(".askf textarea");
  const before = await page.evaluate(() => p.el.getBoundingClientRect().left);
  await box.hover(); await page.mouse.down(); await page.mouse.move(400, 300); await page.mouse.up();
  assert.equal(await page.evaluate(() => p.el.getBoundingClientRect().left), before, "pressing in the box does not drag");
  await box.click();
  await page.keyboard.type("Hello there");
  assert.equal(await box.inputValue(), "Hello there");
  assert.equal(await page.evaluate(() => window.keys), 0, "the page does not see the keys");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.asked.length === 1);
  assert.equal(await box.inputValue(), "");
  await page.locator('button[data-a="min"]').click();
  assert.equal(await page.evaluate(() => p.el.getBoundingClientRect().height), 30, "minimized to the title bar");
  await page.locator('button[data-a="min"]').click();
  assert.equal(await page.evaluate(() => p.el.getBoundingClientRect().height), overlay.height);
  await page.close();
  assert.ok(await consolePage.isVisible("#voiceModels"), "the Windows app's models are shown to the administrator");
  const [windows] = await Promise.all([consolePage.waitForEvent("download"), consolePage.click("#downloadWindows")]);
  assert.equal(windows.suggestedFilename(), "video-chat-windows.zip");
  const icon = await consolePage.evaluate(async () => {
    const r = await fetch(document.querySelector("link[rel=icon]").href);
    return r.status + " " + r.headers.get("content-type");
  });
  assert.equal(icon, "200 image/png");
  const picture = process.argv.indexOf("--screenshot");
  if (picture > 0) await consolePage.locator("#downloadNone").locator("xpath=..").screenshot({ path: process.argv[picture + 1].replace(/\.png$/, "-console.png") });
  await consolePage.close();

  // Privacy checks: the extension stored settings only, and talked to nobody else.
  const stored = await worker.evaluate(async () => ({ ...(await chrome.storage.local.get()), ...(await chrome.storage.session.get()) }));
  const text = JSON.stringify(stored).toLowerCase();
  for (const word of ["country", "american"]) assert.ok(!text.includes(word), "no transcript in extension storage");
  assert.deepEqual([...outside], [], "no requests outside this computer");
  assert.deepEqual(errors, [], "no page errors");
  step("Stored by the extension: " + Object.keys(stored).sort().join(", "));
  await context.close();
  llm.close();
  meeting.close();
  console.log("PASS");
}

main().then(() => 0, (error) => { console.error(error); return 1; }).then((code) => {
  children.forEach((child) => child.kill());
  rmSync(work, { recursive: true, force: true });
  process.exit(code);
});
