/* Plans keystrokes that look like a person typing: words come in quick bursts, the typist stops to
 * think between phrases and before a new sentence, and now and then hits a wrong key, notices, erases
 * it and types it right. Pure and seeded, so it can be tested.
 *
 *   HumanType.plan(text, { rng, cps, typos }) -> [{ op: "type", text, wait } | { op: "back", wait }]
 *
 * cps is the typing speed in keys per second (12 unless given; wpm, words of five keys a minute, also works).
 *
 * `wait` is the milliseconds to wait before the action. Replaying the actions gives exactly `text`.
 */
(function (root) {
  const ROWS = ["qwertyuiop", "asdfghjkl", "zxcvbnm"];
  const NEAR = {};   // Keys next to each key on a QWERTY keyboard, for believable slips.
  ROWS.forEach((row, r) => [...row].forEach((key, c) => {
    const near = [row[c - 1], row[c + 1], ROWS[r - 1]?.[c], ROWS[r - 1]?.[c + 1], ROWS[r + 1]?.[c - 1], ROWS[r + 1]?.[c]];
    NEAR[key] = near.filter(Boolean).join("");
  }));
  const isLetter = ch => /^[A-Za-z]$/.test(ch);

  function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function plan(text, opts = {}) {
    const rng = opts.rng || Math.random;
    const cps = Math.min(30, Math.max(1, opts.cps || (opts.wpm ? opts.wpm / 12 : 12)));
    const typoRate = opts.typos ?? 0.06;   // Chance that a word gets a slip.
    const key = 1000 / cps;                // Average milliseconds per keystroke.
    const between = (a, b) => a + (b - a) * rng();
    const chance = p => rng() < p;
    const out = [];
    let pending = between(350, 800);       // Hands find the keys.

    const push = (op, ch, wait) => {
      out.push(op === "type" ? { op, text: ch, wait: Math.round(pending + wait) } : { op, wait: Math.round(pending + wait) });
      pending = 0;
    };
    let pace = 1, burst = 0;
    function keyWait(ch, prev, first) {
      let w = key * pace * between(0.55, 1.45);
      if (first) w *= 1.15;                          // Starting a word takes a little longer.
      else w *= 0.85;                                // Inside a word the fingers run on.
      if (ch === prev) w *= 0.7;                     // Double letters come quickly.
      if (/[A-Z!@#$%^&*()_+{}|:"<>?~]/.test(ch)) w *= 1.35;   // Shift.
      else if (/[0-9]/.test(ch)) w *= 1.2;
      else if (!/[a-z ]/i.test(ch)) w *= 1.25;       // Punctuation and other characters.
      if (chance(0.04)) w += key * between(1, 3);    // A small stumble.
      return w;
    }
    function typeRun(chars, first, prev) {
      chars.forEach((ch, i) => { push("type", ch, keyWait(ch, i ? chars[i - 1] : prev, first && i === 0)); });
    }
    function erase(n) {
      for (let i = 0; i < n; i++) push("back", "", (i ? between(55, 110) : between(90, 160)) * Math.min(pace, 1.2));
    }

    // How many letters a slip runs before the typist notices: 1 to 4, each as likely. A short word ends a
    // slip sooner, since the fingers do not run on past the word.
    const slipLength = () => 1 + Math.floor(rng() * 4);

    // A slip at letter i of the word: type what the fingers did, `length` wrong letters in all (the wrong
    // key and the letters typed on before noticing), erase them, and carry on correctly.
    function slip(word, i, prev, length) {
      const c = word[i], next = word[i + 1];
      const keep = ch => (c === c.toUpperCase() ? ch.toUpperCase() : ch);
      const kinds = ["near", "near", "near"];
      if (length >= 2) kinds.push("double");
      if (next && isLetter(next) && next.toLowerCase() !== c.toLowerCase()) kinds.push("skip", ...(length >= 2 ? ["swap"] : []));
      const kind = kinds[Math.floor(rng() * kinds.length)];
      let wrong;
      if (kind === "near") { const n = NEAR[c.toLowerCase()]; wrong = [keep(n[Math.floor(rng() * n.length)])]; }
      else if (kind === "double") wrong = [c, c];
      else if (kind === "swap") wrong = [next, c];
      else wrong = [next];                   // Skipped a letter.
      const used = kind === "swap" || kind === "skip" ? 2 : 1;  // Letters of the word the wrong keys stood for.
      // The fingers run on through the word until the slip is `length` letters long, then the typist sees it.
      // Only plain keys are typed past the slip, so one Backspace always erases one of them.
      for (const ch of word.slice(i + used)) {
        if (wrong.length >= length || ch.charCodeAt(0) > 127) break;
        wrong.push(ch);
      }
      typeRun(wrong, i === 0, prev);
      pending += between(220, 650);          // "Hm, that's wrong."
      erase(wrong.length);
      pending += between(80, 260);
    }

    // Split into words and the spaces between them, by code point so emoji and accents stay whole.
    const tokens = String(text).match(/\s+|\S+/g) || [];
    let prev = "", sentenceStart = true;
    tokens.forEach((tok, t) => {
      const chars = Array.from(tok);
      if (/^\s+$/.test(tok)) {
        typeRun(chars, false, prev);
        prev = chars[chars.length - 1];
        // Between words: keep going inside a burst, or stop and think.
        if (/\n/.test(tok)) pending += between(900, 2200);
        else if (sentenceStart) pending += between(650, 1900);   // A new sentence: think what to say next.
        else if (/[,;:]$/.test(tokens[t - 1] || "")) pending += between(250, 700);
        else if (--burst <= 0) {
          pending += chance(0.14) ? between(900, 2600)            // Stuck for a moment, a little confused.
            : between(180, 600);
          burst = 0;
        }
        return;
      }
      if (burst <= 0) {                     // A new burst of 1 to 4 related words, at its own pace.
        const r = rng();
        burst = r < 0.25 ? 1 : r < 0.6 ? 2 : r < 0.85 ? 3 : 4;
        pace = between(0.75, 1.25);
      }
      sentenceStart = false;
      const letters = chars.filter(isLetter).length;
      // Now and then a false start: a few letters, a pause, erased, then the word after all.
      if (t > 0 && letters >= 5 && chars.every(c => c.charCodeAt(0) < 128) && chance(0.012)) {
        const start = chars.slice(0, Math.floor(between(2, 4)));
        typeRun(start, true, prev);
        pending += between(500, 1300);
        erase(start.length);
        pending += between(500, 1400);
      }
      // A slip starts where the rest of the word has room for all of its letters, if the word allows.
      const length = slipLength();
      const room = i => chars.length - i >= length || i === 1;
      const at = letters >= 3 && chance(typoRate)
        ? chars.findIndex((c, i) => i >= Math.min(1, chars.length - 1) && isLetter(c) && room(i) && chance(0.35)) : -1;
      for (let i = 0; i < chars.length; i++) {
        if (i === at) slip(chars, i, i ? chars[i - 1] : prev, length);
        push("type", chars[i], keyWait(chars[i], i ? chars[i - 1] : prev, i === 0));
        if (chars.length >= 9 && i === Math.floor(chars.length / 2) && chance(0.2)) pending += between(150, 420);
      }
      prev = chars[chars.length - 1];
      if (/[.!?]["')\]]?$/.test(tok)) { sentenceStart = true; burst = 0; }
    });
    return out;
  }

  /* What the text box holds after the actions. For tests and checks. */
  function replay(actions) {
    const out = [];
    for (const a of actions) a.op === "type" ? out.push(a.text) : out.pop();
    return out.join("");
  }

  const api = { plan, replay, mulberry32 };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.HumanType = api;
})(typeof self !== "undefined" ? self : this);
