"use strict";

// Pictures for tip cards: a link's preview image, or a photo an admin sends.
// The link and the page behind it are not trusted, so fetches are limited.

const dns = require("node:dns/promises");
const { BlockList, isIP } = require("node:net");

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_SIDE = 4096;

const internal = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]]) {
  internal.addSubnet(net, bits, "ipv4");
}
for (const [net, bits] of [["::1", 128], ["::", 128], ["fc00::", 7], ["fe80::", 10]]) internal.addSubnet(net, bits, "ipv6");

const isInternal = (ip) => internal.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");

async function assertPublic(url) {
  if (!/^https?:$/.test(url.protocol)) throw new Error("not a web address");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const found = isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (found.some((a) => isInternal(a.address))) throw new Error("private address");
}

async function download(address, accept, limit) {
  let url = new URL(address);
  for (let hop = 0; hop < 4; hop++) {
    await assertPublic(url);
    const res = await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
      headers: { accept, "user-agent": "link-preview" },
    });
    const next = res.status >= 300 && res.status < 400 && res.headers.get("location");
    if (next) {
      url = new URL(next, url);
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > limit) throw new Error("too large");
      chunks.push(chunk);
    }
    return { buffer: Buffer.concat(chunks), url };
  }
  throw new Error("too many redirects");
}

/* Type and size read from the file itself. Only PNG and JPEG can be drawn. */
function inspect(b) {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) {
    return { mime: "image/png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length; ) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { mime: "image/jpeg", width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      }
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  return null;
}

/* A data URI if the bytes are a picture the card can use, otherwise null. */
function toDataUri(buffer) {
  const info = inspect(buffer);
  if (!info || !info.width || !info.height || info.width > MAX_SIDE || info.height > MAX_SIDE) return null;
  if (buffer.length > MAX_BYTES) return null;
  return `data:${info.mime};base64,${buffer.toString("base64")}`;
}

function previewAddress(html) {
  for (const name of ["og:image", "twitter:image"]) {
    for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
      if (!new RegExp(`(property|name)=["']${name}["']`, "i").test(tag)) continue;
      const content = tag.match(/content=["']([^"']+)["']/i);
      if (content) return content[1].replace(/&amp;/g, "&");
    }
  }
  return null;
}

/* The picture a page offers for link previews, or null. */
async function previewPicture(link) {
  try {
    const page = await download(link, "text/html", 3 * 1024 * 1024);
    const address = previewAddress(page.buffer.toString("utf8"));
    if (!address) return null;
    const image = await download(new URL(address, page.url), "image/png,image/jpeg", MAX_BYTES);
    return toDataUri(image.buffer);
  } catch (err) {
    console.warn(`no preview picture for ${link}:`, err.message);
    return null;
  }
}

/* width and height of a data URI made by toDataUri */
const sizeOf = (uri) => inspect(Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64"));

module.exports = { previewPicture, previewAddress, toDataUri, sizeOf, isInternal };
