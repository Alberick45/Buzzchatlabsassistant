"use strict";

const fs = require("fs");
const path = require("path");

const handbook = JSON.parse(
  fs.readFileSync(path.join(__dirname, "../data/handbook.json"), "utf8")
);

const sectionsById = {};
for (const section of handbook.sections) {
  sectionsById[section.id] = section;
}

/* Split long text into Telegram-safe chunks (<= 4000 chars). */
function chunkText(text, maxLen = 3500) {
  const chunks = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    let cut = remaining.lastIndexOf("\n", maxLen);
    if (cut === -1) cut = maxLen;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut + 1);
  }
  if (remaining.length) chunks.push(remaining);
  return chunks;
}

function getSection(id) {
  return sectionsById[id] || null;
}

function sectionList() {
  return handbook.sections;
}

/* Normalize text for matching: lowercase, drop punctuation, split words. */
function words(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/gi, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/* Keyword search over the FAQ. No AI. Returns the best match or null. */
function searchFaq(query) {
  const qWords = new Set(words(query));
  if (qWords.size === 0) return null;

  let best = null;
  let bestScore = 0;

  for (const entry of handbook.faq) {
    const entryWords = new Set(words(entry.q + " " + entry.a + " " + (entry.keywords || []).join(" ")));
    let score = 0;
    for (const w of qWords) {
      if (entryWords.has(w)) score += 1;
    }
    // Bonus if the whole query appears in the question.
    if (entry.q.toLowerCase().includes(query.toLowerCase())) score += 5;
    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }

  return bestScore > 0 ? best : null;
}

module.exports = {
  handbook,
  getSection,
  sectionList,
  chunkText,
  searchFaq,
};
