"use strict";

// Pure helpers for the words around a tip.

const config = require("./config");

const MAX_BODY = 200;
const URL_RE = /https?:\/\/[^\s<>"]+/i;

/* Split a draft into its words and its first link. */
function parseDraft(text) {
  const found = String(text).match(URL_RE);
  const link = found ? found[0].replace(/[).,;!?]+$/, "") : null;
  const body = (link ? text.replace(link, "") : text).replace(/\s+/g, " ").trim();
  return { body, link };
}

function checkBody(body) {
  if (!body) return "Send the words of the tip too, not only a link.";
  if (body.length > MAX_BODY) return `That is ${body.length} characters. Keep it to ${MAX_BODY} or fewer.`;
  return null;
}

/* Openers take turns, so two tips in a row don't start the same way. */
function openerFor(kind, course, n) {
  const list = config.kinds[kind].openers;
  const name = course === "General" ? "coding" : course;
  const line = list[n % list.length].replace("{course}", name);
  return line.charAt(0).toUpperCase() + line.slice(1);
}

function nextOpener(kind, course, current) {
  const list = config.kinds[kind].openers.map((_, i) => openerFor(kind, course, i));
  return list[(list.indexOf(current) + 1) % list.length];
}

const caption = (tip) =>
  [`${tip.opener}`, "", tip.body, tip.link || null, "", "BuzzChat Labs · Build. Code. Connect."]
    .filter((l) => l !== null)
    .join("\n");

function refinePrompt(tip) {
  const values = { level: tip.level, course: tip.course, opener: tip.opener, draft: tip.body, link: tip.link || "none" };
  return config.refinePrompt.replace(/\{(level|course|opener|draft|link)\}/g, (_, k) => values[k]);
}

module.exports = { parseDraft, checkBody, openerFor, nextOpener, caption, refinePrompt, MAX_BODY };
