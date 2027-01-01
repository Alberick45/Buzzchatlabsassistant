"use strict";

const config = require("./config");
const { slotsFor, dueSlots, dayOf } = require("./schedule");
const { findLinks } = require("./links");

const tipName = (t) => {
  const words = t.body.length > 35 ? `${t.body.slice(0, 35).trim()}…` : t.body;
  return `#${t.id} ${t.course}: ${words}`;
};

function statusText(s, kind) {
  const target = config.dailyTarget;
  const left = Math.max(0, target - s.posted);
  const lines = [];
  if (kind === "morning") lines.push(`Good morning. Today's tips: ${s.posted} of ${target} posted.`);
  else if (kind === "report") lines.push(`End of day: ${s.posted} of ${target} tips posted.`);
  else lines.push(`Reminder: ${s.posted} of ${target} tips posted today.`);

  if (!left) {
    lines.push("Done for today. Well done.");
  } else if (kind === "report") {
    lines.push(`Missed by ${left}.`);
  } else {
    const ready = Math.min(left, s.approved);
    const toApprove = Math.min(left - ready, s.drafts);
    const toWrite = left - ready - toApprove;
    if (ready) lines.push(`• Post ${ready} approved tip(s): /tips`);
    if (toApprove) lines.push(`• Approve ${toApprove} draft(s): /tips`);
    if (toWrite) lines.push(`• Write ${toWrite} new tip(s): /tip`);
  }
  if (s.postedTips.length) {
    lines.push("", "Posted today:", ...s.postedTips.map((t) => `• ${tipName(t)}`));
  }
  if (s.waiting.length) {
    lines.push("", "Approved, still to post:");
    for (const t of s.waiting) {
      const missing = config.places.filter((p) => !t.done.includes(p));
      lines.push(`• ${tipName(t)} (not ticked: ${missing.join(", ")})`);
    }
    if (s.approved > s.waiting.length) lines.push(`• and ${s.approved - s.waiting.length} more`);
  }
  lines.push("", `Drafts to approve: ${s.drafts}`);
  if (s.claimedBy && left) lines.push(`${s.claimedBy} is on it today.`);
  return lines.join("\n");
}

/* Call as often as you like. Sends the newest due reminder once; older ones
   missed while the bot was down are skipped rather than sent in a burst. */
async function tick({ store, recipients, send, sendLinks, now = new Date(), get }) {
  const slots = slotsFor(config.times);
  const due = dueSlots(slots, now);
  if (!due.length) return null;

  const day = dayOf(now);
  const slot = due[due.length - 1];
  if (!(await store.claimReminder(day, slot))) return null;
  for (const earlier of due.slice(0, -1)) await store.claimReminder(day, earlier);

  const kind = slot === slots[0] ? "morning" : slot === slots[slots.length - 1] ? "report" : "nudge";
  const status = await store.today(now);
  const left = config.dailyTarget - status.posted;
  if (kind === "nudge" && left <= 0) return null;

  let delivered = 0;
  const ids = await recipients();
  for (const id of ids) {
    try {
      await send(id, statusText(status, kind), kind !== "report" && left > 0);
      delivered++;
    } catch (err) {
      console.error(`reminder to ${id} failed:`, err.message);
    }
  }
  if (!delivered) {
    await store.releaseReminder(day, slot); // try again on the next tick
    return null;
  }

  const needIdeas = kind !== "report" && left > 0 && (kind === "morning" || !(status.drafts + status.approved));
  if (needIdeas) {
    const links = await findLinks(store, get ? { get } : {});
    if (links.length) {
      for (const id of ids) {
        try {
          await sendLinks(id, links);
        } catch (err) {
          console.error(`links to ${id} failed:`, err.message);
        }
      }
    }
  }
  return { slot, kind, delivered };
}

module.exports = { tick, statusText };
