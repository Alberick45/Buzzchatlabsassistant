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
    app.use(webhookCallback(bot));
    app.get("/health", (_req, res) => {
      res.json({ ok: true, service: "buzzchat-labs-assistant" });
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
