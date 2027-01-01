"use strict";

// The public tip routes expose posted tips only, without admin details.

const { test } = require("node:test");
const assert = require("node:assert");
const express = require("express");
const { tipRoutes } = require("../src/tips/web");

test("only posted tips are public", async () => {
  const tip = { id: 1, version: 1, level: "Beginner", course: "Git", opener: "Quick Git tip", body: "Commit small.", link: null, status: "posted", posted_at: "2027-01-02T10:00:00Z", created_by: 111 };
  const app = express();
  tipRoutes(app, { published: async () => [tip], imageOf: async () => null, get: async (id) => (id === 1 ? tip : { ...tip, id, status: "draft" }) });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/api/tips`);
    assert.strictEqual(res.headers.get("access-control-allow-origin"), "*");
    const { tips } = await res.json();
    assert.strictEqual(tips[0].image, "/cards/1.png?v=1");
    assert.ok(!("created_by" in tips[0]));
    assert.strictEqual((await fetch(base + tips[0].image)).headers.get("content-type"), "image/png");
    assert.strictEqual((await fetch(`${base}/cards/2.png`)).status, 404);
    assert.strictEqual((await fetch(`${base}/cards/abc.png`)).status, 404);
  } finally {
    server.close();
  }
});
