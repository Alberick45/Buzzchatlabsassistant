"use strict";

// Draws the 1080x1350 tip card (4:5, fits Instagram, WhatsApp and Telegram).

const fs = require("node:fs");
const path = require("node:path");
const { Resvg } = require("@resvg/resvg-js");
const opentype = require("opentype.js");
const { sizeOf } = require("./picture");

const WIDTH = 1080;
const HEIGHT = 1350;
const MARGIN = 80;

const fontDir = path.dirname(require.resolve("@expo-google-fonts/poppins/package.json"));
const font = {
  loadSystemFonts: false,
  defaultFontFamily: "Poppins",
  fontFiles: [
    path.join(fontDir, "500Medium", "Poppins_500Medium.ttf"),
    path.join(fontDir, "700Bold", "Poppins_700Bold.ttf"),
  ],
};
const logo = `data:image/png;base64,${fs
  .readFileSync(path.join(__dirname, "..", "..", "assets", "logo.png"))
  .toString("base64")}`;

const escapeXml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/* Emoji have no glyph in the card font. They stay in the caption. */
const printable = (s) =>
  String(s).replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, "").replace(/\s+/g, " ").trim();

// Fonts are parsed once; measuring by rendering was far too slow.
const measure = Object.fromEntries(
  [500, 700].map((weight, i) => [weight, opentype.parse(new Uint8Array(fs.readFileSync(font.fontFiles[i])).buffer)])
);
const textWidth = (text, size, weight) => measure[weight].getAdvanceWidth(text, size);

function wrap(text, size, weight, maxWidth) {
  const lines = [];
  let line = "";
  for (let word of printable(text).split(" ")) {
    const next = line ? `${line} ${word}` : word;
    if (textWidth(next, size, weight) <= maxWidth) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    // a single word wider than the card is broken apart
    while (textWidth(word, size, weight) > maxWidth) {
      let cut = word.length - 1;
      while (cut > 1 && textWidth(word.slice(0, cut), size, weight) > maxWidth) cut--;
      lines.push(word.slice(0, cut));
      word = word.slice(cut);
    }
    line = word;
  }
  if (line) lines.push(line);
  return lines;
}

const textBlock = (lines, y, size, weight, fill, leading) =>
  lines
    .map(
      (l, i) =>
        `<text x="${MARGIN}" y="${y + i * leading}" font-family="Poppins" font-size="${size}" font-weight="${weight}" fill="${fill}">${escapeXml(l)}</text>`
    )
    .join("");

const hexagon = (cx, cy, r) => {
  const points = [0, 1, 2, 3, 4, 5]
    .map((i) => {
      const a = (Math.PI / 3) * i;
      return `${(cx + r * Math.cos(a)).toFixed(1)},${(cy + r * Math.sin(a)).toFixed(1)}`;
    })
    .join(" ");
  return `<polygon points="${points}" fill="none" stroke="#8c9bff" stroke-width="3" opacity=".25"/>`;
};

function hostOf(link) {
  try {
    return new URL(link).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/* The whole picture, scaled to fit the space under the words. */
function pictureSvg(uri, top, bottom) {
  const size = uri && sizeOf(uri);
  if (!size) return "";
  const scale = Math.min((WIDTH - MARGIN * 2) / size.width, (bottom - top) / size.height);
  const w = size.width * scale;
  const h = size.height * scale;
  const x = (WIDTH - w) / 2;
  const y = top + (bottom - top - h) / 2;
  return `<clipPath id="pic"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="28"/></clipPath>
<image x="${x}" y="${y}" width="${w}" height="${h}" clip-path="url(#pic)" href="${uri}"/>`;
}

function cardSvg({ level, course, opener, body, link }, picture) {
  const width = WIDTH - MARGIN * 2;
  const head = wrap(opener, 72, 700, width);
  let size = 52;
  let text = wrap(body, size, 500, width);
  const bodyTop = 400 + head.length * 88 + 50;
  const textLimit = picture ? 830 : 1120; // leave room for the picture
  while (bodyTop + text.length * size * 1.45 > textLimit && size > 34) {
    size -= 4;
    text = wrap(body, size, 500, width);
  }
  const badge = `${level.toUpperCase()} · ${course.toUpperCase()}`;
  const badgeWidth = textWidth(badge, 32, 700) + 56;
  const host = hostOf(link);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">
<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#291a99"/><stop offset="1" stop-color="#0b0826"/></linearGradient></defs>
<rect width="${WIDTH}" height="${HEIGHT}" fill="url(#bg)"/>
${hexagon(960, 150, 120)}${hexagon(1060, 320, 90)}${hexagon(120, 1210, 100)}
<image x="${MARGIN}" y="60" width="320" height="170" preserveAspectRatio="xMinYMid meet" href="${logo}"/>
<rect x="${MARGIN}" y="262" width="${badgeWidth}" height="62" rx="31" fill="#ffc531"/>
<text x="${MARGIN + 28}" y="304" font-family="Poppins" font-size="32" font-weight="700" fill="#1c1400">${escapeXml(badge)}</text>
${textBlock(head, 420, 72, 700, "#ffc531", 88)}
${textBlock(text, bodyTop + 10, size, 500, "#ffffff", size * 1.45)}
${pictureSvg(picture, bodyTop + text.length * size * 1.45, 1150)}
<rect x="${MARGIN}" y="1180" width="${width}" height="3" fill="#8c9bff" opacity=".5"/>
${host ? `<text x="${MARGIN}" y="1240" font-family="Poppins" font-size="36" font-weight="700" fill="#8c9bff">${escapeXml(host)}</text>` : ""}
<text x="${WIDTH - MARGIN}" y="1295" text-anchor="end" font-family="Poppins" font-size="30" font-weight="500" fill="#ffffff">BuzzChat Labs · Build. Code. Connect.</text>
</svg>`;
}

const renderCard = (tip, picture = null) => new Resvg(cardSvg(tip, picture), { font }).render().asPng();

module.exports = { renderCard, wrap, printable, WIDTH, HEIGHT };
