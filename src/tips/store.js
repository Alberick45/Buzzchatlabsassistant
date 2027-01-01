"use strict";

// Database access for tips. `query(text, params)` must resolve to an array of rows.

const fs = require("node:fs");
const path = require("node:path");
const { dayOf } = require("./schedule");

const SCHEMA = path.join(__dirname, "..", "..", "sql", "002_tips.sql");

function createStore(query) {
  const one = async (text, params) => (await query(text, params))[0] || null;

  return {
    async init() {
      const statements = fs
        .readFileSync(SCHEMA, "utf8")
        .replace(/--.*$/gm, "")
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const s of statements) await query(s);
    },

    get: (id) => one(`SELECT * FROM tips WHERE id = $1`, [id]),

    create: (t) =>
      one(
        `INSERT INTO tips (level, course, kind, opener, body, link, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [t.level, t.course, t.kind, t.opener, t.body, t.link || null, t.createdBy]
      ),

    countByKind: async (course, kind) =>
      Number((await one(`SELECT COUNT(*) AS n FROM tips WHERE course = $1 AND kind = $2`, [course, kind])).n),

    /* Changing the words or opener sends a tip back to draft, so it is approved
       again and posted again. A posted tip is left alone. */
    async edit(id, { opener, body, link }) {
      const row = await one(
        `UPDATE tips SET opener = $2, body = $3, link = $4, status = 'draft',
           approved_by = NULL, version = version + 1
         WHERE id = $1 AND status IN ('draft', 'approved') RETURNING *`,
        [id, opener, body, link || null]
      );
      if (row) await query(`DELETE FROM tip_places WHERE tip_id = $1`, [id]);
      return row;
    },

    imageOf: (id) => one(`SELECT data, own FROM tip_images WHERE tip_id = $1`, [id]),

    /* Set or remove (data = null) the picture. Like any change, the tip goes
       back to draft. */
    async setImage(id, data, own) {
      const row = await one(
        `UPDATE tips SET status = 'draft', approved_by = NULL, version = version + 1
         WHERE id = $1 AND status IN ('draft', 'approved') RETURNING *`,
        [id]
      );
      if (!row) return null;
      await query(`DELETE FROM tip_places WHERE tip_id = $1`, [id]);
      if (data) {
        await query(
          `INSERT INTO tip_images (tip_id, data, own) VALUES ($1, $2, $3)
           ON CONFLICT (tip_id) DO UPDATE SET data = EXCLUDED.data, own = EXCLUDED.own`,
          [id, data, own]
        );
      } else {
        await query(`DELETE FROM tip_images WHERE tip_id = $1`, [id]);
      }
      return row;
    },

    approve: (id, by) =>
      one(
        `UPDATE tips SET status = 'approved', approved_by = $2, approved_at = NOW()
         WHERE id = $1 AND status = 'draft' RETURNING *`,
        [id, by]
      ),

    discard: (id) =>
      one(
        `UPDATE tips SET status = 'discarded'
         WHERE id = $1 AND status IN ('draft', 'approved') RETURNING *`,
        [id]
      ),

    placesOf: async (id) =>
      (await query(`SELECT place FROM tip_places WHERE tip_id = $1`, [id])).map((r) => r.place),

    /* Tick or untick one place. The tip counts as posted while every place in
       `places` is ticked. */
    async togglePlace(id, place, by, places, now = new Date()) {
      const tip = await this.get(id);
      if (!tip || !["approved", "posted"].includes(tip.status)) return null;
      const removed = await query(
        `DELETE FROM tip_places WHERE tip_id = $1 AND place = $2 RETURNING place`,
        [id, place]
      );
      if (!removed.length) {
        await query(
          `INSERT INTO tip_places (tip_id, place, posted_by) VALUES ($1, $2, $3)
           ON CONFLICT (tip_id, place) DO NOTHING`,
          [id, place, by]
        );
      }
      const done = await this.placesOf(id);
      const all = places.every((p) => done.includes(p));
      const updated = await one(
        `UPDATE tips SET status = $2,
           posted_at = CASE WHEN $2 = 'posted' THEN COALESCE(posted_at, $3::timestamptz) ELSE NULL END
         WHERE id = $1 RETURNING *`,
        [id, all ? "posted" : "approved", now.toISOString()]
      );
      return { tip: updated, done };
    },

    open: () =>
      query(`SELECT * FROM tips WHERE status IN ('draft', 'approved') ORDER BY id LIMIT 20`),

    async today(now = new Date()) {
      const day = dayOf(now);
      const posted = await one(
        `SELECT COUNT(*) AS n FROM tips
         WHERE status = 'posted' AND posted_at >= $1::timestamptz
           AND posted_at < $1::timestamptz + INTERVAL '1 day'`,
        [`${day}T00:00:00Z`]
      );
      const rows = await query(`SELECT status, COUNT(*) AS n FROM tips GROUP BY status`);
      const by = Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
      const claim = await one(`SELECT name FROM tip_claims WHERE day = $1`, [day]);
      const postedTips = await query(
        `SELECT id, course, body FROM tips
         WHERE status = 'posted' AND posted_at >= $1::timestamptz
           AND posted_at < $1::timestamptz + INTERVAL '1 day' ORDER BY posted_at`,
        [`${day}T00:00:00Z`]
      );
      const waiting = await query(
        `SELECT id, course, body FROM tips WHERE status = 'approved' ORDER BY id LIMIT 5`
      );
      for (const tip of waiting) tip.done = await this.placesOf(tip.id);
      return {
        postedTips,
        waiting,
        posted: Number(posted.n),
        drafts: by.draft || 0,
        approved: by.approved || 0,
        claimedBy: claim ? claim.name : null,
      };
    },

    published: (limit = 60) =>
      query(
        `SELECT *, COALESCE(approved_at, posted_at, created_at) AS shown_at FROM tips
         WHERE status IN ('approved', 'posted') ORDER BY shown_at DESC, id DESC LIMIT $1`,
        [limit]
      ),

    /* True only for the first caller, so a reminder is never sent twice. */
    claimReminder: async (day, slot) =>
      !!(await one(
        `INSERT INTO tip_reminders (day, slot) VALUES ($1, $2)
         ON CONFLICT (day, slot) DO NOTHING RETURNING slot`,
        [day, slot]
      )),

    releaseReminder: (day, slot) =>
      query(`DELETE FROM tip_reminders WHERE day = $1 AND slot = $2`, [day, slot]),

    claimDay: (day, name) =>
      query(
        `INSERT INTO tip_claims (day, name) VALUES ($1, $2)
         ON CONFLICT (day) DO UPDATE SET name = EXCLUDED.name`,
        [day, name]
      ),

    /* Saves a link; returns null if it was already known. */
    addLink: ({ url, title, course }) =>
      one(
        `INSERT INTO tip_links (url, title, course) VALUES ($1, $2, $3)
         ON CONFLICT (url) DO NOTHING RETURNING *`,
        [url, title, course]
      ),

    getLink: (id) => one(`SELECT * FROM tip_links WHERE id = $1`, [id]),
    findLink: (url) => one(`SELECT * FROM tip_links WHERE url = $1`, [url]),
  };
}

module.exports = { createStore };
