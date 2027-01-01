"use strict";

// Daily tips: reminder times, counting, no double reminders, and the admin
// flow. Uses an in-memory Postgres; no network and no real database.

const { test, before } = require("node:test");
const assert = require("node:assert");

process.env.BOT_TOKEN = "123456:TEST-TOKEN";
process.env.DATABASE_URL = "postgres://user:pass@example.invalid/db";
process.env.ADMIN_IDS = "111";

const config = require("../src/tips/config");
const { slotsFor } = require("../src/tips/schedule");
const { createStore } = require("../src/tips/store");
const { tick, statusText } = require("../src/tips/reminders");
const { registerTips } = require("../src/tips/bot");
const { renderCard, wrap } = require("../src/tips/card");
const words = require("../src/tips/text");
const { parseFeed, parseChannel } = require("../src/tips/links");

let store;
before(async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite();
  store = createStore(async (text, params) => (await db.query(text, params)).rows);
  await store.init();
  await store.init(); // running the schema twice is harmless
});

const at = (time, day = "2027-01-02") => new Date(`${day}T${time}:00Z`);
const newTip = (body) =>
  store.create({ level: "Beginner", course: "React", kind: "start", opener: "New to React? Start here", body, link: "https://react.dev/learn", createdBy: 111 });

test("reminder gaps halve towards the deadline", () => {
  assert.deepStrictEqual(slotsFor({ start: "06:00", deadline: "18:00", minGapMinutes: 30 }), ["06:00", "12:00", "15:00", "16:30", "17:15", "18:00"]);
});

test("draft text, link and openers", () => {
  assert.deepStrictEqual(words.parseDraft("Try this (https://react.dev/learn)."), { body: "Try this ().", link: "https://react.dev/learn" });
  assert.ok(words.checkBody(""));
  assert.ok(words.checkBody("x".repeat(201)));
  assert.notStrictEqual(words.openerFor("start", "React", 0), words.openerFor("start", "React", 1));
  assert.match(words.refinePrompt({ level: "Beginner", course: "React", opener: "o", body: "cost is $& {link}", link: null }), /cost is \$& \{link\}/);
});

test("card is a 1080x1350 PNG and long words stay inside it", () => {
  const png = renderCard({ level: "Beginner", course: "React", opener: "New to React? Start here", body: "Read <this> & build 🐝", link: "https://react.dev" });
  assert.strictEqual(png.readUInt32BE(16), 1080);
  assert.strictEqual(png.readUInt32BE(20), 1350);
  assert.ok(wrap("W".repeat(200), 52, 500, 920).length > 1);
});

test("pictures: found on the page, checked, and drawn", () => {
  const { previewAddress, toDataUri, isInternal } = require("../src/tips/picture");
  assert.strictEqual(previewAddress('<meta content="https://a.example/i.png?a=1&amp;b=2" property="og:image">'), "https://a.example/i.png?a=1&b=2");
  assert.strictEqual(toDataUri(Buffer.from("<html>not a picture</html>")), null);
  assert.ok(isInternal("127.0.0.1") && isInternal("169.254.169.254") && isInternal("::ffff:10.0.0.1"));
  assert.ok(!isInternal("8.8.8.8"));
  const uri = toDataUri(require("node:fs").readFileSync("assets/logo.png"));
  const tip = { level: "Beginner", course: "Web", opener: "Build this first", body: "x ".repeat(100), link: null };
  assert.notDeepStrictEqual(renderCard(tip, uri), renderCard(tip));
});

test("feeds and channel pages give links", () => {
  assert.deepStrictEqual(parseFeed("<rss><item><title><![CDATA[A &amp; B]]></title><link>https://a.example/x</link></item></rss>"), [{ url: "https://a.example/x", title: "A & B" }]);
  const html = '<div class="tgme_widget_message_text js">Read <a href="https://b.example/y">this</a> <a href="https://t.me/z">z</a></div>';
  assert.deepStrictEqual(parseChannel(html, "chan").map((i) => i.url), ["https://b.example/y"]);
});

test("a tip counts only when every place is ticked, and unticking undoes it", async () => {
  const tip = await newTip("one");
  assert.strictEqual(await store.togglePlace(tip.id, "WhatsApp", 111, config.places), null, "drafts cannot be ticked");
  await store.approve(tip.id, 111);
  let last;
  for (const p of config.places) last = await store.togglePlace(tip.id, p, 111, config.places, at("10:00", "2027-01-01"));
  assert.strictEqual(last.tip.status, "posted");
  assert.strictEqual((await store.today(at("20:00", "2027-01-01"))).posted, 1);
  assert.strictEqual((await store.today(at("06:00"))).posted, 0, "yesterday's tip does not count today");
  assert.strictEqual((await store.published()).length, 1);
  const undone = await store.togglePlace(tip.id, "WhatsApp", 111, config.places);
  assert.strictEqual(undone.tip.status, "approved");
  assert.strictEqual((await store.published()).length, 1, "approved tips stay on the website");
  assert.ok(await store.discard(tip.id));
  assert.strictEqual((await store.published()).length, 0);
});

test("the status names what is posted and what is still to post", async () => {
  const done = await newTip("Posted one");
  const half = await newTip("Half posted");
  for (const t of [done, half]) await store.approve(t.id, 1);
  const when = at("10:00", "2027-03-01");
  for (const p of config.places) await store.togglePlace(done.id, p, 1, config.places, when);
  await store.togglePlace(half.id, config.places[0], 1, config.places, when);
  const text = statusText(await store.today(when), "nudge");
  assert.match(text, /Posted today:\n• #\d+ [^\n]*Posted one/);
  assert.ok(text.includes(`Half posted (not ticked: ${config.places.slice(1).join(", ")})`), text);
  await store.togglePlace(half.id, config.places[0], 1, config.places, when);
  await store.discard(half.id);
});

test("editing an approved tip needs a new approval and clears ticks", async () => {
  const tip = await newTip("two");
  await store.approve(tip.id, 111);
  await store.togglePlace(tip.id, "WhatsApp", 111, config.places);
  const edited = await store.edit(tip.id, { opener: tip.opener, body: "two b", link: null });
  assert.strictEqual(edited.status, "draft");
  assert.strictEqual(edited.version, tip.version + 1);
  assert.deepStrictEqual(await store.placesOf(tip.id), []);
  await store.discard(tip.id);
});

test("each reminder is sent once, missed ones are not replayed, failures retry", async () => {
  const sent = [];
  const linked = [];
  const run = (time, over = {}) =>
    tick({
      store,
      recipients: async () => ["111"],
      send: async (id, text) => sent.push(text),
      sendLinks: async (id, links) => linked.push(...links),
      get: async () => "<rss><item><title>Idea</title><link>https://idea.example/1</link></item></rss>",
      now: at(time),
      ...over,
    });
  assert.strictEqual(await run("05:59"), null);
  const morning = await run("06:00");
  assert.strictEqual(morning.kind, "morning");
  assert.match(sent[0], /0 of 2/);
  assert.match(sent[0], /Write 2 new tip/);
  assert.ok(linked.length >= 1);
  assert.strictEqual(await run("06:01"), null);

  const failed = await run("12:00", { send: async () => { throw new Error("blocked"); } });
  assert.strictEqual(failed, null);
  assert.strictEqual((await run("12:01")).slot, "12:00");

  sent.length = 0;
  assert.strictEqual((await run("17:20")).slot, "17:15"); // 15:00 and 16:30 were missed
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(await run("17:21"), null);
  assert.strictEqual((await run("18:00")).kind, "report");
  assert.match(sent[1], /Missed by 2/);
});

test("admin writes, approves and ticks a tip through the bot", async () => {
  const { Bot } = require("grammy");
  const bot = new Bot("123456:TEST-TOKEN", { botInfo: { id: 1, is_bot: true, first_name: "t", username: "t_bot" } });
  const calls = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload });
    return { ok: true, result: { message_id: calls.length, date: 0, chat: { id: 111, type: "private" } } };
  });
  const picture = `data:image/png;base64,${require("node:fs").readFileSync("assets/logo.png").toString("base64")}`;
  registerTips(bot, { isAdmin: async (ctx) => ctx.from.id === 111, store, adminRecipients: async () => ["111"], findPicture: async () => picture });

  let n = 0;
  const from = (id) => ({ id, is_bot: false, first_name: "A" });
  const message = (text, id = 111) =>
    bot.handleUpdate({
      update_id: ++n,
      message: {
        message_id: n, date: 0, from: from(id), chat: { id, type: "private" }, text,
        entities: text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] : undefined,
      },
    });
  const tap = (data, id = 111) =>
    bot.handleUpdate({
      update_id: ++n,
      callback_query: { id: String(n), from: from(id), chat_instance: "c", data, message: { message_id: 1, date: 0, chat: { id, type: "private" } } },
    });
  const lastPhoto = () => calls.filter((c) => c.method === "sendPhoto").pop().payload;
  const buttons = (markup) => markup.inline_keyboard.flat().map((b) => b.callback_data);

  await message("/tip", 222);
  assert.strictEqual(calls.at(-1).payload.text, "Admins only.");

  await message("/tip");
  await tap("tn:0:0");
  await tap("tn:0:0:0");
  await tap("tn:0:0:0:0");
  await message("Start with the official tutorial https://react.dev/learn");
  const draft = lastPhoto();
  assert.match(draft.caption, /official tutorial/);
  assert.ok(buttons(draft.reply_markup).some((d) => d.startsWith("tp:nopicture:")), "the link's picture is added");
  const approve = buttons(draft.reply_markup).find((d) => d.startsWith("tp:approve:"));
  const id = Number(approve.split(":")[2]);

  await tap(approve, 222);
  assert.strictEqual((await store.get(id)).status, "draft", "only admins can approve");
  await tap(approve);
  assert.strictEqual((await store.get(id)).status, "approved");
  for (let i = 0; i < config.places.length; i++) await tap(`tp:place${i}:${id}:${(await store.get(id)).version}`);
  assert.strictEqual((await store.get(id)).status, "posted");

  await tap(`tp:approve:${id}:99`);
  assert.match(calls.at(-1).payload.text, /out of date/);

  // General asks for a topic, then explains the kinds
  await message("/tip");
  await tap("tn:0:0");
  await tap(`tn:0:0:${config.courses.indexOf("General")}`);
  assert.match(calls.at(-1).payload.text, /what is it about/);
  await message("Cybersecurity");
  assert.match(calls.at(-1).payload.text, /a small project to make/);
  await tap("tk:0");
  await message("Turn on two-step login today.");
  assert.match(lastPhoto().caption, /Cybersecurity/);
});