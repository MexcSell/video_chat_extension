// Run with: node --test tests/conversation.test.js
const test = require("node:test");
const assert = require("node:assert");
const { conversationText, conversationFile } = require("../extension/panel-ui.js");

const when = new Date(2026, 11, 9, 15, 30).getTime() / 1000;   // 2026-12-09, local time

test("questions and answers in order, an unfinished answer marked", () => {
  const text = conversationText({ caseId: 7, when, turns: [
    { question: "Where is the shop?", answer: "On **Main Street**, next to the bakery." },
    { question: "  When do you open?  ", answer: "", done: false },
  ] });
  assert.equal(text, "Case 7 — 2026-12-09\n\nQ: Where is the shop?\nA: On **Main Street**, next to the bakery.\n\n"
    + "Q: When do you open?\nA: (no answer yet)\n");
});

test("a failed answer says so, and any language is kept as it is", () => {
  const text = conversationText({ caseId: 3, when, turns: [
    { question: "¿Dónde está? 店はどこ？", answer: "", done: true, error: "Model offline" },
  ] });
  assert.match(text, /^Q: ¿Dónde está\? 店はどこ？\nA: \(no answer: Model offline\)$/m);
});

test("the file is named after the case and the day", () => {
  assert.equal(conversationFile(7, when), "conversation-7-2026-12-09.txt");
});
