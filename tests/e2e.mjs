// End-to-end check of the named-operator extension, in a real Chromium with the real extension.
//
//   cd tests && npm install && npx playwright install chromium
//   node e2e.mjs                    # everything that needs no audio (headless)
//   node e2e.mjs --headed           # also capture a real tab and transcribe it (use xvfb-run without a display)
//   node e2e.mjs --headed --screenshot overlay.png   # save a picture of the in-page overlay
//
// It starts a private assistant server (its own port and data directory) and a stand-in LLM. As the
// administrator it creates the operator "luca" (POST /api/admin/operators), unzips the stamped build the
// server returns and loads THAT as the extension, then drives it like the operator would: it signs in by
// itself under the operator's name, once the administrator has allowed the new computer. The extension records
// no keyboard, click or clipboard input; it only listens to a tab's audio when the operator presses Start support.
//
// The default run needs no audio: auto-login (with the device-approval gate), the popup screens, Sign out and
// sign in again, starting and stopping tab capture, the console's Operators card, the standalone overlay, rotating the
// build (the old build is revoked, with no retry loop), a build with no name/token (not provisioned, no login
// attempt) and the privacy checks. Headless Chromium captures a tab as silence, so --headed adds real
// transcription: a page plays a recording, the extension captures it, the service recognizes it and answers.
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert";
import { chromium } from "playwright";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const python = join(root, "server", ".venv", "bin", "python");
const sample = join(root, "tests", "sample.wav");
const SAMPLE_URL = "https://huggingface.co/datasets/Xenova/transformers.js-docs/resolve/main/jfk.wav";
const PORT = 18790, PASSWORD = "e2e-admin";
const headed = process.argv.includes("--headed");
const work = mkdtempSync(join(tmpdir(), "vca-e2e-"));
const children = [];
const step = (text) => console.log("• " + text);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GATE = {
  unprovisioned: "This build is not provisioned — ask your administrator.",
  revoked: "This build was revoked — download a new one from the website, or ask your administrator.",
  waiting: "Waiting for the administrator to allow this sign-in… Open the website in this Chrome to use its approval.",
  denied: "The administrator did not allow this sign-in. Reopen this popup to ask again.",
  signedOut: "Signed out. Reopen this popup to sign in again.",
};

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

// The console's page tabs as shown (none for a website account), and the page that is open.
const pages = (page) => page.evaluate(() => ({
  tabs: document.querySelector("#pages").hidden ? [] : [...document.querySelectorAll("#pages a")].map((a) => a.firstChild.textContent),
  open: document.querySelector("#workspace > .page:not([hidden])")?.dataset.page,
}));
async function until(check, what, timeout = 20000, every = 250) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + what);
    await sleep(every);
  }
}

async function main() {
  if (!existsSync(sample) && headed) {
    step("Downloading the sample recording");
    writeFileSync(sample, Buffer.from(await (await fetch(SAMPLE_URL)).arrayBuffer()));
  }
  // A server left over from an earlier run would answer instead of this one, with older code.
  const serverUrl = `http://127.0.0.1:${PORT}`;
  if (await fetch(serverUrl + "/api/me").then(() => true, () => false)) throw new Error(`Port ${PORT} is in use. Stop what runs there first.`);

  // A stand-in for the LLM: it repeats the question so the test can match answers to speech.
  const llm = createServer((request, response) => {
    if (request.url.endsWith("/models")) {
      response.setHeader("Content-Type", "application/json");
      return response.end(JSON.stringify({ data: [{ id: "echo" }] }));
    }
    let body = "";
    request.on("data", (part) => body += part);
    request.on("end", () => {
      // A question with pictures comes as parts: its text, and the pictures, which are counted.
      const content = JSON.parse(body).messages.at(-1).content;
      const question = typeof content === "string" ? content : content.filter((part) => part.type === "text").map((part) => part.text).join(" ")
        + ` (${content.filter((part) => part.type === "image_url").length} pictures)`;
      response.setHeader("Content-Type", "text/event-stream");
      for (const delta of ["Reply to: ", question]) response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => llm.listen(0, "127.0.0.1", resolve));

  // The stand-in meeting tab, on its own origin (127.0.0.1 on another port, so it is NOT the assistant's own site).
  // It plays the sample recording, like a call would.
  const meeting = createServer((request, response) => {
    if (request.url.endsWith(".wav")) return response.setHeader("Content-Type", "audio/wav").end(readFileSync(sample));
    response.setHeader("Content-Type", "text/html").end('<title>Meeting</title><body style="background:#f3f0e8;font:20px sans-serif">' +
      '<h1>Stand-in meeting tab</h1>' +
      (existsSync(sample) ? '<audio src="/talk.wav" autoplay loop controls></audio>' : ""));
  });
  await new Promise((resolve) => meeting.listen(0, "127.0.0.1", resolve));
  const meetingUrl = `http://127.0.0.1:${meeting.address().port}/`;

  step("Starting a private assistant server");
  const server = run("server", ["server.py"], {
    HOST: "127.0.0.1", PORT: String(PORT), DATA_DIR: join(work, "data"), ADMIN_PASSWORD: PASSWORD,
    LLM_URL: `http://127.0.0.1:${llm.address().port}`, STT_MODEL: "tiny.en", HF_HOME: join(root, "tests", ".cache"),
  }, /Running on|=====/);
  server.catch(() => {});
  for (let i = 0; ; i++) {   // aiohttp prints nothing useful when piped; wait for the port instead.
    try { await fetch(serverUrl + "/api/me"); break; } catch { if (i > 100) await server; await sleep(200); }
  }
  const json = { "Content-Type": "application/json" };
  const admin = (await (await fetch(serverUrl + "/api/login", { method: "POST", headers: json,
    body: JSON.stringify({ username: "admin", password: PASSWORD, client: "extension" }) })).json()).token;
  const asAdmin = { ...json, Authorization: "Bearer " + admin };
  const adminApi = (path, method = "GET", data) => fetch(serverUrl + path, { method, headers: asAdmin, body: data && JSON.stringify(data) });
  const accountRow = async (uid) => (await (await adminApi("/api/admin/users")).json()).users.find((u) => u.id === uid);
  // A sign-in from a computer the account has not used before waits; the administrator allows it (adding the device).
  const waitingAsk = (uid, client = "extension") => until(async () => (await accountRow(uid))?.sign_ins.find((a) => a.client === client),
    "a new device's sign-in to wait for the administrator", 30000);
  const answerAsk = async (uid, allow, client) => {
    const ask = await waitingAsk(uid, client);
    assert.equal((await adminApi(`/api/admin/sign-ins/${ask.id}`, "PUT", { allow })).status, 200);
  };
  // Start support asks for the account's own password every time.
  const startSupport = async (page, password) => {
    await page.click("#start");
    await page.waitForSelector("#startDialog[open]");
    await page.fill("#startPassword", password);
    await page.click("#startGo");
  };

  // The administrator provisions the operator, and the returned stamped zip is the extension under test.
  step("Admin creates the operator \"luca\" and unzips the stamped build the server returns");
  const unzip = async (reply, folder) => {
    assert.equal(reply.status, 200);
    assert.match(reply.headers.get("content-disposition"), /filename="video-chat-extension\.zip"/);
    writeFileSync(join(work, folder + ".zip"), Buffer.from(await reply.arrayBuffer()));
    execFileSync(python, ["-m", "zipfile", "-e", join(work, folder + ".zip"), join(work, folder)]);
    const dir = join(work, folder, "video-chat-extension");
    return { dir, config: JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) };
  };
  const { dir: extension, config } = await unzip(await adminApi("/api/admin/operators", "POST", { name: "luca", password: "luca-pw" }), "luca-build");
  assert.deepEqual(Object.keys(config).sort(), ["name", "serverUrl", "token", "username"]);
  assert.equal(config.serverUrl, serverUrl);
  assert.equal(config.name, "luca");
  assert.ok(/^op_/.test(config.username) && config.token.length >= 16, "the build carries the operator's login and token");
  assert.ok(!existsSync(join(extension, "models")), "the operator build ships no speech models");
  assert.equal((await adminApi("/api/admin/operators", "POST", { name: "LUCA" })).status, 409, "a duplicate name (any case) is refused");
  const repoConfig = JSON.parse(readFileSync(join(root, "extension", "config.json"), "utf8"));
  assert.deepEqual([repoConfig.name, repoConfig.username, repoConfig.token], ["", "", ""], "the repository's own config.json is an unprovisioned placeholder");
  const operator = async () => (await (await adminApi("/api/admin/users")).json()).users.find((u) => u.operator && u.label === "luca");
  const luca = await operator();
  // A computer an account has not used before waits for the administrator only under Admin approval
  // (Automatic lets it in). The device steps hold the account there while its new computers ask.
  const holdNewDevices = async (uid, on) =>
    assert.equal((await adminApi(`/api/admin/users/${uid}`, "PUT", { support_approval: on })).status, 200);
  await holdNewDevices(luca.id, true);
  assert.ok(luca && !luca.device_id, "the operator is listed, no device id");

  step("Loading the stamped build in Chromium");
  const launch = (build, profile) => chromium.launchPersistentContext(join(work, profile), {
    channel: "chromium", headless: !headed,
    // Capture-…: Chrome's chooser picks the whole screen by itself, as a person would.
    args: [`--disable-extensions-except=${build}`, `--load-extension=${build}`, "--autoplay-policy=no-user-gesture-required",
      "--auto-select-desktop-capture-source=Entire screen"],
  });
  const context = await launch(extension, "profile");
  const outside = new Set();
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (!["chrome-extension:", "blob:", "data:"].includes(url.protocol) && url.hostname !== "127.0.0.1") outside.add(url.origin);
  });
  const errors = [];
  context.on("weberror", (error) => errors.push(error.error().message));
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  const id = new URL(worker.url()).host;
  const cdp = await context.browser().newBrowserCDPSession();
  const popupUrl = `chrome-extension://${id}/popup.html`;
  const popup = await context.newPage();
  const status = () => popup.evaluate(() => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "status" } }));
  const storage = () => worker.evaluate(async () => ({ ...(await chrome.storage.local.get()), ...(await chrome.storage.session.get()) }));

  // ---- 1. Auto-login: the operator's name, no prompt ----
  step("Auto-login: a new computer waits for the administrator once, then the popup shows the operator's name");
  await popup.goto(popupUrl);
  await popup.waitForFunction((text) => document.querySelector("#gate").textContent === text, GATE.waiting, { timeout: 30000 });
  assert.ok(await popup.isHidden("#controls"), "nothing to use while the new device waits");
  await answerAsk(luca.id, true);
  await holdNewDevices(luca.id, false);
  await popup.waitForFunction(() => document.querySelector("#opName").textContent === "luca", null, { timeout: 30000 });
  assert.equal((await accountRow(luca.id)).devices.length, 1, "allowing it put this computer on luca's devices");
  await until(async () => (await status()).connected, "the extension to connect");
  assert.ok(await popup.isHidden("#gate"), "no gate message once signed in");
  assert.ok(await popup.isVisible("#who") && await popup.isVisible("#controls"), "the whole screen shows once signed in");
  assert.equal(await popup.locator("dialog[open]").count(), 0, "no dialog or question at sign-in");
  assert.equal(await popup.locator("#url, #password, #username, #svcPassword, #unlock, #signForm, #device, #stt, #model, #source").count(), 0,
    "no URL, password, service-password, device or speech-model controls in the operator popup");
  const first = await status();
  assert.deepEqual([first.signedIn, first.name, first.state, first.serverUrl], [true, "luca", "ok", serverUrl]);
  await popup.waitForFunction(() => document.querySelector("#mode").value === "manual", null, { timeout: 10000 });   // first sign-in sets Manual answers
  assert.ok(!JSON.stringify(await popup.evaluate(() => document.body.innerText)).includes(config.token), "the token is never shown");
  assert.equal(await popup.locator("#profile, #profileDialog").count(), 0, "no profile in the popup");
  step(`  signed in as ${first.name} (state ${first.state}) after one approval of this computer`);

  // ---- 2. Sign out; reopening signs in again ----
  step("Sign out: the gate message shows; reopening the popup signs in again");
  // The popup keeps the Sign out button hidden; its handler is still wired, so click it through the DOM.
  await popup.evaluate(() => document.querySelector("#disconnect").click());
  await popup.waitForFunction((text) => document.querySelector("#gate").textContent === text, GATE.signedOut, { timeout: 10000 })
    .catch(async (e) => { throw new Error(e.message + " gate=" + JSON.stringify(await popup.textContent("#gate")) + " status=" + JSON.stringify(await status())); });
  assert.ok(await popup.isHidden("#controls") && await popup.isHidden("#who"), "only the gate shows when signed out");
  assert.equal((await status()).signedIn, false);
  await sleep(1500);
  assert.equal((await status()).signedIn, false, "nothing signs in again by itself after Sign out");
  await popup.goto(popupUrl);
  await popup.waitForFunction(() => document.querySelector("#opName").textContent === "luca", null, { timeout: 30000 });
  await until(async () => (await status()).connected, "the extension to connect again");
  step("  signed out: gate shown, nothing signs in by itself; reopened: signed in again");

  // ---- 3. Start / Stop capture ----
  step("Start support and Stop: this tab is listened to");
  const call = await context.newPage();
  await call.goto(meetingUrl);
  const browser = cdp;
  const triggerOnCall = async () => {
    await call.bringToFront();
    const { targetInfos } = await browser.send("Target.getTargets", { filter: [{ type: "tab", exclude: false }] });
    // Capturing a tab requires the user to click the extension's button on it.
    await browser.send("Extensions.triggerAction", { id, targetId: targetInfos.find((t) => t.url === call.url()).targetId });
  };
  await triggerOnCall();
  await popup.waitForFunction(() => !document.querySelector("#start").disabled, null, { timeout: 30000 })
    .catch(async () => { throw new Error("Start support stayed disabled: " + JSON.stringify(await status()) + " · " + await popup.textContent("#msg")); });
  await startSupport(popup, "wrong-password");
  await popup.waitForFunction(() => document.querySelector("#startMsg").textContent === "Incorrect password", null, { timeout: 20000 });
  assert.equal((await status()).capturing, false, "a wrong password starts nothing");
  assert.ok(await popup.isVisible("#startDialog"), "the password box stays open to try again");
  assert.equal(await popup.inputValue("#startPassword"), "", "the typed password is not kept in the box");
  await popup.click("#startCancel");
  await triggerOnCall();
  await startSupport(popup, "luca-pw");
  await popup.waitForFunction(() => /^Listening to this tab/.test(document.querySelector("#msg").textContent), null, { timeout: 60000 });
  assert.equal(await popup.locator("dialog[open]").count(), 0, "the password box closes once support starts");
  const listening = await status();
  assert.deepEqual([listening.capturing, listening.source], [true, "tab"], "the capture source is the tab");
  assert.match(await popup.getAttribute("#dot", "class"), /live/, "the indicator is red while capturing");
  assert.equal(await popup.textContent("#start"), "Stop support");
  await popup.click("#start");
  await popup.waitForFunction(() => document.querySelector("#start").textContent === "Start support", null, { timeout: 20000 });
  await until(async () => !(await status()).capturing, "capture to stop");
  step("  wrong password refused; right password → Listening to this tab → Stop support");

  // The overlay's panel, driven through the service.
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
      await sleep(250);
    }
  };
  async function clearCase() {
    await panel.locator('button[data-a="clear"]').evaluate((button) => { window.confirm = () => true; button.click(); });
    await panel.waitForFunction(() => !document.querySelector("div").shadowRoot.querySelector(".row:not(.partial)"));
  }

  step("A question typed in the overlay's question box");
  await panel.fill(".askf textarea", "What is the shop's address?");
  await panel.press(".askf textarea", "Enter");
  const typed = await answered(/shop's address/, 30000);
  assert.match(typed.answer, /^Reply to: /);
  assert.equal(await panel.inputValue(".askf textarea"), "", "the box empties once the question is sent");
  step(`  typed: "${typed.question}" → "${typed.answer.slice(0, 40)}…"`);
  step("Save as text: the questions and answers download as a text file");
  const [saved] = await Promise.all([panel.waitForEvent("download"), panel.click(".save")]);
  assert.match(saved.suggestedFilename(), /^conversation-\d+-\d{4}-\d{2}-\d{2}\.txt$/);
  const savedText = readFileSync(await saved.path(), "utf8");
  assert.match(savedText, /^Case \d+ — \d{4}-\d{2}-\d{2}\n\nQ: What is the shop's address\?\nA: Reply to: What is the shop's address\?/);
  step("  " + saved.suggestedFilename() + ": " + JSON.stringify(savedText.slice(0, 60)) + "…");
  step("Insert puts the box's text in as the latest answer; New starts a new conversation");
  await panel.fill(".askf textarea", "Main Street 1");
  await panel.click(".fb .ins");
  await until(async () => (await rows()).some((row) => /shop's address/.test(row.question) && row.answer === "Main Street 1"), "the inserted answer");
  assert.equal(await panel.inputValue(".askf textarea"), "", "the box empties once the answer is inserted");
  await clearCase();
  await panel.click(".cases .new");
  await panel.waitForFunction(() => document.querySelector("div").shadowRoot.querySelector(".msg").textContent === "A new conversation.");
  step("  inserted, then a new conversation");
  step("Settings > Capture: one program is the standard, so Chrome is asked for a program's window only");
  const chipNames = () => panel.locator(".chip:not(.up) .nm").allTextContents();
  assert.equal(await panel.locator(".settings .carea select").inputValue(), "window");
  const programWindow = context.waitForEvent("page", { predicate: (page) => page.url().includes("/capture.html"), timeout: 30000 });
  await panel.click('.fb .cap[data-kind="image"]');
  const chooser = await programWindow;
  assert.equal(new URL(chooser.url()).searchParams.get("area"), "window");
  // Under Xvfb there is no program window to pick, and the test does not pick one: closing the window ends it.
  await chooser.close().catch(() => {});
  await panel.waitForFunction(() => /capture window was closed|Nothing was shared/.test(
    document.querySelector("div").shadowRoot.querySelector(".msg").textContent), null, { timeout: 30000 })
    .catch(async (err) => { throw new Error(err.message + ": " + await panel.locator(".msg").textContent()); });
  assert.equal(await panel.locator(".chip").count(), 0);
  assert.ok(!(await panel.locator('.fb .cap[data-kind="image"]').isDisabled()), "Capture-Image can be pressed again");
  await panel.click('[data-a="settings"]');
  await panel.locator(".settings .carea select").selectOption("screen");
  await until(async () => (await popup.evaluate(() => chrome.storage.local.get("captureArea"))).captureArea === "screen",
    "Entire screen to be kept");
  await panel.click('[data-a="settings"]');
  step("  the capture window asked for a program; Entire screen chosen for the steps below");
  step("Capture-Image puts a picture of this computer's screen in the question; Ask sends it with the question");
  await panel.click('.fb .cap[data-kind="image"]');
  await until(async () => (await chipNames()).some((name) => /^screen-[\d-]+\.jpg$/.test(name)), "the screen's picture in the question", 30000)
    .catch(async (err) => { throw new Error(err.message + ": " + await panel.locator(".msg").textContent()); });
  assert.equal(await panel.locator(".chip img").count(), 1, "with its thumbnail");
  await panel.fill(".askf textarea", "What is on my screen?");
  await panel.press(".askf textarea", "Enter");
  const shown = await answered(/What is on my screen\?/, 30000);
  assert.match(shown.question, /^What is on my screen\?\n?\[Picture: screen-[\d-]+\.jpg\]$/);
  assert.match(shown.answer, /\(1 pictures\)$/, "the model got the picture");
  assert.equal(await panel.locator(".chip").count(), 0, "the question took the file");
  step(`  "${shown.question.replace("\n", " ")}" → "${shown.answer.slice(-40)}"`);
  step("Capture-Video records the screen until Stop; × takes a file out of the question again");
  await panel.click('.fb .cap[data-kind="video"]');
  await panel.waitForFunction(() => /^Stop/.test(document.querySelector("div").shadowRoot.querySelector('.cap[data-kind="video"]').textContent),
    null, { timeout: 30000 });
  await sleep(2500);
  await panel.click('.fb .cap[data-kind="video"]');
  await until(async () => (await chipNames()).some((name) => /^screen-[\d-]+\.webm$/.test(name)), "the screen recording in the question", 30000);
  await panel.click(".chip .x");
  assert.equal(await panel.locator(".chip").count(), 0);
  step("  recorded, then taken out");
  step("Capture-Audio with no call running: Chrome shares the screen without sound here (Linux), and the box says so");
  await panel.click('.fb .cap[data-kind="audio"]');
  await panel.waitForFunction(() => /shared no sound/.test(document.querySelector("div").shadowRoot.querySelector(".msg").textContent),
    null, { timeout: 30000 });
  assert.equal(await panel.locator(".chip").count(), 0);
  step("Capture-Audio while support runs records the call it hears, with no window; asked from the website, Chrome's choice comes up");
  const captureWindows = () => context.pages().filter((page) => page.url().includes("/capture.html")).length;
  await triggerOnCall();
  await startSupport(popup, "luca-pw");
  await popup.waitForFunction(() => /^Listening to this tab/.test(document.querySelector("#msg").textContent), null, { timeout: 60000 });
  await panel.click('.fb .cap[data-kind="audio"]');
  await panel.waitForFunction(() => /^Stop/.test(document.querySelector("div").shadowRoot.querySelector('.cap[data-kind="audio"]').textContent),
    null, { timeout: 20000 });
  assert.equal(captureWindows(), 0, "no capture window: the call is already heard");
  await sleep(1500);
  await panel.click('.fb .cap[data-kind="audio"]');
  await until(async () => (await chipNames()).some((name) => /^sound-[\d-]+\.webm$/.test(name)), "the call's sound in the question", 30000)
    .catch(async (err) => { throw new Error(err.message + ": " + await panel.locator(".msg").textContent()); });
  await panel.click(".chip .x");
  // The same press on the website (signed in as luca there) reaches this extension, which never records the call
  // for it unasked: the capture window opens and Chrome asks which screen or tab to share.
  // The website open in the same Chrome: the same computer.
  const thisComputer = (await worker.evaluate(() => chrome.storage.local.get("deviceId"))).deviceId;
  const website = await fetch(serverUrl + "/api/login", { method: "POST", headers: json,
    body: JSON.stringify({ username: config.username, password: "luca-pw", device: thisComputer }) });
  assert.equal(website.status, 200, await website.clone().text());
  const cookie = website.headers.getSetCookie()[0].split(";")[0];
  const opened = context.waitForEvent("page", { predicate: (page) => page.url().includes("/capture.html"), timeout: 30000 });
  const asked = await fetch(serverUrl + "/api/capture", { method: "POST", headers: { ...json, Cookie: cookie },
    body: JSON.stringify({ kind: "audio", action: "start" }) });
  assert.equal(asked.status, 200, await asked.clone().text());
  await opened;
  await popup.click("#start");
  await popup.waitForFunction(() => document.querySelector("#start").textContent === "Start support", null, { timeout: 20000 });
  await until(async () => !(await status()).capturing, "capture to stop");
  step("  the call's sound went in and out of the question; the website's press opened the capture window");

  step("Video chat case: an earlier case picked in the panel is opened, and Start support continues it");
  const casesNow = async () => (await fetch(serverUrl + "/api/cases", { headers: { Cookie: cookie } })).json();
  // An earlier case with a question in it, then New: the case on screen is a fresh one.
  assert.equal((await fetch(serverUrl + "/api/ask", { method: "POST", headers: { ...json, Cookie: cookie },
    body: JSON.stringify({ text: "A question in an earlier case?" }) })).status, 200);
  assert.equal((await fetch(serverUrl + "/api/cases", { method: "POST", headers: { ...json, Cookie: cookie }, body: "{}" })).status, 200);
  const picker = panel.locator(".cases .pick select");
  await until(async () => (await picker.locator("option").count()) >= 2, "the picker to list the earlier cases", 20000)
    .catch(async (err) => { throw new Error(err.message + ": " + JSON.stringify(await casesNow()) + " " +
      JSON.stringify(await picker.locator("option").allInnerTexts()) + " " + await panel.locator(".msg").textContent()); });
  const shownCase = Number(await picker.inputValue());
  const earlier = Math.min(...(await casesNow()).cases.map((c) => c.id));
  assert.notEqual(earlier, shownCase, "an earlier case than the one shown");
  await picker.selectOption(String(earlier));
  await until(async () => (await casesNow()).continues === earlier, "the picked case to be opened for the account");
  await panel.waitForFunction((id) => document.querySelector("div").shadowRoot.querySelector(".msg").textContent ===
    `Case ${id} is open. Start support continues it.`, earlier, { timeout: 10000 });
  await popup.waitForFunction((id) => document.querySelector("#continues").textContent.startsWith(`Start support continues Case ${id},`),
    earlier, { timeout: 20000 });
  const before = (await casesNow()).cases.length;
  await triggerOnCall();
  await startSupport(popup, "luca-pw");
  await popup.waitForFunction(() => /^Listening to this tab/.test(document.querySelector("#msg").textContent), null, { timeout: 60000 })
    .catch(async (err) => { throw new Error(err.message + ": popup says " + JSON.stringify(await popup.textContent("#msg")) + " · " +
      JSON.stringify(await popup.textContent("#startMsg")) + " · " + JSON.stringify(await status()) + " · " + JSON.stringify(await casesNow())); });
  const during = await casesNow();
  assert.deepEqual([during.recording, during.cases.length], [earlier, before], "support went on in the picked case, with no new one");
  assert.equal(Number(await picker.inputValue()), earlier, "the panel shows the case support runs in");
  await popup.click("#start");
  await popup.waitForFunction(() => document.querySelector("#start").textContent === "Start support", null, { timeout: 20000 });
  await until(async () => !(await status()).capturing, "capture to stop");
  // Started again with nothing picked: it goes on in the same case, every time.
  await triggerOnCall();
  await startSupport(popup, "luca-pw");
  await popup.waitForFunction(() => /^Listening to this tab/.test(document.querySelector("#msg").textContent), null, { timeout: 60000 });
  const again = await casesNow();
  assert.deepEqual([again.recording, again.cases.length], [earlier, before], "Start support again: the same case, no new one");
  await popup.click("#start");
  await popup.waitForFunction(() => document.querySelector("#start").textContent === "Start support", null, { timeout: 20000 });
  await until(async () => !(await status()).capturing, "capture to stop");
  await panel.click(".cases .new");   // New: a fresh case, which the next Start support goes on in.
  await until(async () => { const now = await casesNow(); return now.continues !== earlier && now.continues === now.open; },
    "New to open a fresh case");
  step("  picked Case " + earlier + " → Start support recorded in it, twice; New opened a fresh case");

  // ---- 7. Real audio: needs a window ----
  if (headed) {
    step("Tab capture: a page playing the recording stands in for a meeting tab (headed)");
    const setEvery = async (ms) => assert.equal((await adminApi("/api/models", "PUT", { audio_every: ms })).status, 200);
    const startCapture = async () => {
      await triggerOnCall();
      await startSupport(popup, "luca-pw");
      await popup.waitForFunction(() => /^Listening to this tab/.test(document.querySelector("#msg").textContent), null, { timeout: 90000 });
      return popup.textContent("#msg");
    };
    // Returns how long the server took to report that the call is no longer transcribed.
    const stopCapture = async () => {
      const pressed = Date.now();
      await popup.click("#start");
      await panel.waitForSelector(".bar .dot.live", { state: "hidden", timeout: 20000 });
      return ((Date.now() - pressed) / 1000).toFixed(1) + " s";
    };
    await popup.selectOption("#mode", "current");   // the operator build starts on Manual; answer as sentences finish
    await popup.waitForFunction(async () => (await chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "status" } })).mode === "current");
    {
      const began = Date.now();
      const message = await startCapture();
      await panel.waitForSelector(".bar .dot.live", { state: "visible" });   // The bar says support is running.
      const partial = panel.waitForSelector(".row.partial", { timeout: 60000 }).then(() => true, () => false);
      const heard = await answered(/country/i);
      assert.match(heard.answer, /^Reply to: /);
      assert.match(message, /Opus audio, sent at once/, "the default sends call audio as soon as it is compressed");
      assert.ok(await partial, "live partial text appeared");
      step(`tab, server: "${heard.question}" → answered in ${((Date.now() - began) / 1000).toFixed(1)} s (${message})`);
      // The page keeps playing while it is captured.
      const position = () => call.evaluate(() => { const a = document.querySelector("audio"); return a.paused ? -1 : a.currentTime; });
      const earlier = await position();
      await call.waitForTimeout(1500);
      assert.ok(earlier >= 0 && await position() !== earlier, "the meeting keeps playing");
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
      const shown = await worker.evaluate(async (url) => chrome.tabs.sendMessage((await chrome.tabs.query({ url: url + "*" }))[0].id,
        { to: "content", type: "overlay", show: true }), call.url());
      assert.deepEqual(shown, { shown: true });
      await call.waitForTimeout(1500);
      const picture = process.argv.indexOf("--screenshot");
      if (picture > 0) await call.screenshot({ path: process.argv[picture + 1] });
      step(`  stop recognized after ${await stopCapture()}`);
      await clearCase();
    }

    step("Call audio gathered for 3000 ms, the longest setting");
    await setEvery(3000);
    {
      const began = Date.now();
      const message = await startCapture();
      assert.match(message, /Opus audio every 3000 ms/);
      const hit = await answered(/country/i);
      step(`server, 3000 ms: "${hit.question}" → answered in ${((Date.now() - began) / 1000).toFixed(1)} s (${message})`);
      step(`  stop recognized after ${await stopCapture()}`);
      await clearCase();
    }
    await setEvery(0);

    step("Manual mode: speech waits for Generate Answer");
    await popup.selectOption("#mode", "manual");
    await popup.waitForFunction(async () => (await chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "status" } })).mode === "manual");
    await startCapture();
    await panel.waitForSelector(".row.partial", { timeout: 60000 });
    await panel.waitForFunction(() => /american/i.test(document.querySelector("div").shadowRoot.querySelector(".row.partial")?.textContent || ""), null, { timeout: 60000 });
    assert.deepEqual(await rows(), [], "nothing is answered before the button");
    const clicked = Date.now();
    await panel.click(".foot .gen");
    await panel.waitForFunction(() => [...document.querySelector("div").shadowRoot.querySelectorAll(".row:not(.partial) .a")]
      .some((a) => a.textContent), null, { timeout: 60000, polling: 50 });
    const firstText = ((Date.now() - clicked) / 1000).toFixed(1);
    const manual = await answered(/american/i);
    step(`manual: "${manual.question}" → "${manual.answer.slice(0, 40)}…", first answer text ${firstText} s after the click`);
    await stopCapture();
    await clearCase();

    step("The server's own events: what is said shows in the question view, Generate Answer answers it");
    await startCapture();
    const inPanel = (fn) => panel.waitForFunction(fn, null, { timeout: 60000, polling: 50 });
    await inPanel(() => { const p = document.querySelector("div").shadowRoot.querySelector(".panel");
      return p.classList.contains("method2") && p.querySelector(".qtext.speech") && /american/i.test(p.querySelector(".qtext").textContent); });
    await panel.click(".foot .gen");
    // The recording loops, so the other person "talks" again soon after: the answer must show before that.
    await inPanel(() => { const p = document.querySelector("div").shadowRoot.querySelector(".panel");
      return /american/i.test(p.querySelector(".qtext").textContent) && p.querySelector(".abox").textContent.length > 5; });
    step("  the answer showed under its question");
    await stopCapture();
    await clearCase();
    await popup.selectOption("#mode", "manual");
  } else step("Real tab audio → transcription → answers skipped: run with --headed (xvfb-run -a node e2e.mjs --headed)");

  // ---- 8. The console ----
  step("Console: the Operators card creates, renames, rotates and deletes builds");
  const consolePage = await context.newPage();
  consolePage.on("dialog", (dialog) => dialog.accept());
  await consolePage.goto(serverUrl);
  await consolePage.fill("#username", "admin");
  await consolePage.fill("#password", PASSWORD);
  await consolePage.click("#authSubmit");
  await consolePage.waitForSelector("#pages", { state: "visible" });
  assert.deepEqual(await pages(consolePage), { tabs: ["Home", "Models", "Accounts"], open: "home" }, "the administrator starts on Home");
  await consolePage.click('#pages a[data-page="accounts"]');
  await consolePage.waitForSelector("#operatorName", { state: "visible" });
  assert.equal((await pages(consolePage)).open, "accounts", "Accounts holds the Accounts list and Operators");
  assert.equal(await consolePage.locator("#downloadNone, #downloadSmall, #svcPassword").count(), 0, "the generic and small-STT downloads and the service password are gone");
  assert.equal((await fetch(serverUrl + "/download/extension.zip", { headers: { Authorization: "Bearer " + admin } })).ok, false, "no generic extension download");
  assert.equal(await consolePage.locator("#profileCard, #profile, #extension").count(), 0, "no profile card and no Chrome extension card");
  assert.ok(await consolePage.isVisible("header #downloadMine"), "Download my extension sits in the top bar");
  assert.equal(await consolePage.evaluate(() => document.querySelector("#downloadMine").nextElementSibling.id), "who", "left of the name");
  await consolePage.waitForSelector("header #downloadWindows", { state: "visible" });
  assert.equal(await consolePage.evaluate(() => document.querySelector("#downloadWindows").nextElementSibling.id), "downloadMine",
    "Download for Windows sits left of Download my extension");
  await consolePage.waitForFunction(() => [...document.querySelectorAll("#users input.devname")].some((i) => i.value === "luca"));
  const rowFor = async (name) => {
    const index = await consolePage.evaluate((n) => [...document.querySelectorAll("#users tr")].findIndex((r) => r.querySelector("input.devname")?.value === n), name);
    return index < 0 ? null : consolePage.locator("#users tr").nth(index);
  };
  const lucaRowNow = await rowFor("luca");
  assert.equal(await lucaRowNow.getByRole("button", { name: "Rotate build" }).count(), 1, "the operator's row offers Rotate build");
  assert.equal(await lucaRowNow.getByRole("button", { name: "Reset password" }).count(), 1, "an operator's password can be reset");
  // Icons, not words: green when connected, red when not.
  await lucaRowNow.locator('[aria-label="Extension: connected"].ok').waitFor({ timeout: 10000 });
  assert.equal(await lucaRowNow.locator('[aria-label="Website: not connected"].off').count(), 1);
  assert.equal(await lucaRowNow.locator('.devices [role="img"].ok').count(), 1, "luca's computer shows as connected");
  assert.ok(!/127\.0\.0\.1|::1/.test(await consolePage.textContent("#users")), "no address anywhere in the accounts list");
  await consolePage.fill("#operatorName", "luca");
  await consolePage.click("#createOperator");
  await consolePage.waitForFunction(() => /already exists/.test(document.querySelector("#operatorMsg").textContent));
  await consolePage.fill("#operatorName", "mina");
  await consolePage.fill("#operatorPassword", "mina-pw");
  const [created] = await Promise.all([consolePage.waitForEvent("download"), consolePage.click("#createOperator")]);
  assert.equal(created.suggestedFilename(), "video-chat-extension.zip");
  await consolePage.waitForFunction(() => document.querySelector("#operatorMsg").textContent === "Created mina. Their build is downloading; send them the zip.");
  await consolePage.waitForFunction(() => [...document.querySelectorAll("#users input.devname")].some((i) => i.value === "mina"));
  const minaZip = join(work, "mina.zip");
  await created.saveAs(minaZip);
  execFileSync(python, ["-m", "zipfile", "-e", minaZip, join(work, "mina")]);
  const minaConfig = JSON.parse(readFileSync(join(work, "mina", "video-chat-extension", "config.json"), "utf8"));
  assert.equal(minaConfig.name, "mina");
  assert.notEqual(minaConfig.token, config.token, "each operator has their own token");
  // Rename (Enter), then Rotate build (a fresh zip downloads), then Delete.
  const minaName = (await rowFor("mina")).locator("input.devname");
  await minaName.fill("mina2");
  await minaName.press("Enter");
  await consolePage.waitForFunction(() => [...document.querySelectorAll("#users input.devname")].some((i) => i.value === "mina2"));
  const [rotated] = await Promise.all([consolePage.waitForEvent("download"), (await rowFor("mina2")).getByRole("button", { name: "Rotate build" }).click()]);
  assert.equal(rotated.suggestedFilename(), "video-chat-extension.zip");
  await (await rowFor("mina2")).getByRole("button", { name: "Delete" }).click();
  await consolePage.waitForFunction(() => ![...document.querySelectorAll("#users input.devname")].some((i) => i.value === "mina2"));
  assert.ok(await rowFor("luca"), "the loaded operator is untouched");
  step("  created mina (duplicate refused), renamed, rotated, deleted; the zip carries mina's own token");
  // The administrator manages models and how often call audio is sent, on the Models page. The page has its icon.
  await consolePage.click('#pages a[data-page="models"]');
  await consolePage.waitForFunction(() => document.querySelector("#audioEvery").value !== "");
  assert.ok(await consolePage.isVisible("#models"), "the Models card is shown to the administrator");
  assert.equal(await consolePage.inputValue("#audioEvery"), "0");
  // So do the Windows app's translation and voice models. Its download is in the top bar, for every account.
  assert.match(await consolePage.getAttribute("#downloadWindows", "title"), /^The Windows app · \d+ KB\. /);
  assert.ok(await consolePage.isVisible("#voiceModels"), "the Windows app's models are shown to the administrator");
  const [windows] = await Promise.all([consolePage.waitForEvent("download"), consolePage.click("#downloadWindows")]);
  assert.equal(windows.suggestedFilename(), "video-chat-windows.zip");
  const icon = await consolePage.evaluate(async () => {
    const r = await fetch(document.querySelector("link[rel=icon]").href);
    return r.status + " " + r.headers.get("content-type");
  });
  assert.equal(icon, "200 image/png");
  const picture = process.argv.indexOf("--screenshot");
  if (picture > 0) await consolePage.click('#pages a[data-page="accounts"]');
  if (picture > 0) await consolePage.locator("#service").screenshot({ path: process.argv[picture + 1].replace(/\.png$/, "-console.png") });
  await consolePage.close();

  // ---- 9. The standalone overlay ----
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
  const left = await page.evaluate(() => p.el.getBoundingClientRect().left);
  await box.hover(); await page.mouse.down(); await page.mouse.move(400, 300); await page.mouse.up();
  assert.equal(await page.evaluate(() => p.el.getBoundingClientRect().left), left, "pressing in the box does not drag");
  await box.click();
  await page.keyboard.type("Hello there");
  assert.equal(await box.inputValue(), "Hello there");
  assert.equal(await page.evaluate(() => window.keys), 0, "the page does not see the keys");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.asked.length === 1);
  assert.equal(await box.inputValue(), "");
  await page.locator('button[data-a="min"]').click();
  assert.equal(await page.evaluate(() => p.el.getBoundingClientRect().height), 40, "minimized to the title bar");
  await page.locator('button[data-a="min"]').click();
  assert.equal(await page.evaluate(() => p.el.getBoundingClientRect().height), overlay.height);
  await page.close();

  // ---- 10. Privacy checks, then rotate LAST ----
  step("Privacy: no token or transcript in chrome.storage; nobody outside this computer");
  const sessionToken = await inOffscreen(cdp, "token");
  assert.ok(typeof sessionToken === "string" && sessionToken.length >= 16, "the session token lives in the offscreen document's memory");
  const stored = await storage();
  const text = JSON.stringify(stored).toLowerCase();
  for (const word of ["country", "american", "shop's address"]) assert.ok(!text.includes(word), "no transcript in extension storage");
  for (const secret of [config.token, sessionToken]) assert.ok(!text.includes(secret.toLowerCase()), "no token in extension storage");
  step("  stored by the extension: " + Object.keys(stored).sort().join(", "));

  step("Rotate build: the old build is revoked on the spot, with no retry loop");
  const rotatedBuild = await unzip(await adminApi(`/api/admin/operators/${luca.id}/rotate`, "POST"), "luca-rotated");
  assert.equal(rotatedBuild.config.name, "luca");
  assert.equal(rotatedBuild.config.username, config.username, "same login name");
  assert.notEqual(rotatedBuild.config.token, config.token, "a new token");
  const lucaDevice = (await worker.evaluate(() => chrome.storage.local.get("deviceId"))).deviceId;
  const login = (token) => fetch(serverUrl + "/api/login", { method: "POST", headers: json,
    body: JSON.stringify({ username: config.username, password: token, client: "extension", device: lucaDevice }) });
  assert.equal((await login(config.token)).status, 401, "the old token no longer signs in");
  assert.equal((await login(rotatedBuild.config.token)).status, 200, "the new one does");
  // No reload: the offscreen document, still running the old build, is refused when it next talks to the server (any
  // authenticated call will do; clearing a case that does not exist is harmless).
  await popup.evaluate(() => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "clear", case_id: 0 } }));
  await until(async () => (await inOffscreen(cdp, "loginState")) === "revoked", "the old build to be revoked", 20000);
  await sleep(4000);   // longer than the 2 s retry floor: a retry would show as a pending timer or a changed state
  assert.deepEqual(await inOffscreen(cdp, "({ state: loginState, timer: loginTimer, token, signedOut })"),
    { state: "revoked", timer: null, token: "", signedOut: false }, "revoked: no retry pending, no session");
  assert.equal((await status()).signedIn, false);
  await popup.goto(popupUrl);   // opening the popup asks once more; the server refuses once more
  await popup.waitForFunction((text) => document.querySelector("#gate").textContent === text, GATE.revoked, { timeout: 20000 });
  assert.ok(await popup.isHidden("#controls") && await popup.isHidden("#who"), "only the revoked screen shows");
  await sleep(3000);
  assert.deepEqual(await inOffscreen(cdp, "({ state: loginState, timer: loginTimer })"), { state: "revoked", timer: null }, "still no retry after the popup asked");
  step("  revoked without a reload; no retry timer; popup shows the revoked screen");

  const storedAfter = JSON.stringify(await storage()).toLowerCase();
  for (const secret of [config.token, rotatedBuild.config.token, sessionToken]) assert.ok(!storedAfter.includes(secret.toLowerCase()), "no token in extension storage after rotation");
  assert.deepEqual([...outside], [], "no requests outside this computer");
  assert.deepEqual(errors, [], "no page errors");
  await context.close();
  llm.close();

  // ---- 11. A build with no name/token: not provisioned, no login attempt ----
  // Both shapes: the repository's placeholder config, and what the server writes for a build with no operator.
  // The "server" in the build is a counting stand-in, so any login attempt would show.
  const hits = [];
  const counter = createServer((request, response) => { hits.push(request.method + " " + request.url); response.statusCode = 404; response.end(); });
  await new Promise((resolve) => counter.listen(0, "127.0.0.1", resolve));
  const counterUrl = `http://127.0.0.1:${counter.address().port}`;
  for (const [label, shape] of [["placeholder config", { ...repoConfig, serverUrl: counterUrl }], ["serverUrl-only config", { serverUrl: counterUrl }]]) {
    step(`Unstamped build (${label}): the not-provisioned screen, and no login attempt`);
    const bare = join(work, "unstamped-" + label.split(" ")[0]);
    cpSync(extension, bare, { recursive: true });
    writeFileSync(join(bare, "config.json"), JSON.stringify(shape));
    const other = await launch(bare, "profile-" + label.split(" ")[0]);
    other.on("weberror", (error) => errors.push(error.error().message));
    const bareWorker = other.serviceWorkers()[0] || await other.waitForEvent("serviceworker");
    const bareId = new URL(bareWorker.url()).host;
    // The offscreen document is made when the extension is installed, long before anyone opens the popup. Wait for it, so
    // the popup is not opened in the first instant of a brand-new profile.
    const bareCdp = await other.browser().newBrowserCDPSession();
    await until(() => inOffscreen(bareCdp, "loginState").then((state) => state === "unprovisioned", () => false), "the build to report itself unprovisioned", 30000);
    const barePopup = await other.newPage();
    await barePopup.goto(`chrome-extension://${bareId}/popup.html`);
    await barePopup.waitForFunction((text) => document.querySelector("#gate").textContent === text, GATE.unprovisioned, { timeout: 20000 })
      .catch(async (e) => { throw new Error(e.message + " gate=" + JSON.stringify(await barePopup.textContent("#gate")) + " hits=" + JSON.stringify(hits)); });
    assert.ok(await barePopup.isHidden("#controls") && await barePopup.isHidden("#who"), "only the not-provisioned screen shows");
    const wait = await inOffscreen(bareCdp, "new Promise((r) => setTimeout(() => r({ state: loginState, timer: loginTimer, token, error }), 3500))");
    assert.deepEqual(wait, { state: "unprovisioned", timer: null, token: "", error: "" }, "unprovisioned: no session, no retry");
    assert.deepEqual(hits, [], "the unprovisioned build made no request to its server, so no login attempt");
    await other.close();
  }
  counter.close();

  // ---- 12. Website accounts: their own builds, and the computers they may sign in from ----
  step("Website accounts: Alex and Phoenix sign up on the website; the administrator approves them");
  const SIGNUP_DEVICE = { Alex: "dev-alex-signup-00000000000", Phoenix: "dev-phoenix-home-0000000000" };
  const ids = {};
  for (const name of ["Alex", "Phoenix"]) {
    assert.equal((await fetch(serverUrl + "/api/signup", { method: "POST", headers: json,
      body: JSON.stringify({ username: name, password: name + "-pw", device: SIGNUP_DEVICE[name] }) })).status, 201);
    ids[name] = (await (await adminApi("/api/admin/users")).json()).users.find((u) => u.username === name).id;
    assert.equal((await adminApi(`/api/admin/users/${ids[name]}`, "PUT", { status: "approved" })).status, 200);
    assert.equal((await accountRow(ids[name])).devices.length, 1, "the computer it signed up from came with the approval");
    await holdNewDevices(ids[name], true);
  }
  const unzipFile = (file, folder) => {
    execFileSync(python, ["-m", "zipfile", "-e", file, join(work, folder)]);
    const dir = join(work, folder, "video-chat-extension");
    return { dir, config: JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) };
  };
  // Download my extension, from the top bar of a signed-in website page.
  const download = async (page, folder) => {
    const [file] = await Promise.all([page.waitForEvent("download"), page.click("#downloadMine")]);
    assert.equal(file.suggestedFilename(), "video-chat-extension.zip");
    const path = join(work, folder + ".zip");
    await file.saveAs(path);
    await page.waitForFunction(() => document.querySelector("#downloadMine").className === "done");
    return unzipFile(path, folder);
  };
  // Load a build in a Chrome profile (a user data directory: one profile, one computer's browser).
  const signIn = async (build, profile, name) => {
    const ctx = await launch(build.dir, profile);
    ctx.on("weberror", (error) => errors.push(error.error().message));
    const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker");
    const extId = new URL(sw.url()).host;
    const page = await ctx.newPage();
    const url = `chrome-extension://${extId}/popup.html`;
    await page.goto(url);
    return { ctx, page, url, id: extId, cdp: await ctx.browser().newBrowserCDPSession(),
      status: () => page.evaluate(() => chrome.runtime.sendMessage({ to: "bg", type: "offscreen", cmd: { type: "status" } })),
      ready: () => page.waitForFunction((n) => document.querySelector("#opName").textContent === n && !document.querySelector("#controls").hidden, name, { timeout: 30000 }),
      gate: (text) => page.waitForFunction((t) => document.querySelector("#gate").textContent === t, text, { timeout: 30000 }) };
  };

  step("  Alex signs in to the website in a Chrome never used before: the new computer waits, the administrator allows it");
  const alexProfile = "profile-alex";
  const web = await chromium.launchPersistentContext(join(work, alexProfile), { channel: "chromium", headless: !headed });
  const websitePage = await web.newPage();
  await websitePage.goto(serverUrl);
  await websitePage.fill("#username", "Alex");
  await websitePage.fill("#password", "Alex-pw");
  await websitePage.click("#authSubmit");
  await websitePage.waitForFunction(() => /Waiting for the administrator/.test(document.querySelector("#authMsg").textContent), null, { timeout: 20000 });
  await answerAsk(ids.Alex, true, "website");
  await websitePage.waitForSelector("#downloadMine", { state: "visible", timeout: 20000 });
  await websitePage.waitForSelector("#downloadWindows", { state: "visible" });
  assert.equal(await websitePage.evaluate(() => document.querySelector("#downloadWindows").nextElementSibling.id), "downloadMine",
    "a website account has Download for Windows too, left of Download my extension");
  const [alexWindows] = await Promise.all([websitePage.waitForEvent("download"), websitePage.click("#downloadWindows")]);
  assert.equal(alexWindows.suggestedFilename(), "video-chat-windows.zip");
  assert.ok(await websitePage.isHidden("#windows"), "the Windows app card (models, typing speed) stays the administrator's");
  assert.ok(await websitePage.isHidden("#service"), "a website account does not see the Operators card");
  assert.deepEqual(await pages(websitePage), { tabs: [], open: "home" }, "a website account has Home only, with no page tabs");
  assert.ok(await websitePage.isVisible("#changePassword"), "a website account can change its own password next to its name");
  const alexDevices = (await accountRow(ids.Alex)).devices.length;
  assert.equal(alexDevices, 2, "sign-up computer + this Chrome");
  const alex1 = await download(websitePage, "alex-1");
  assert.deepEqual([alex1.config.serverUrl, alex1.config.name, alex1.config.username], [serverUrl, "Alex", "Alex"]);
  assert.ok(alex1.config.token.length >= 32 && alex1.config.token !== "Alex-pw", "a build token, not the website password");
  assert.ok(!("device" in alex1.config) && !("deviceId" in alex1.config), "a build carries no device ID");
  await web.close();

  step("  The same Chrome with Alex's build: it waits under its own new ID until the website is opened, then needs no second Allow");
  const a1 = await signIn(alex1, alexProfile, "Alex");
  await a1.gate(GATE.waiting);
  const alexSite = await a1.ctx.newPage();
  await alexSite.goto(serverUrl);   // site.js gives the extension this Chrome's approved device ID
  await a1.ready();
  const a1Status = await a1.status();
  assert.deepEqual([a1Status.signedIn, a1Status.name, a1Status.state], [true, "Alex", "ok"]);
  assert.equal((await accountRow(ids.Alex)).devices.length, alexDevices, "no device was added: one computer, one approval");
  await until(async () => { const row = await accountRow(ids.Alex); return row.website && row.extension === "connected"; }, "Alex's website and extension to show as connected");

  step("  Downloading again: the previous build keeps working; the new one, in the same Chrome, adopts the same device with no Allow");
  await alexSite.waitForSelector("#downloadMine", { state: "visible" });
  const alex2 = await download(alexSite, "alex-2");
  assert.notEqual(alex2.config.token, alex1.config.token);
  assert.equal((await accountRow(ids.Alex)).builds, 2, "two builds of one account");
  await sleep(1500);
  assert.equal(await inOffscreen(a1.cdp, "loginState"), "ok", "the first build is still signed in");
  assert.equal((await accountRow(ids.Alex)).extension, "connected");
  await a1.ctx.close();
  const a2 = await signIn(alex2, alexProfile, "Alex");
  const site2 = await a2.ctx.newPage();
  await site2.goto(serverUrl);
  await a2.ready();
  assert.equal((await accountRow(ids.Alex)).devices.length, alexDevices, "still no new device");
  await until(async () => (await accountRow(ids.Alex)).extension === "connected", "the new build to connect");

  step("  The administrator deletes this computer: the extension is signed out at once and its next sign-in waits again");
  const chromeDevice = (await accountRow(ids.Alex)).devices.find((d) => d.connected);
  assert.ok(chromeDevice, "this Chrome is the connected device");
  assert.equal((await adminApi(`/api/admin/users/${ids.Alex}/devices/${chromeDevice.id}`, "DELETE")).status, 200);
  await until(async () => (await inOffscreen(a2.cdp, "loginState")) === "waiting", "the extension to wait for the administrator again", 20000);
  assert.equal((await accountRow(ids.Alex)).devices.length, alexDevices - 1);
  await a2.ctx.close();
  await until(async () => (await accountRow(ids.Alex)).extension === "offline", "the extension to show as not connected");

  step("  Phoenix's build in a Chrome that never opened the website: a new computer; refused, it stops; asked again and allowed, it signs in");
  const phoenixSession = (await (await fetch(serverUrl + "/api/login", { method: "POST", headers: json,
    body: JSON.stringify({ username: "Phoenix", password: "Phoenix-pw", client: "extension", device: SIGNUP_DEVICE.Phoenix }) })).json()).token;
  const phoenixZip = await fetch(serverUrl + "/api/me/extension", { method: "POST", headers: { Authorization: "Bearer " + phoenixSession } });
  assert.equal(phoenixZip.status, 200);
  writeFileSync(join(work, "phoenix.zip"), Buffer.from(await phoenixZip.arrayBuffer()));
  const phoenix = unzipFile(join(work, "phoenix.zip"), "phoenix");
  const p1 = await signIn(phoenix, "profile-phoenix", "Phoenix");
  await p1.gate(GATE.waiting);
  assert.ok(await p1.page.isHidden("#controls"), "nothing to use while the administrator has not answered");
  await answerAsk(ids.Phoenix, false, "extension");
  await p1.gate(GATE.denied);
  await sleep(3000);
  assert.deepEqual(await inOffscreen(p1.cdp, "({ state: loginState, timer: loginTimer, token })"), { state: "denied", timer: null, token: "" }, "denied: no retry, no session");
  await p1.page.goto(p1.url);
  await p1.gate(GATE.waiting);
  await answerAsk(ids.Phoenix, true, "extension");
  await p1.ready();

  const meet = await p1.ctx.newPage();
  await meet.goto(meetingUrl);
  const triggerPhoenix = async () => {
    await meet.bringToFront();
    const { targetInfos } = await p1.cdp.send("Target.getTargets", { filter: [{ type: "tab", exclude: false }] });
    await p1.cdp.send("Extensions.triggerAction", { id: p1.id, targetId: targetInfos.find((t) => t.url === meet.url()).targetId });
  };
  const tryStart = async (password, expect) => {
    await triggerPhoenix();
    await startSupport(p1.page, password);
    await p1.page.waitForFunction((t) => document.querySelector("#startMsg").textContent === t, expect, { timeout: 20000 });
    await p1.page.click("#startCancel");
  };
  step("  Start support set to Admin approval: the right password waits; the administrator denies, then allows");
  const adminBrowser = await chromium.launch({ channel: "chromium", headless: !headed });
  const adminPage = await adminBrowser.newPage();
  adminPage.on("pageerror", (error) => errors.push(error.message));
  for (const name of ["Alex", "Phoenix"]) await holdNewDevices(ids[name], false);
  await adminPage.goto(serverUrl + "/#accounts");
  await adminPage.fill("#username", "admin");
  await adminPage.fill("#password", PASSWORD);
  await adminPage.click("#authSubmit");
  await adminPage.waitForFunction(() => [...document.querySelectorAll("#users tr")].some((r) => r.cells[0]?.textContent.includes("Phoenix")));
  assert.deepEqual(await adminPage.$$eval("#admin thead th", (ths) => ths.map((t) => t.textContent)),
    ["Name", "Permission", "Devices", "Connected", "Start support", "Extensions", "Actions"], "Permission instead of Status; an Extensions column");
  const phoenixCell = () => adminPage.locator("#users tr").filter({ has: adminPage.locator("td:first-child", { hasText: "Phoenix" }) }).locator("td.support");
  assert.equal(await phoenixCell().locator("select").inputValue(), "auto", "Automatic unless the administrator chooses");
  await phoenixCell().locator("select").selectOption("approval");
  await until(async () => (await accountRow(ids.Phoenix)).support_approval === true, "the setting to reach the server");
  const supportWaiting = "Waiting for the administrator to allow Start support…";
  const startAndWait = async () => {
    await triggerPhoenix();
    await startSupport(p1.page, "Phoenix-pw");
    await p1.page.waitForFunction((t) => document.querySelector("#startMsg").textContent === t, supportWaiting, { timeout: 20000 });
    await adminPage.bringToFront();
    await phoenixCell().getByText("Wants to start support").waitFor({ timeout: 20000 });
  };
  await startAndWait();
  assert.equal((await p1.status()).uploading, false, "nothing is sent before Allow");
  await phoenixCell().getByRole("button", { name: "Deny" }).click();
  await p1.page.waitForFunction(() => document.querySelector("#startMsg").textContent === "The administrator did not allow Start support.", null, { timeout: 20000 });
  await p1.page.click("#startCancel");
  await until(async () => (await p1.status()).capturing === false, "the denied Start support to let go of the tab");
  await startAndWait();
  await phoenixCell().getByRole("button", { name: "Allow" }).click();
  await until(async () => (await p1.status()).uploading === true, "support to start after Allow", 20000);
  assert.ok(await p1.page.isHidden("#startDialog[open]"), "the password dialog closed by itself");
  await p1.page.click("#start");   // Stop support
  await until(async () => (await p1.status()).capturing === false, "support to stop");
  await adminBrowser.close();

  step("  Start support: five wrong passwords, then even the right one is refused for a while");
  for (let i = 0; i < 5; i++) await tryStart("not-it", "Incorrect password");
  await tryStart("Phoenix-pw", "Too many wrong passwords. Try again in a few minutes.");
  assert.equal((await p1.status()).capturing, false, "nothing was captured");
  await p1.ctx.close();
  step("  each website account used its own build and its own approved computers; passwords guarded Start support");

  assert.deepEqual(errors, [], "no page errors");
  meeting.close();
  console.log("PASS");
}

main().then(() => 0, (error) => { console.error(error); return 1; }).then((code) => {
  children.forEach((child) => child.kill());
  rmSync(work, { recursive: true, force: true });
  process.exit(code);
});
