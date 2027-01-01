"use strict";

// Public, read-only: approved and posted tips for the website. No admin details are sent.

const { renderCard } = require("./card");

function tipRoutes(app, store) {
  const cards = new Map(); // "id:version" -> png

  app.get("/api/tips", async (_req, res) => {
    res.set("Access-Control-Allow-Origin", "*");
    try {
      const tips = await store.published();
      res.set("Cache-Control", "public, max-age=60");
      res.json({
        tips: tips.map((t) => ({
          id: t.id,
          level: t.level,
          course: t.course,
          opener: t.opener,
          body: t.body,
          link: t.link,
          postedAt: t.shown_at,
          image: `/cards/${t.id}.png?v=${t.version}`,
        })),
      });
    } catch (err) {
      console.error("/api/tips failed:", err.message);
      res.status(503).json({ error: "Tips are not available right now." });
    }
  });

  app.get("/cards/:id.png", async (req, res) => {
    try {
      const id = Number(req.params.id);
      const tip = Number.isInteger(id) && id > 0 && id < 2 ** 31 ? await store.get(id) : null;
      if (!tip || !["approved", "posted"].includes(tip.status)) return res.sendStatus(404);
      const key = `${tip.id}:${tip.version}`;
      if (!cards.has(key)) {
        if (cards.size >= 60) cards.delete(cards.keys().next().value);
        cards.set(key, renderCard(tip, (await store.imageOf(id))?.data));
      }
      res.set("Cache-Control", "public, max-age=300").type("png").send(cards.get(key));
    } catch (err) {
      console.error("card failed:", err.message);
      res.sendStatus(503);
    }
  });
}

module.exports = { tipRoutes };
