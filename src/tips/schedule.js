"use strict";

// Reminder times. Ghana is on UTC all year, so UTC is local time here.

const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};

const toClock = (minutes) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/* Start time, then halfway to the deadline, then halfway again, until the gap
   is too small. The deadline itself is the end-of-day report.
   06:00 and 18:00 give 06:00, 12:00, 15:00, 16:30, 17:15, 18:00. */
function slotsFor({ start, deadline, minGapMinutes }) {
  const end = toMinutes(deadline);
  let t = toMinutes(start);
  const slots = [t];
  while ((end - t) / 2 >= minGapMinutes) {
    t += Math.floor((end - t) / 2);
    slots.push(t);
  }
  slots.push(end);
  return slots.map(toClock);
}

const dayOf = (date) => date.toISOString().slice(0, 10);
const minutesOf = (date) => date.getUTCHours() * 60 + date.getUTCMinutes();

/* Slots whose time has come today, oldest first. */
function dueSlots(slots, now) {
  return slots.filter((s) => toMinutes(s) <= minutesOf(now));
}

module.exports = { slotsFor, dueSlots, dayOf, toMinutes };
