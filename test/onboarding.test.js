"use strict";

// Tests for the onboarding state machine helpers (pure logic, no DB).
const { test } = require("node:test");
const assert = require("node:assert");
const { draftOf, toggleSelection } = require("../src/bot");

test("draftOf handles null, string and object drafts", () => {
  assert.deepEqual(draftOf({}), {});
  assert.deepEqual(draftOf({ draft: null }), {});
  assert.deepEqual(draftOf({ draft: '{"name":"Kilo"}' }), { name: "Kilo" });
  assert.deepEqual(draftOf({ draft: { name: "Kilo" } }), { name: "Kilo" });
  assert.deepEqual(draftOf({ draft: "not json" }), {});
});

test("toggleSelection adds and removes choices", () => {
  assert.deepEqual(toggleSelection([], "web"), ["web"]);
  assert.deepEqual(toggleSelection(["web"], "web"), []);
  assert.deepEqual(toggleSelection(["web"], "games"), ["web", "games"]);
});
