// Run with: node --test tests/humantype.test.js
const test = require("node:test");
const assert = require("node:assert");
const { plan, replay, mulberry32 } = require("../extension/humantype.js");

const SAMPLES = [
  "Hello, how are you today? I think the meeting went well.",
  "Our shop is at 12 Market Street, open 9am–6pm. Call us: +1 (555) 010-2030!",
  "Ünïcödé façade naïve café — 日本語のテキスト and emoji 😀👍🏽 mixed in.",
  "line one\nline two\n\nafter a blank line",
  "a", "", "   leading and trailing spaces   ",
  "Extraordinarily long words like internationalization and responsibilities appear here.",
];

test("replaying the plan gives exactly the text, for many seeds", () => {
  for (const text of SAMPLES)
    for (let seed = 1; seed <= 300; seed++)
      assert.strictEqual(replay(plan(text, { rng: mulberry32(seed) })), text, `seed ${seed}: ${text}`);
});

test("with many typos the text still comes out right", () => {
  for (const text of SAMPLES)
    for (let seed = 1; seed <= 200; seed++)
      assert.strictEqual(replay(plan(text, { rng: mulberry32(seed), typos: 0.9 })), text);
});

test("slips happen and are erased with Backspace", () => {
  const actions = plan(SAMPLES[0].repeat(4), { rng: mulberry32(7), typos: 0.5 });
  assert.ok(actions.some(a => a.op === "back"));
});

test("no typos when they are turned off", () => {
  for (let seed = 1; seed <= 50; seed++) {
    const actions = plan(SAMPLES[0], { rng: mulberry32(seed), typos: 0 });
    const typed = actions.filter(a => a.op === "type").length;
    assert.ok(actions.every(a => a.op === "type") || typed > Array.from(SAMPLES[0]).length,
      "only a rare false start may erase anything");
  }
});

test("waits are whole, non-negative milliseconds, and the speed varies", () => {
  const actions = plan(SAMPLES[0].repeat(3), { rng: mulberry32(3) });
  assert.ok(actions.every(a => Number.isInteger(a.wait) && a.wait >= 0));
  const waits = actions.map(a => a.wait);
  assert.ok(Math.max(...waits) > 600, "there are thinking pauses");
  assert.ok(Math.min(...waits) < 150, "and quick bursts");
});

test("a new sentence starts after a longer pause than a word inside a burst", () => {
  let sentence = 0, word = 0, n = 0;
  for (let seed = 1; seed <= 100; seed++) {
    const a = plan("One two three. Four five six.", { rng: mulberry32(seed), typos: 0 });
    const text = a.map(x => x.text).join("");
    const at = text.indexOf("Four"), at2 = text.indexOf("two");
    sentence += a[at].wait; word += a[at2].wait; n++;
  }
  assert.ok(sentence / n > 2 * (word / n), `sentence ${sentence / n} vs word ${word / n}`);
});

test("about the asked speed overall", () => {
  const text = "the quick brown fox jumps over the lazy dog ".repeat(20);
  const total = plan(text, { rng: mulberry32(11), wpm: 60 }).reduce((s, a) => s + a.wait, 0);
  const wpm = (text.length / 5) / (total / 60000);
  assert.ok(wpm > 25 && wpm < 70, `effective ${wpm.toFixed(1)} wpm`);
});

test("a slip runs 1 to 4 letters before it is erased, and every length happens", () => {
  const runs = [];
  for (let seed = 1; seed <= 60; seed++) {
    const actions = plan(SAMPLES[0].repeat(3), { rng: mulberry32(seed), typos: 0.5 });
    let n = 0;
    for (const a of [...actions, { op: "type" }]) {
      if (a.op === "back") n++;
      else if (n) { runs.push(n); n = 0; }
    }
    assert.strictEqual(replay(actions), SAMPLES[0].repeat(3));
  }
  assert.ok(runs.every(n => n >= 1 && n <= 4), "erased at once: " + [...new Set(runs)]);
  const count = k => runs.filter(n => n === k).length;
  for (const k of [1, 2, 3, 4]) assert.ok(count(k) > runs.length / 10, `${k} letters: ${count(k)} of ${runs.length}`);
});

test("the speed is keys per second: 12 unless given, and twice the keys go about twice as fast", () => {
  const text = "Hello there how are you doing today my friend. ".repeat(8);
  const keysOnly = actions => actions.filter(a => a.op === "type").map(a => a.wait).sort((a, b) => a - b);
  const median = waits => waits[Math.floor(waits.length / 2)];
  const plain = median(keysOnly(plan(text, { rng: mulberry32(3), typos: 0 })));
  const twelve = median(keysOnly(plan(text, { rng: mulberry32(3), typos: 0, cps: 12 })));
  const fast = median(keysOnly(plan(text, { rng: mulberry32(3), typos: 0, cps: 24 })));
  assert.strictEqual(plain, twelve, "12 keys per second unless given");
  assert.ok(twelve > 1000 / 12 * 0.6 && twelve < 1000 / 12 * 1.2, `a key every ${twelve} ms at 12 keys per second`);
  assert.ok(Math.abs(fast * 2 - twelve) <= 3, `${fast} ms at 24, ${twelve} ms at 12`);
});
