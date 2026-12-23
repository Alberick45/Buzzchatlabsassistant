"use strict";

// Entry point for the BuzzChat Labs assistant.
// Two modes:
//   * WEBHOOK_URL set: Express webhook (Render production).
//   * Otherwise: long-polling (local development).
require("dotenv").config({ path: ".env.local" });

const express = require("express");
const { webhookCallback } = require("grammy");
const { bot, main } = require("./src/bot");

const app = express();
app.use(express.json());

// Telegram webhook endpoint (grammy handles update validation).
app.use(webhookCallback(bot));

// Health route for Render / uptime checks.
app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "buzzchat-labs-assistant" });
});

const PORT = parseInt(process.env.PORT || "10000", 10);

main().then(() => {
  app.listen(PORT, () => {
    console.log(`BuzzChat Labs assistant listening on port ${PORT}`);
  });
});
