"use strict";

// The admin side of daily tips: write, refine, approve, tick off where posted.

const { InlineKeyboard, InputFile } = require("grammy");
const config = require("./config");
const words = require("./text");
const { renderCard } = require("./card");
const { previewPicture, toDataUri } = require("./picture");
const { findLinks } = require("./links");
const { tick, statusText } = require("./reminders");
const { dayOf } = require("./schedule");

const kinds = Object.keys(config.kinds);

const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function cardKeyboard(tip, done, hasPicture) {
  const kb = new InlineKeyboard();
  const data = (action) => `tp:${action}:${tip.id}:${tip.version}`;
  if (tip.status === "draft") {
    kb.text("Refine with AI", data("refine")).text("Edit words", data("edit")).row();
    kb.text("New opener", data("opener")).text("Discard", data("discard")).row();
    kb.text(hasPicture ? "Change picture" : "Add picture", data("picture"));
    if (hasPicture) kb.text("Remove picture", data("nopicture"));
    kb.row().text("Approve", data("approve"));
    return kb;
  }
  config.places.forEach((place, i) => {
    kb.text(`${done.includes(place) ? "✅" : "⬜"} ${place}`, `tp:place${i}:${tip.id}:${tip.version}`).row();
  });
  if (tip.status === "approved") {
    kb.text("Edit words", data("edit")).text("Discard", data("discard")).row();
    kb.text(hasPicture ? "Change picture" : "Add picture", data("picture"));
  }
  return kb;
}

function registerTips(bot, { isAdmin, store, adminRecipients, findPicture = previewPicture }) {
  // userId -> what the next text message is for
  const pending = new Map();

  async function allowed(ctx) {
    if (ctx.chat?.type !== "private") return false;
    if (await isAdmin(ctx)) return true;
    await ctx.reply("Admins only.");
    return false;
  }

  async function showCard(ctx, tip) {
    const done = await store.placesOf(tip.id);
    const picture = await store.imageOf(tip.id);
    await ctx.replyWithPhoto(new InputFile(renderCard(tip, picture?.data), `buzzchat-tip-${tip.id}.png`), {
      caption: words.caption(tip),
      reply_markup: cardKeyboard(tip, done, !!picture),
    });
  }

  /* The link's preview picture, unless the admin already chose their own. */
  async function addPreview(tip) {
    if ((await store.imageOf(tip.id))?.own) return tip;
    const data = tip.link ? await findPicture(tip.link) : null;
    return (await store.setImage(tip.id, data, false)) || tip;
  }

  /* The photo in a message, as a data URI. */
  async function photoOf(ctx) {
    const file = await ctx.api.getFile(ctx.msg.photo.at(-1).file_id);
    const res = await fetch(`https://api.telegram.org/file/bot${bot.token}/${file.file_path}`, { signal: AbortSignal.timeout(15000) });
    return res.ok ? toDataUri(Buffer.from(await res.arrayBuffer())) : null;
  }

  /* Save the words typed (or sent as a photo caption) as a tip. */
  async function saveWords(ctx, waiting, text, photo) {
    const { body, link } = words.parseDraft(text);
    const problem = words.checkBody(body);
    if (problem) return void (await ctx.reply(problem));
    pending.delete(ctx.from.id);

    let tip;
    let linkChanged = true;
    if (waiting.editId) {
      const old = await store.get(waiting.editId);
      tip = old && (await store.edit(old.id, { opener: old.opener, body, link: link || old.link }));
      if (!tip) return void (await ctx.reply("That tip can no longer be changed."));
      linkChanged = tip.link !== old.link;
    } else {
      const n = await store.countByKind(waiting.course, waiting.kind);
      tip = await store.create({
        ...waiting,
        opener: words.openerFor(waiting.kind, waiting.course, n),
        body,
        link: link || waiting.link,
        createdBy: ctx.from.id,
      });
    }
    if (photo) tip = (await store.setImage(tip.id, photo, true)) || tip;
    else if (linkChanged) tip = await addPreview(tip);
    await showCard(ctx, tip);
  }

  const KIND_QUESTION = [
    "What should this tip do?",
    "",
    ...kinds.map((k) => `• ${config.kinds[k].label}: ${config.kinds[k].help}`),
  ].join("\n");

  /* Level, course and kind are picked with buttons; `ref` is a saved link or 0. */
  function choose(ref, picked) {
    const kb = new InlineKeyboard();
    const prefix = ["tn", ref, ...picked].join(":");
    const options = [config.levels, config.courses, kinds.map((k) => config.kinds[k].label)][picked.length];
    options.forEach((label, i) => {
      kb.text(label, `${prefix}:${i}`);
      if (picked.length === 2 || i % 2) kb.row();
    });
    return { text: ["Who is this tip for?", "Which course?", KIND_QUESTION][picked.length], kb };
  }

  /* After a topic is typed, the kind buttons read the rest from `pending`. */
  function kindKeyboard() {
    const kb = new InlineKeyboard();
    kinds.forEach((k, i) => kb.text(config.kinds[k].label, `tk:${i}`).row());
    return kb;
  }

  async function wordsQuestion(userId, { level, course, kind, ref }) {
    const saved = ref ? await store.getLink(ref) : null;
    pending.set(userId, { level, course, kind, link: saved?.url || null });
    return (
      `${level} · ${course} · ${config.kinds[kind].label}\n\nSend the words of the tip (up to ${words.MAX_BODY} characters)` +
      (saved ? `. I will add this link: ${saved.url}` : ", with a link if there is one.") +
      `\nExample: ${config.kinds[kind].example}` +
      "\n/cancel to stop."
    );
  }

  async function sendLinks(chatId, links) {
    for (const link of links) {
      await bot.api.sendMessage(chatId, `Idea (${link.course}), open and check it first:\n${link.title}\n${link.url}`, {
        reply_markup: new InlineKeyboard().text("Write a tip with this", `tn:${link.id}`),
      });
    }
  }

  const send = (chatId, text, offerClaim) =>
    bot.api.sendMessage(chatId, text, offerClaim ? { reply_markup: new InlineKeyboard().text("I'll do it", "tp:claim:0:0") } : {});

  bot.command("tip", async (ctx) => {
    if (!(await allowed(ctx))) return;
    pending.delete(ctx.from.id);
    const { text, kb } = choose(0, []);
    await ctx.reply(text, { reply_markup: kb });
  });

  bot.command("tips", async (ctx) => {
    if (!(await allowed(ctx))) return;
    const open = await store.open();
    if (!open.length) return void (await ctx.reply("No tips waiting. Write one with /tip"));
    const kb = new InlineKeyboard();
    for (const t of open) {
      kb.text(`#${t.id} ${t.status}: ${t.body.slice(0, 35)}`, `tp:show:${t.id}:${t.version}`).row();
    }
    await ctx.reply("Tips waiting:", { reply_markup: kb });
  });

  bot.command("today", async (ctx) => {
    if (!(await allowed(ctx))) return;
    await ctx.reply(statusText(await store.today(), "nudge"));
  });

  bot.command("links", async (ctx) => {
    if (!(await allowed(ctx))) return;
    await ctx.reply("Looking…");
    const asked = (ctx.match || "").trim().toLowerCase();
    const course = config.courses.find((c) => c.toLowerCase() === asked) || null;
    const links = await findLinks(store, { course });
    if (!links.length) return void (await ctx.reply("Nothing new found right now."));
    await sendLinks(ctx.chat.id, links);
  });

  bot.callbackQuery(/^tn:(\d+)((?::\d+){0,3})$/, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    if (!(await allowed(ctx))) return;
    const ref = Number(ctx.match[1]);
    const picked = ctx.match[2].split(":").filter(Boolean).map(Number);
    if (picked.length === 2 && config.courses[picked[1]] === "General") {
      pending.set(ctx.from.id, { topic: true, ref, level: config.levels[picked[0]] });
      return void (await ctx.editMessageText(
        "General: what is it about? Type a short topic, e.g. Cybersecurity, AI or Careers.",
        { reply_markup: new InlineKeyboard().text("No special topic", "tg") }
      ));
    }
    if (picked.length < 3) {
      const { text, kb } = choose(ref, picked);
      // a link idea keeps its message; the questions appear below it
      if (!picked.length) return void (await ctx.reply(text, { reply_markup: kb }));
      return void (await ctx.editMessageText(text, { reply_markup: kb }));
    }
    const level = config.levels[picked[0]];
    const course = config.courses[picked[1]];
    const kind = kinds[picked[2]];
    if (!level || !course || !kind) return;
    await ctx.editMessageText(await wordsQuestion(ctx.from.id, { level, course, kind, ref }));
  });

  // "General" with no particular topic
  bot.callbackQuery("tg", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    if (!(await allowed(ctx))) return;
    const waiting = pending.get(ctx.from.id);
    if (!waiting?.topic) return void (await ctx.reply("Start again with /tip"));
    pending.set(ctx.from.id, { level: waiting.level, ref: waiting.ref, course: "General" });
    await ctx.editMessageText(KIND_QUESTION, { reply_markup: kindKeyboard() });
  });

  bot.callbackQuery(/^tk:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    if (!(await allowed(ctx))) return;
    const waiting = pending.get(ctx.from.id);
    const kind = kinds[Number(ctx.match[1])];
    if (!waiting?.course || waiting.kind || !kind) return void (await ctx.reply("Start again with /tip"));
    await ctx.editMessageText(await wordsQuestion(ctx.from.id, { ...waiting, kind }));
  });

  bot.callbackQuery(/^tp:([a-z]+\d*):(\d+):(\d+)$/, async (ctx) => {
    const [, action, idText, version] = ctx.match;
    const answer = (text) => ctx.answerCallbackQuery(text ? { text } : undefined).catch(() => {});
    if (!(await isAdmin(ctx))) return void (await answer("Admins only."));

    if (action === "claim") {
      const name = ctx.from.first_name || "An admin";
      await store.claimDay(dayOf(new Date()), name);
      await answer("Noted. Thank you.");
      for (const id of await adminRecipients()) {
        if (String(id) !== String(ctx.from.id)) await send(id, `${name} is on today's tips.`).catch(() => {});
      }
      return;
    }

    const tip = await store.get(Number(idText));
    if (!tip || tip.status === "discarded") return void (await answer("That tip is gone."));
    if (action === "show") {
      await answer();
      return void (await showCard(ctx, tip));
    }
    if (String(tip.version) !== version) return void (await answer("This card is out of date. Use /tips."));

    if (action === "refine") {
      await answer();
      await ctx.reply(`Copy this into your AI, then tap <b>Edit words</b> and send me the version you like.\n\n<pre>${escapeHtml(words.refinePrompt(tip))}</pre>`, { parse_mode: "HTML" });
    } else if (action === "edit") {
      await answer();
      if (tip.status === "posted") return;
      pending.set(ctx.from.id, { editId: tip.id });
      await ctx.reply("Send the new words. Add a link to replace the old one. /cancel to stop.");
    } else if (action === "picture") {
      await answer();
      if (tip.status === "posted") return;
      pending.set(ctx.from.id, { pictureFor: tip.id });
      await ctx.reply("Send me the picture as a photo, for example a screenshot of the finished project. /cancel to stop.");
    } else if (action === "nopicture") {
      const changed = await store.setImage(tip.id, null, false);
      await answer();
      if (changed) await showCard(ctx, changed);
    } else if (action === "opener") {
      const changed = await store.edit(tip.id, { ...tip, opener: words.nextOpener(tip.kind, tip.course, tip.opener) });
      await answer();
      if (changed) await showCard(ctx, changed);
    } else if (action === "discard") {
      const gone = await store.discard(tip.id);
      await answer(gone ? "Discarded." : "Cannot discard it now.");
      if (gone) await ctx.editMessageReplyMarkup().catch(() => {});
    } else if (action === "approve") {
      const approved = await store.approve(tip.id, ctx.from.id);
      await answer(approved ? "Approved." : "Already handled.");
      if (!approved) return;
      await ctx.editMessageReplyMarkup({ reply_markup: cardKeyboard(approved, [], !!(await store.imageOf(tip.id))) }).catch(() => {});
      await ctx.reply("Approved, and now on the website. Save the picture, copy the caption, post it in each other place and tick it off on the card.");
    } else if (action.startsWith("place")) {
      const place = config.places[Number(action.slice(5))];
      const result = place && (await store.togglePlace(tip.id, place, ctx.from.id, config.places));
      if (!result) return void (await answer("Approve it first."));
      await answer();
      await ctx.editMessageReplyMarkup({ reply_markup: cardKeyboard(result.tip, result.done, !!(await store.imageOf(tip.id))) }).catch(() => {});
      if (result.tip.status === "posted" && tip.status !== "posted") {
        const today = await store.today();
        await ctx.reply(`Posted everywhere. Today: ${today.posted} of ${config.dailyTarget}.`);
      }
    }
  });

  // A photo for a card, alone or with the tip's words as its caption.
  bot.on("message:photo", async (ctx, next) => {
    const waiting = ctx.chat.type === "private" && pending.get(ctx.from.id);
    if (!waiting || !(waiting.pictureFor || waiting.editId || waiting.kind)) return next();
    if (!(await allowed(ctx))) return;
    if (!waiting.pictureFor && !ctx.msg.caption) {
      return void (await ctx.reply("Put the words of the tip in the photo's caption, or send the words first and then tap Add picture."));
    }
    const photo = await photoOf(ctx);
    if (!photo) return void (await ctx.reply("I could not use that picture. Try a smaller one."));
    if (!waiting.pictureFor) return saveWords(ctx, waiting, ctx.msg.caption, photo);
    pending.delete(ctx.from.id);
    const changed = await store.setImage(waiting.pictureFor, photo, true);
    if (!changed) return void (await ctx.reply("That tip can no longer be changed."));
    await showCard(ctx, changed);
  });

  // A post forwarded to the bot by an admin can become a tip.
  bot.on("message", async (ctx, next) => {
    if (ctx.chat.type !== "private" || !ctx.msg.forward_origin || pending.has(ctx.from.id) || !(await isAdmin(ctx))) return next();
    const { link, body } = words.parseDraft(ctx.msg.text || ctx.msg.caption || "");
    if (!link) return void (await ctx.reply("I found no link in that post. Use /tip to write it yourself."));
    const saved =
      (await store.addLink({ url: link, title: body.slice(0, 120) || link, course: "General" })) ||
      (await store.findLink(link));
    await ctx.reply(`Link saved: ${link}`, {
      reply_markup: new InlineKeyboard().text("Write a tip with this", `tn:${saved.id}`),
    });
  });

  bot.on("message:text", async (ctx, next) => {
    if (ctx.chat.type !== "private") return next();
    const waiting = pending.get(ctx.from.id);
    if (!waiting) return next();
    if (ctx.msg.text.startsWith("/")) {
      pending.delete(ctx.from.id);
      return next();
    }
    if (!(await allowed(ctx))) return;

    if (waiting.topic) {
      const topic = ctx.msg.text.replace(/\s+/g, " ").trim();
      if (topic.length > 20) return void (await ctx.reply("Keep the topic to 20 characters or fewer."));
      pending.set(ctx.from.id, { level: waiting.level, ref: waiting.ref, course: topic });
      return void (await ctx.reply(KIND_QUESTION, { reply_markup: kindKeyboard() }));
    }
    if (!waiting.editId && !waiting.kind) {
      return void (await ctx.reply("Tap one of the buttons above first, or /cancel."));
    }

    if (waiting.pictureFor) return void (await ctx.reply("Send a photo, or /cancel."));
    await saveWords(ctx, waiting, ctx.msg.text);
  });

  return {
    /* Check for due reminders now and every minute. */
    async start() {
      await store.init();
      const run = () =>
        tick({ store, recipients: adminRecipients, send, sendLinks }).catch((err) =>
          console.error("tips reminder failed:", err)
        );
      await run();
      setInterval(run, 60 * 1000);
    },
  };
}

module.exports = { registerTips };
