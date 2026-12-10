// Run with: node --test tests/device.test.js
const test = require("node:test");
const assert = require("node:assert");
const Device = require("../extension/device.js");

test("a new device ID is long, URL-safe and different each time", () => {
  const a = Device.newId(), b = Device.newId();
  assert.match(a, /^[A-Za-z0-9_-]{22,}$/);
  assert.ok(Device.valid(a));
  assert.notEqual(a, b);
});

test("only well-formed IDs are valid", () => {
  for (const bad of [null, undefined, "", "short", "has spaces in it here", "x".repeat(129), 42, "<script>alert(1)</script>"]) {
    assert.equal(Device.valid(bad), false, String(bad));
  }
  assert.equal(Device.valid("dev-member-laptop-00000000"), true);
});

test("the site's ID wins: the extension adopts it", () => {
  assert.deepEqual(Device.pick("ext-id-0000000000000000", "site-id-000000000000000"), { adopt: "site-id-000000000000000", publish: null });
});

test("a site with no (or a broken) ID takes the extension's", () => {
  assert.deepEqual(Device.pick("ext-id-0000000000000000", null), { adopt: null, publish: "ext-id-0000000000000000" });
  assert.deepEqual(Device.pick("ext-id-0000000000000000", "garbage"), { adopt: null, publish: "ext-id-0000000000000000" });
});

test("the same ID on both sides changes nothing", () => {
  assert.deepEqual(Device.pick("same-id-000000000000000", "same-id-000000000000000"), { adopt: null, publish: null });
});
