"use strict";

// Entry point for the BuzzChat Labs assistant.
// Two modes:
//   * WEBHOOK_URL set: Express webhook (Render production).
//   * Otherwise: long-polling (local development).
require("dotenv").config();              // your .env
require("dotenv").config({ path: ".env.local" }); // Neon DB URL (won't override .env)

const express = require("express");
const { bot, main } = require("./src/bot");

const app = express();
app.use(express.json());

const PORT = parseInt(process.env.PORT || "10000", 10);

// Manual webhook handler — avoids grammy webhookCallback middleware conflicts.
app.post("/", async (req, res) => {
  try {
    await bot.handleUpdate(req.body);
    res.sendStatus(200);
  } catch (err) {
    console.error("webhook update error:", err);
    res.sendStatus(500);
  }
});

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "buzzchat-labs-assistant" });
});

(async () => {
  await main(); // sets commands + webhook URL if configured

  app.listen(PORT, () => {
    console.log(`BuzzChat Labs assistant listening on port ${PORT}`);
  });

  if (process.env.WEBHOOK_URL) {
    // Manual webhook mode needs botInfo initialized.
    await bot.init();
    console.log("Bot initialized for webhook mode.");
  } else {
    void bot.start().then(() => {
      console.log("Polling mode (set WEBHOOK_URL for webhook mode)");
    });
  }
})();
