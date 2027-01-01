# BuzzChat Labs Assistant

Replacement Telegram bot for the BuzzChat Labs community. Reliable, button-driven, no AI in the core flow.

**Phase 1 (this release):** onboarding, profiles, teams, handbook, group welcome, `/myid`, admin `/status`.

## Stack (and why)

- **Node.js + grammY** — small, well documented, and built around inline buttons, which makes an explicit per-user state machine easy to read and maintain. grammY works in plain JavaScript, so you can maintain this yourself.
- **Neon Postgres** — generous free tier, and its serverless driver talks Postgres over HTTPS, so you don't need a persistent disk or open sockets (Render's free web service has neither).
- **Render free web service** — hosts the bot via webhook + `/health` route.

Secrets live in environment variables only (`BOT_TOKEN`, `ADMIN_IDS`, `DATABASE_URL`, …). Nothing secret is committed.

## Repository layout

```
sql/001_schema.sql      DB migration (teams, members, roles, events, submissions…)
scripts/migrate.js      Run once: npm run migrate
src/db.js               Neon Postgres helpers
src/bot.js              grammY bot: onboarding state machine, commands, callbacks
src/handbook.js         Handbook + keyword FAQ search (no AI)
data/handbook.json      Handbook content — edit this, not the code
index.js                Express webhook + /health
test/                   Basic tests (npm test)
.env.local              Neon output (gitignored, contains DATABASE_URL)
.env                    Your runtime secrets (gitignored)
```

## Quick start

1. **Install deps**

   ```powershell
   npm install
   ```

2. **Configure Neon** (one time)

   ```powershell
   npm i -g neon@latest
   neon init -y --org-id org-summer-wildflower-31484681 --project-id round-hill-60975931 --branch production --services postgres
   neon deploy
   ```

   This writes `DATABASE_URL` (and friends) into `.env.local`.

3. **Create `.env`** from `.env.example` and fill in:

   | Variable | What it is |
   |---|---|
   | `BOT_TOKEN` | From BotFather (see checklist below) |
   | `BOT_USERNAME` | Your bot's username, e.g. `BuzzChat5bot` |
   | `ADMIN_IDS` | Comma-separated Telegram chat IDs of admins/organisers (get each with `/myid`) |
   | `DATABASE_URL` | From `.env.local` after `neon deploy` |
   | `GROUP_CHAT_ID` | The supergroup chat id (from `/myid` in the group) |
   | `INTRO_TOPIC_ID` | Topic id of "Introductions" (from `/myid` posted in that topic) |
   | `SUBMISSIONS_TOPIC_ID` | Topic id of "Build-Off Submissions" |
   | `TEAM_TOPIC_IDS` | JSON mapping topic id → team name, e.g. `{"Team 1": 111, …}` |
   | `ARCADE_URL` | Your existing Arcade Mini App URL on Render (do not rewrite the Arcade) |
   | `WEBHOOK_URL` | `https://<your-service>.onrender.com` (set in Render) |
   | `PORT` | `10000` (Render default) |

4. **Initialise the database**

   ```powershell
   npm run migrate
   ```

   Creates the tables and seeds Teams 1–5.

5. **Run locally (polling)**

   ```powershell
   npm run dev
   ```

   Without `WEBHOOK_URL` the bot uses long-polling. Use a separate test bot token locally: polling with the live token removes the webhook and takes the deployed bot offline, so it is refused unless `ALLOW_POLLING=1`.

6. **Tests**

   ```powershell
   npm test
   ```

   Covers the onboarding helpers and the FAQ keyword search.

## BotFather checklist

1. Message [@BotFather](https://t.me/botfather) → `/newbot`, pick name `BuzzChat Labs Assistant` and username (e.g. `BuzzChat5bot`). Save the token → `BOT_TOKEN`.
2. `/setcommands` — paste the command list (the bot also registers these on startup via `setMyCommands`).
3. `/setmenubutton` — the bot sets a menu button opening the Arcade automatically on startup (needs `ARCADE_URL` and `WEBHOOK_URL` set so the bot can reach Telegram).
4. Keep the token secret. Never commit it.

## Render deploy checklist

1. Create a **Web Service** on Render, connect this repo.
2. Runtime: Node, build command: `npm install`, start command: `npm start`.
3. Add environment variables from `.env` (everything except local-only values).
4. Set `WEBHOOK_URL=https://<service>.onrender.com`.
5. On first deploy the bot calls `setWebhook` automatically; Telegram will POST updates to `https://<service>.onrender.com/`.
6. Health route: `https://<service>.onrender.com/health`.

### Sleep/wake behaviour (free tier)

Render free web services spin down after ~15 minutes of inactivity. The first webhook from Telegram after spin-down wakes the service, but that first request can take ~20–30 seconds and Telegram may time out and retry. The bot pings its own `/health` every 10 minutes when `WEBHOOK_URL` is set. That cannot wake a service that is already down, so also point a free uptime monitor (e.g. UptimeRobot or cron-job.org) at `/health` every 10 minutes.

## How to use the bot

- `/start` — main menu (resumes onboarding where you left off; never restarts it for registered members).
- `/menu` buttons: My profile, My team, Handbook, Next event, Find members, Open Arcade, Help.
- `/profile` — view/edit your profile, hide fields, or `/deleteme` to erase everything.
- `/team` — your team and its leads.
- `/handbook` — section buttons; `/rules`, `/faq`, `/next`, `/submit`, `/help`.
- `/faq <question>` — keyword search over the built-in FAQ (no AI). If nothing matches: "I'm not sure — ask an organiser" with a button to message you.
- `/find <name>` — search members by name, bio, or interests.
- `/arcade` — link to the Arcade Mini App (also the menu button).
- `/myid` — your chat id (and group/topic ids when used in the group).
- `/status` — admins only: database health and member counts.

## Daily tips

A card takes the link's preview picture when there is one; **Add picture** lets an admin send a screenshot instead.

Admins use `/tip` (write), `/tips` (waiting), `/today` (count) and `/links` (ideas), in a private chat with the bot. A tip is drafted, approved, then posted by hand to each place on its card and ticked off. It appears at `/api/tips` for the website as soon as it is approved, and counts for the day once every place is ticked.

- Reminders go to every admin who has pressed Start: 06:00, then 12:00, 15:00, 16:30 and 17:15 while fewer than 2 are posted, and an 18:00 report (Ghana time).
- Change times, places, courses, openers, link sources, public Telegram channels and the AI refine prompt in `data/tips.json`.
- The tables in `sql/002_tips.sql` are created when the bot starts.
- Reminders need the service awake, so keep the uptime monitor on `/health`.

## Group integration

- When someone joins the supergroup, the bot posts a welcome with an "Introduce yourself" button linking to `t.me/<bot>?start=join`.
- Topic ids are detected on group messages and mapped to teams via `TEAM_TOPIC_IDS` (set after you create the topics; use `/myid` inside each topic to learn the ids).
- Intro cards are posted to the Introductions topic only with the member's consent.

## Handbook

Edit `data/handbook.json` (sections + FAQ). Each FAQ entry needs `q`, `a`, and `keywords`. The search matches words against question + answer + keywords — no AI, so it never invents answers; unknown questions fall back to "ask an organiser".

## Adding an admin

1. Have them use `/myid` (in private or the group) to learn their chat id.
2. Add the id to `ADMIN_IDS` in `.env` (comma-separated).
3. Redeploy.

## Privacy

- Collected: display name, bio, interests/skills, what they want, country/university, team. No phone numbers, no passwords.
- Members control what shows on their profile and can delete everything with `/deleteme`.
- The public intro card is posted only with explicit consent.

## What's next (Phases 2–4)

Admin tools (`/who`, `/team`, `/move`, `/broadcast`, `/stats`, `/export`, web dashboard, audit log), events & submissions (`/next` reminders, `/submit` flow), and judging/leaderboard (4 criteria × 25 points, Buzzchat Cup). The `events`, `submissions`, `roles`, and `audit_log` tables already exist so later phases don't need schema churn.
