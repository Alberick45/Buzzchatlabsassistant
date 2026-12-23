"use strict";

// Entry point for the BuzzChat Labs assistant.
// Two modes:
//   * WEBHOOK_URL set: Express webhook (Render production).
//   * Otherwise: long-polling (local development).
require("dotenv").config();              // your .env
require("dotenv").config({ path: ".env.local" }); // Neon DB URL (won't override .env)

const express = require("express");
const { webhookCallback } = require("grammy");
const { bot, main } = require("./src/bot");

const app = express();
app.use(express.json());

const PORT = parseInt(process.env.PORT || "10000", 10);

(async () => {
  await main(); // sets commands + webhook URL if configured

  if (process.env.WEBHOOK_URL) {
    // Webhook mode (Render production) — express receives updates.
    // Only POST to "/" is a Telegram update; GET /health is uptime checks.
    app.post(
      "/",
      webhookCallback(bot, {
        onError: (err) => console.error("webhook update error:", err),
      })
    );
    app.get("/health", (_req, res) => {
      res.json({ ok: true, service: "buzzchat-labs-assistant" });
    });
    // Express JSON parse error handler.
    app.use((err, _req, res, _next) => {
      console.error("express error:", err);
      res.status(400).send("bad request");
    });
    app.listen(PORT, () => {
      console.log(`BuzzChat Labs assistant listening on port ${PORT}`);
    });
  } else {
    // Polling mode (local development).
    app.get("/health", (_req, res) => {
      res.json({ ok: true, service: "buzzchat-labs-assistant" });
    });
    app.listen(PORT, () => {
      console.log(`BuzzChat Labs assistant listening on port ${PORT}`);
    });
    void bot.start().then(() => {
      console.log("Polling mode (set WEBHOOK_URL for webhook mode)");
    });
  }
})();
