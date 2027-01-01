"use strict";

// Finds links worth writing about: site feeds and public Telegram channel pages.
// Nothing is posted from here; an admin opens each link and decides.

const config = require("./config");

const decode = (s) =>
  String(s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();

/* RSS <item> and Atom <entry>. */
function parseFeed(xml) {
  const items = [];
  for (const [, block] of xml.matchAll(/<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)>/g)) {
    const title = block.match(/<title[^>]*>([\s\S]*?)<\/title>/);
    const link = block.match(/<link[^>]*href="([^"]+)"/) || block.match(/<link[^>]*>([\s\S]*?)<\/link>/);
    if (!title || !link) continue;
    const url = decode(link[1]);
    if (/^https?:\/\//.test(url)) items.push({ url, title: decode(title[1]).slice(0, 120) });
  }
  return items;
}

/* The public preview at t.me/s/<channel>: links inside message texts. */
function parseChannel(html, channel) {
  const items = [];
  for (const [, block] of html.matchAll(/<div class="tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/g)) {
    for (const [, href] of block.matchAll(/<a href="(https?:\/\/[^"]+)"/g)) {
      const url = decode(href);
      if (/^https?:\/\/(t\.me|telegram\.me)\//.test(url)) continue;
      const words = decode(block.replace(/<br\s*\/?>/g, " ").replace(/<[^>]+>/g, ""));
      items.push({ url, title: `@${channel}: ${words.slice(0, 90)}` });
    }
  }
  return items.reverse(); // newest first
}

async function fetchText(url) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    headers: { "user-agent": "tips-link-finder" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/* Up to `limit` links not suggested before, at most one per source. */
async function findLinks(store, { limit = 3, course = null, get = fetchText } = {}) {
  const sources = [];
  for (const [name, urls] of Object.entries(config.sources)) {
    for (const url of urls) sources.push({ course: name, url, parse: parseFeed });
  }
  for (const channel of config.telegramChannels) {
    sources.push({
      course: "General",
      url: `https://t.me/s/${encodeURIComponent(channel)}`,
      parse: (html) => parseChannel(html, channel),
    });
  }

  const wanted = sources.filter((s) => !course || s.course === course);
  // start somewhere different each time so every course gets a turn
  const offset = Math.floor(Math.random() * wanted.length);
  const found = [];
  for (let i = 0; i < wanted.length && found.length < limit; i++) {
    const source = wanted[(offset + i) % wanted.length];
    try {
      for (const item of source.parse(await get(source.url))) {
        const saved = await store.addLink({ ...item, course: source.course });
        if (saved) {
          found.push(saved);
          break;
        }
      }
    } catch (err) {
      console.error(`link source ${source.url} failed:`, err.message);
    }
  }
  return found;
}

module.exports = { findLinks, parseFeed, parseChannel };
