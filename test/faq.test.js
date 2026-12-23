"use strict";

// Tests for the FAQ keyword search (no AI).
const { test } = require("node:test");
const assert = require("node:assert");
const { searchFaq } = require("../src/handbook");

test("searchFaq finds a matching FAQ entry by keywords", () => {
  const match = searchFaq("no team");
  assert.ok(match);
  assert.match((match.q + " " + match.a), /team/i);
  assert.ok(match.a.length > 0);
});

test("searchFaq finds entries by full question words", () => {
  const match = searchFaq("how do i submit my project");
  assert.ok(match);
  assert.match(match && match.a, /submit/i);
});

test("searchFaq returns null when nothing matches", () => {
  const match = searchFaq("qqqwww zzzyyy nothing here");
  assert.strictEqual(match, null);
});

test("searchFaq returns null for empty query", () => {
  assert.strictEqual(searchFaq(""), null);
  assert.strictEqual(searchFaq("   "), null);
});
