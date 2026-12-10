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

  // Which finger types each letter on QWERTY, so which hand. Fingers 0-3 are the left hand, 4-7 the right.
  // Typing two letters with the same finger is the slowest move; alternating hands is the quickest. This
  // bigram rhythm is the most audible part of real typing, so the pace between letters follows it.
  const FINGER = {};
  [["qaz", 0], ["wsx", 1], ["edc", 2], ["rfvtgb", 3], ["yhnujm", 4], ["ik", 5], ["ol", 6], ["p", 7]]
    .forEach(([keys, f]) => [...keys].forEach(k => { FINGER[k] = f; }));
  const bigramPace = (prev, ch) => {
    if (!isLetter(prev) || !isLetter(ch)) return 1;
    const a = FINGER[prev.toLowerCase()], b = FINGER[ch.toLowerCase()];
    if (a === undefined || b === undefined || a === b && prev.toLowerCase() === ch.toLowerCase()) return 1;
    if (a === b) return 1.25;                       // Same finger, different key: slow.
    if (a < 4 === b < 4) return 1.06;               // Same hand, different finger: a little slower.
    return 0.9;                                     // Hands alternate: quick.
  };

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
      else w *= bigramPace(prev, ch);                // Same finger drags; alternating hands flies.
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

  /* Casual typing, as people write in a chat. Each message gets a few habits, picked at random, so some
   * come out as written and others casual; each habit then applies most of the time, not every time:
   * a sentence starts lowercase, "I" is "i", an apostrophe is left out ("dont", "im", "thats"), the last
   * period and the periods ending lines are left out, the comma after "yeah", "so", "well"... is left out.
   * Bold and code markers (** __ `) are always left out: typed as they are, they would show. Words and
   * their order never change. Pure and seeded, like plan.
   *
   *   HumanType.casual(text, { rng }) -> text
   */
  const OWN_S = new Set(["it", "that", "what", "there", "here", "he", "she", "who", "let", "where", "how",
    "everything", "nothing", "something", "everyone", "nobody"]);   // 's that is "is" or "us", not a possessive.
  const NOT_WORDS = new Set(["were", "well", "ill", "hell", "shell", "wed", "id", "shed"]);   // Would read as another word.
  function casual(text, opts = {}) {
    const rng = opts.rng || Math.random;
    const chance = p => rng() < p;
    const habit = { starts: chance(0.6), i: chance(0.45), apostrophes: chance(0.4), endStop: chance(0.75),
      lineStops: chance(0.5), commas: chance(0.4) };
    let t = String(text ?? "")
      .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, "$1").replace(/__(?=\S)([^\n]*?\S)__/g, "$1").replace(/`([^`\n]+)`/g, "$1");
    // A sentence, line or list item that starts with a capital letter, in a plain word (not "API", not "I").
    t = t.replace(/(^|[.!?]["')\]]?[ \t]+|\n[ \t]*(?:(?:[-*•]|\d+[.)])[ \t]+)?)([A-Z][a-z]*(?:['’][a-z]+)?)(?![\w'’])/g,
      (m, lead, word) => habit.starts && !/^I(['’]|$)/.test(word) && chance(0.85) ? lead + word[0].toLowerCase() + word.slice(1) : m);
    if (habit.i) t = t.replace(/(?<![\w'’-])I(?![\w-])/g, m => chance(0.9) ? "i" : m);
    if (habit.apostrophes) t = t.replace(/(?<![\w'’])([A-Za-z]+)['’](t|m|s|ve|re|ll|d)(?![\w'’])/g, (m, base, end) => {
      const word = base + end, low = word.toLowerCase();
      const fits = end === "t" ? /n$/i.test(base) : end === "s" ? OWN_S.has(base.toLowerCase()) : true;
      return fits && !NOT_WORDS.has(low) && chance(0.8) ? word : m;
    });
    if (habit.commas) t = t.replace(/(?<![\w'’])(yeah|yes|no|so|well|ok|okay|honestly|actually|sure|right|oh|hey|hi|hello|thanks|anyway|also|basically|now),(?= )/gi,
      (m, word) => chance(0.7) ? word : m);
    // A period that ends a line, or the text; not one of "...", and not after a digit ("version 2.").
    if (habit.lineStops) t = t.replace(/(?<![.\d])\.(?=[ \t]*\n)/g, m => chance(0.8) ? "" : m);
    if (habit.endStop) t = t.replace(/(?<![.\d])\.(\s*)$/, "$1");
    return t;
  }

  const api = { plan, replay, mulberry32, casual };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.HumanType = api;
})(typeof self !== "undefined" ? self : this);
