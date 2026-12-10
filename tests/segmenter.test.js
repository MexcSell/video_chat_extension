// Run with: node --test tests/segmenter.test.js
// Mirrors the audio fixtures of server/test_server.py so the browser pauses like the server.
const test = require("node:test");
const assert = require("node:assert");
const Segmenter = require("../extension/segmenter.js");

const loud = () => new Int16Array(1600).fill(5000);
const quiet = () => new Int16Array(1600);

function setup(mode, answers = {}) {
  const calls = [], finals = [], partials = [];
  const engine = {
    accepted: 0, resets: 0,
    accept(chunk) { this.accepted += chunk.length; },
    reset() { this.resets++; },
    async transcribe(chunks, partial) {
      calls.push({ samples: chunks.reduce((n, c) => n + c.length, 0), partial });
      return partial ? (answers.partial ?? "A test") : (answers.final ?? "A test question");
    },
  };
  const seg = new Segmenter({ engine, mode, silence: 0.7, paragraph: 1.8, maxUtter: 15, partialEvery: 1.2,
    onText: (text, boundary) => { finals.push([text, boundary]); }, onPartial: text => { partials.push(text); } });
  const feed = async (make, count) => { for (let i = 0; i < count; i++) await seg.feed(make()); };
  return { seg, engine, calls, finals, partials, feed };
}

test("a short pause ends the utterance", async () => {
  const t = setup("current");
  await t.feed(quiet, 5);
  await t.feed(loud, 6);
  await t.feed(quiet, 6);
  assert.deepStrictEqual(t.finals, []);
  await t.feed(quiet, 1);                         // 0.7 s of silence
  assert.deepStrictEqual(t.finals, [["A test question", true]]);
  // Three chunks of pre-roll, the speech, and the pause all reach the recognizer.
  assert.strictEqual(t.calls.at(-1).samples, (3 + 6 + 7) * 1600);
  assert.strictEqual(t.engine.accepted, (3 + 6 + 7) * 1600);
  await t.feed(quiet, 30);
  assert.strictEqual(t.finals.length, 1);         // Silence alone starts nothing.
});

test("paragraph mode waits for the longer pause", async () => {
  const t = setup("paragraph");
  await t.feed(loud, 6);
  await t.feed(quiet, 8);
  assert.deepStrictEqual(t.finals, []);
  await t.feed(quiet, 12);
  assert.deepStrictEqual(t.finals, [["A test question", true]]);
});

test("partials appear while someone is still talking", async () => {
  const t = setup("current");
  await t.feed(loud, 13);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepStrictEqual(t.partials, ["A test"]);
  await t.feed(quiet, 7);
  assert.strictEqual(t.finals.length, 1);
});

test("long speech is recognized in pieces", async () => {
  const current = setup("current");
  await current.feed(loud, 150);                  // 15 s without a pause
  assert.deepStrictEqual(current.finals, [["A test question", true]]);

  const paragraph = setup("paragraph");
  await paragraph.feed(loud, 150);
  assert.deepStrictEqual(paragraph.finals, [["A test question", false]]);   // The paragraph stays open.
  await paragraph.feed(quiet, 18);
  // The pause closes it. Silence is not sent to the recognizer.
  assert.deepStrictEqual(paragraph.finals, [["A test question", false], ["", true]]);
  assert.strictEqual(paragraph.calls.filter(c => !c.partial).length, 1);
  assert.strictEqual(paragraph.engine.resets, 1);
});

test("flush finishes the speech in progress", async () => {
  const t = setup("manual");
  await t.feed(loud, 6);
  await t.seg.flush();
  assert.deepStrictEqual(t.finals, [["A test question", true]]);
  await t.seg.flush();                            // Nothing pending: an empty final, no recognition.
  assert.deepStrictEqual(t.finals.at(-1), ["", true]);
  assert.strictEqual(t.calls.filter(c => !c.partial).length, 1);
});

test("a blip shorter than a quarter second is ignored", async () => {
  const t = setup("current");
  await t.feed(loud, 1);
  await t.seg.flush();
  assert.deepStrictEqual(t.finals, [["", true]]);
  assert.strictEqual(t.calls.length, 0);
});

test("noise transcripts are dropped", async () => {
  for (const junk of ["Thank you.", " you ", "[BLANK_AUDIO]", "(upbeat music)", "the"]) {
    const t = setup("current", { final: junk });
    await t.feed(loud, 6);
    await t.feed(quiet, 7);
    assert.deepStrictEqual(t.finals, [["", true]], junk);
  }
  assert.strictEqual(Segmenter.clean("  Thank you for  coming. "), "Thank you for coming.");
});

test("the gate follows the background level", async () => {
  const t = setup("current");
  const hum = () => new Int16Array(1600).fill(200);       // Steady room noise.
  await t.feed(hum, 100);
  assert.strictEqual(t.calls.length, 0);
  await t.feed(loud, 6);
  await t.feed(hum, 7);
  assert.strictEqual(t.finals.length, 1);
});
