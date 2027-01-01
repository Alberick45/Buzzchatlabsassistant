"use strict";

// BuzzChat Labs assistant — Phase 1 core bot.
// Stack: Node.js + grammY (Telegram) + Neon Postgres.
// Why this stack:
//   * grammY is small, well documented, and callback/button driven — perfect
//     for an explicit state machine with no AI dependency.
//   * Node.js runs on Render's free web service.
//   * Neon Postgres has a generous free tier and a serverless driver that
//     works over HTTPS (no persistent disk or socket needed on Render).
//   * Plain JavaScript so a student can read and maintain it.
//
// Secrets (BOT_TOKEN, ADMIN_IDS, DATABASE_URL, ...) live in environment
// variables only and are never committed.

require("dotenv").config();              // your .env
require("dotenv").config({ path: ".env.local" }); // Neon DB URL (won't override .env)

const { createHash } = require("node:crypto");
const { Bot, InlineKeyboard, Keyboard } = require("grammy");
const {
  upsertMember,
  getMemberByTelegramId,
  getMemberById,
  updateMember,
  deleteMember,
  getTeams,
  getTeamById,
  getTeamByName,
  getTeamMemberCounts,
  assignToLeastFullTeam,
  moveMember,
  removeFromTeam,
  getMemberRoles,
  setRole,
  isAdminOrLead,
  isLeadOf,
  adminIds,
  auditLog,
  getNextEvent,
  findMembers,
  resolveMember,
  getMembersForAdmin,
  getMemberDetail,
  getUnassigned,
  getStats,
  exportMembersCSV,
  getAuditLog,
  sql,
} = require("./db");
const { getSection, sectionList, chunkText, searchFaq, handbook } = require("./handbook");
const { createStore } = require("./tips/store");
const { registerTips } = require("./tips/bot");

const BOT_TOKEN = process.env.BOT_TOKEN;
const BOT_USERNAME = process.env.BOT_USERNAME || "BuzzChat5bot";
const GROUP_CHAT_ID = process.env.GROUP_CHAT_ID
  ? BigInt(process.env.GROUP_CHAT_ID)
  : null;
const GROUP_CHAT_ID_NUMBER = GROUP_CHAT_ID ? Number(GROUP_CHAT_ID) : null;
const INTRO_TOPIC_ID = process.env.INTRO_TOPIC_ID
  ? parseInt(process.env.INTRO_TOPIC_ID, 10)
  : null;

let TEAM_TOPIC_IDS = {};
try {
  TEAM_TOPIC_IDS = JSON.parse(process.env.TEAM_TOPIC_IDS || "{}");
} catch (_) {
  TEAM_TOPIC_IDS = {};
}

/* Map a Telegram topic id to a team, using TEAM_TOPIC_IDS from .env. */
function teamForTopic(threadId) {
  for (const [teamName, topicId] of Object.entries(TEAM_TOPIC_IDS)) {
    if (topicId != null && String(topicId) === String(threadId)) {
      return teamName;
    }
  }
  return null;
}

// One-off "edit this field" state: userId -> field name.
// (In-memory is fine for a student-run bot; a restart only drops pending edits.)
const pendingEdit = new Map();

// Rate limiter: 20 commands per minute per user.
const commandTimes = new Map();
function rateLimited(userId) {
  const now = Date.now();
  const times = commandTimes.get(userId) || [];
  const recent = times.filter((t) => now - t < 60000);
  if (recent.length >= 20) return true;
  recent.push(now);
  commandTimes.set(userId, recent);
  return false;
}

/* Answer a button tap, with an optional toast. Never throws: an expired
   callback query must not abort the handler. */
async function answerCbQuerySafe(ctx, text) {
  try {
    await ctx.answerCallbackQuery(text ? { text } : undefined);
  } catch (err) {
    console.warn("answerCallbackQuery failed:", err.message);
  }
}

async function isAdmin(ctx) {
  const from = ctx.from;
  if (!from) return false;
  if (adminIds().includes(String(from.id))) return true;
  try {
    const m = await getMemberByTelegramId(from.id);
    return !!(m && m.is_admin);
  } catch (_) {
    return false;
  }
}

async function isAdminMember(telegramId) {
  if (adminIds().includes(String(telegramId))) return true;
  try {
    const m = await getMemberByTelegramId(telegramId);
    return !!(m && m.is_admin);
  } catch (_) {
    return false;
  }
}

const bot = new Bot(BOT_TOKEN || "123456:TEST-TOKEN");

/* Log a failed update and tell the user, so nothing fails silently.
   Used by polling (bot.catch) and by the webhook route in index.js. */
async function handleBotError(err) {
  console.error("grammy error:", err);
  const ctx = err && err.ctx;
  if (!ctx || !ctx.chat || ctx.chat.type !== "private") return;
  try {
    await ctx.reply("Something went wrong. Please try again.");
  } catch (_) {}
}

bot.catch(handleBotError);

// ---------- Keyboards ----------

function mainMenuKeyboard() {
  return InlineKeyboard.from([
    [
      { text: "My profile", callback_data: "menu:profile" },
      { text: "My team", callback_data: "menu:team" },
    ],
    [
      { text: "Handbook", callback_data: "menu:handbook" },
      { text: "Next event", callback_data: "menu:next" },
    ],
    [
      { text: "Find members", callback_data: "menu:find" },
      { text: "Help", callback_data: "menu:help" },
    ],
  ]);
}

function skipKeyboard() {
  return InlineKeyboard.from([[{ text: "Skip", callback_data: "onboard:skip" }]]);
}

function multiSelectKeyboard(prefix, options, selected, step) {
  const selectedKeys = new Set(selected.map(optionKey));
  const rows = [];
  if (step > 0) rows.push([{ text: "Back", callback_data: "onboard:back" }]);
  let row = [];
  for (const opt of options) {
    const on = selectedKeys.has(optionKey(opt));
    row.push({
      text: (on ? "✓ " : "") + opt,
      callback_data: `${prefix}:${optionKey(opt)}`,
    });
    if (row.length === 2) {
      rows.push(row);
      row = [];
    }
  }
  if (row.length) rows.push(row);
  rows.push([
    { text: "Other…", callback_data: `${prefix}:other` },
    { text: "Done", callback_data: `${prefix}:done` },
  ]);
  return InlineKeyboard.from(rows);
}

const INTEREST_OPTIONS = [
  "Web development",
  "Mobile apps",
  "Games",
  "AI / ML",
  "Design & UI",
  "Hardware / electronics",
  "Writing / content",
  "Music / audio",
  "Data",
];

const WANT_OPTIONS = ["Collaborators", "Mentors", "Learning", "Jobs / gigs"];

// ---------- Onboarding ----------

const STEP_NAME = 0;
const STEP_BIO = 1;
const STEP_INTERESTS = 2;
const STEP_WANTS = 3;
const STEP_LOCATION = 4;
const STEP_GENDER = 5;
const STEP_TEAM = 6;
const STEP_CONSENT = 7;
const STEP_FINISHED = 8;

function draftOf(member) {
  const raw = member && member.draft;
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return {};
  }
}

function saveDraft(memberId, draft) {
  return updateMember(memberId, { draft: JSON.stringify(draft) });
}

const optionKey = (opt) => opt.toLowerCase().replace(/[^a-z0-9]+/g, "_");

/* Toggle a single choice in a multi-select array. Pure, testable. */
function toggleSelection(selected, key) {
  const next = [...selected];
  const idx = next.indexOf(key);
  if (idx === -1) next.push(key);
  else next.splice(idx, 1);
  return next;
}

async function showStep(ctx, member, step) {
  const draft = draftOf(member);

  if (step === STEP_NAME) {
    const rows = [];
    if (step > 0) rows.push([{ text: "Back", callback_data: "onboard:back" }]);
    rows.push([{ text: "Skip", callback_data: "onboard:skip" }]);
    await ctx.reply(
      "Welcome to BuzzChat Labs! 👋\n\nLet's set up your profile (about 2 minutes, every step skippable).\n\nWhat should we call you? (preferred display name)",
      { reply_markup: InlineKeyboard.from(rows) }
    );
    return;
  }
  if (step === STEP_BIO) {
    const rows = [];
    if (step > 0) rows.push([{ text: "Back", callback_data: "onboard:back" }]);
    rows.push([{ text: "Skip", callback_data: "onboard:skip" }]);
    await ctx.reply(
      "Got it. What are you building, or what do you want to learn?",
      { reply_markup: InlineKeyboard.from(rows) }
    );
    return;
  }
  if (step === STEP_INTERESTS) {
    const selected = draft.interests || [];
    await ctx.reply(
      "Pick your interests and skills (tap to toggle, then tap Done):",
      {
        reply_markup: multiSelectKeyboard(
          "int",
          INTEREST_OPTIONS,
          selected,
          step
        ),
      }
    );
    return;
  }
  if (step === STEP_WANTS) {
    const selected = draft.wants || [];
    await ctx.reply(
      "What do you want from the community? (tap to toggle, then Done)",
      {
        reply_markup: multiSelectKeyboard("want", WANT_OPTIONS, selected, step),
      }
    );
    return;
  }
  if (step === STEP_LOCATION) {
    const rows = [];
    rows.push([{ text: "Back", callback_data: "onboard:back" }]);
    rows.push([{ text: "Skip", callback_data: "onboard:skip" }]);
    await ctx.reply(
      "Country and university (optional, e.g. Ghana, University of Cape Coast):",
      { reply_markup: InlineKeyboard.from(rows) }
    );
    return;
  }
  if (step === STEP_GENDER) {
    await ctx.reply(
      "What is your gender? (optional)",
      {
        reply_markup: InlineKeyboard.from([
          [
            { text: "Woman", callback_data: "gender:woman" },
            { text: "Man", callback_data: "gender:man" },
            { text: "Non-binary", callback_data: "gender:non_binary" },
          ],
          [
            { text: "Prefer not to say", callback_data: "gender:prefer_not_to_say" },
            { text: "Skip", callback_data: "onboard:skip" },
          ],
          [{ text: "Back", callback_data: "onboard:back" }],
        ]),
      }
    );
    return;
  }
  if (step === STEP_TEAM) {
    await showTeamStep(ctx, member);
    return;
  }
  if (step === STEP_CONSENT) {
    await ctx.reply(
      "Should we post a short intro card about you in the Introductions topic of the group?",
      {
        reply_markup: InlineKeyboard.from([
          [
            { text: "Yes", callback_data: "consent:yes" },
            { text: "No", callback_data: "consent:no" },
          ],
          [{ text: "Back", callback_data: "onboard:back" }],
        ]),
      }
    );
    return;
  }
}

async function showTeamStep(ctx, member) {
  let teamId = member.team_id;
  let team = teamId ? await getTeamById(teamId) : null;
  const isAdmin = await isAdminMember(member.telegram_id);

  if (!team && !isAdmin) {
    // Newcomer with no team: auto-assign to the team with the fewest members.
    teamId = await assignToLeastFullTeam(member.id);
    team = teamId ? await getTeamById(teamId) : null;
    if (team) {
      await ctx.reply(
        `You didn't have a team yet, so I placed you in ${team.name} (fewest members).`
      );
    }
  }

  if (team) {
    const { sql } = require("./db");
    const leadRows = await sql.query(
      `SELECT r.member_id FROM roles r WHERE r.team_id = $1 AND r.role = 'lead'`,
      [team.id]
    );
    const leads = [];
    for (const r of leadRows) {
      const leadMember = await getMemberById(r.member_id);
      if (leadMember) leads.push(leadMember.display_name || "Lead");
    }
    const counts = await getTeamMemberCounts();
    const countRow = counts.find((c) => c.id === team.id);
    const msg = [
      `*Your team: ${team.name}*`,
      `Leads: ${leads.length ? leads.join(", ") : "not set yet"}`,
      `Members: ${countRow ? countRow.member_count : 0}`,
    ].join("\n");

    const keyboard =
      member.onboard_step < STEP_FINISHED
        ? [[{ text: "Next", callback_data: "onboard:next" }]]
        : [];
    if (isAdmin) {
      const teams = await getTeams();
      const moveRows = teams.map((t) => [
        { text: `Move to ${t.name}`, callback_data: `moveto:${t.id}` },
      ]);
      keyboard.unshift(...moveRows);
    }
    await ctx.reply(msg, { reply_markup: InlineKeyboard.from(keyboard) });
  } else {
    const keyboard =
      member.onboard_step < STEP_FINISHED
        ? [[{ text: "Next", callback_data: "onboard:next" }]]
        : [];
    if (isAdmin) {
      for (const t of await getTeams()) {
        keyboard.push([{ text: `Join ${t.name}`, callback_data: `moveto:${t.id}` }]);
      }
    }
    await ctx.reply(
      isAdmin
        ? "You're an admin and not in a team. Joining one is optional."
        : "No teams found yet. An organiser will place you shortly.",
      { reply_markup: InlineKeyboard.from(keyboard) }
    );
  }
}

async function finishOnboarding(ctx, member) {
  // Re-fetch so team_id reflects any onboarding-team assignment.
  member = await getMemberByTelegramId(member.telegram_id);
  const draft = draftOf(member);
  const updates = {};
  if (draft.name) updates.display_name = draft.name;
  if (draft.bio) updates.bio = draft.bio;
  if (draft.interests) updates.interests = draft.interests;
  if (draft.skills) updates.skills = draft.skills;
  if (draft.wants) updates.wants = draft.wants;
  if (draft.location) {
    updates.country = draft.location;
  }
  if (draft.gender) {
    updates.gender = draft.gender;
  }
  if (Object.keys(updates).length) await updateMember(member.id, updates);

  await updateMember(member.id, { onboard_step: STEP_FINISHED, draft: "{}" });

  if (draft.consent && GROUP_CHAT_ID && INTRO_TOPIC_ID) {
    const counts = await getTeamMemberCounts();
    const countRow = counts.find((c) => c.id === member.team_id);
    const card = [
      `👋 New member: *${draft.name || member.first_name || "Member"}*`,
      ``,
      `Building / learning: ${draft.bio || "—"}`,
      `Interests & skills: ${(draft.interests || []).join(", ") || "—"}`,
      `Looking for: ${(draft.wants || []).join(", ") || "—"}`,
      `Location: ${draft.location || "—"}`,
      `Gender: ${draft.gender || "—"}`,
      `Team: ${member.team_id ? "assigned" : "—"}`,
      ``,
      "Welcome to BuzzChat Labs! 🐝",
    ].join("\n");
    try {
      await bot.api.sendMessage(GROUP_CHAT_ID.toString(), card, {
        parse_mode: "Markdown",
        message_thread_id: INTRO_TOPIC_ID,
      });
    } catch (err) {
      console.error("Failed to post intro card:", err);
    }
  }

  await ctx.reply(
    "You're all set! 🎉 Here's your main menu.",
    { reply_markup: mainMenuKeyboard() }
  );
  try {
    await auditLog(member.id, "onboard_complete", "member", String(member.id));
  } catch (_) {}
}

// ---------- Middleware: load member in private chats ----------

bot.use(async (ctx, next) => {
  if (ctx.chat && ctx.chat.type === "private") {
    const from = ctx.from;
    if (from) {
      if (rateLimited(from.id)) {
        await ctx.reply("Slow down a bit — try again in a minute.");
        return;
      }
      let member = await getMemberByTelegramId(from.id);
      if (!member) {
        member = await upsertMember(from);
        try {
          await auditLog(member.id, "member_seen", "member", String(member.id));
        } catch (_) {}
      }
      ctx.member = member;
    }
  }
  return next();
});

// ---------- Daily tips ----------
// Registered before the other text handlers so a tip being typed reaches it.

const tipStore = createStore((text, params) => sql.query(text, params));

async function adminRecipients() {
  const rows = await sql.query(`SELECT telegram_id FROM members WHERE is_admin = TRUE AND deleted_at IS NULL`);
  return [...new Set([...adminIds(), ...rows.map((r) => String(r.telegram_id))])];
}

const tips = registerTips(bot, { isAdmin, store: tipStore, adminRecipients });

// ---------- Commands ----------

bot.command("start", async (ctx) => {
  if (ctx.chat.type !== "private") {
    await ctx.reply(
      `Open me in private chat: https://t.me/${BOT_USERNAME}`
    );
    return;
  }
  const member = ctx.member;
  const payload = ctx.match ? ctx.match.trim() : "";

  if (member.onboard_step >= STEP_FINISHED) {
    if (payload === "join") {
      await ctx.reply(
        "Welcome to BuzzChat Labs! Use the menu below.",
        { reply_markup: mainMenuKeyboard() }
      );
    } else {
      await ctx.reply("Main menu:", { reply_markup: mainMenuKeyboard() });
    }
    return;
  }

  if (payload === "join") {
    await ctx.reply(
      "You were invited from the group. Let's finish your introduction."
    );
  } else {
    await ctx.reply("Welcome back! Continuing your introduction.");
  }
  await showStep(ctx, member, member.onboard_step);
});

bot.command("help", async (ctx) => {
  const admin = await isAdmin(ctx);
  const text = [
    "*BuzzChat Labs bot commands*",
    "",
    "/start — Open the main menu (or resume onboarding)",
    "/help — This list",
    "/myid — Show your chat / topic ids (for setting up admins)",
    "/profile — View and edit your profile",
    "/team — Show your team and leads",
    "/handbook — Community handbook sections",
    "/rules — Group rules",
    "/faq — Search the FAQ (try: /faq no team)",
    "/next — Next event",
    "/submit — How to submit a Build-Off entry",
    "/find <name> — Find members",
    ...(admin
      ? [
          "",
          "Daily tips: /tip /tips /today /links",
          "",
          "Admins: /status /who /viewteam /unassigned /move /setlead /addteam /broadcast /stats /export /addadmin /removeadmin /admins",
        ]
      : []),
  ].join("\n");
  await ctx.reply(text, { parse_mode: "Markdown" });
});

bot.command("myid", async (ctx) => {
  const parts = [`Your chat id: ${ctx.from.id}`];
  if (ctx.chat.type !== "private" && ctx.chat.id) {
    parts.push(`Group chat id: ${ctx.chat.id}`);
    if (ctx.msg.message_thread_id) {
      parts.push(`Topic id: ${ctx.msg.message_thread_id}`);
    }
  }
  parts.push(
    "",
    "To make yourself an admin, add your chat id to ADMIN_IDS in .env and redeploy."
  );
  await ctx.reply(parts.join("\n"));
});

bot.command("profile", async (ctx) => {
  if (ctx.chat.type !== "private") return;
  const member = ctx.member;
  if (!member || member.onboard_step < STEP_FINISHED) {
    await ctx.reply("Finish onboarding first with /start.");
    return;
  }
  const hidden = member.hidden_fields || [];
  const lines = [
    `*Profile:* ${member.display_name || member.first_name || "Member"}`,
    `Username: ${member.username || "—"}`,
    hidden.includes("bio") ? "" : `Bio: ${member.bio || "—"}`,
    hidden.includes("interests")
      ? ""
      : `Interests: ${(member.interests || []).join(", ") || "—"}`,
    hidden.includes("wants")
      ? ""
      : `Looking for: ${(member.wants || []).join(", ") || "—"}`,
    hidden.includes("location")
      ? ""
      : `Location: ${member.country || "—"}`,
    hidden.includes("gender")
      ? ""
      : `Gender: ${member.gender || "—"}`,
    `Team: ${member.team_id ? "assigned" : "none yet"}`,
  ];
  const keyboard = InlineKeyboard.from([
    [
      { text: "Edit name", callback_data: "edit:name" },
      { text: "Edit bio", callback_data: "edit:bio" },
    ],
    [
      { text: "Edit interests", callback_data: "edit:interests" },
      { text: "Edit wants", callback_data: "edit:wants" },
    ],
    [
      { text: "Edit location", callback_data: "edit:location" },
      { text: "Edit gender", callback_data: "edit:gender" },
    ],
    [
      { text: "Hide/show fields", callback_data: "edit:hide" },
    ],
    [{ text: "Delete my profile (/deleteme)", callback_data: "profile:delete" }],
  ]);
  await ctx.reply(lines.filter(Boolean).join("\n"), {
    reply_markup: keyboard,
  });
});

bot.command("deleteme", async (ctx) => {
  if (ctx.chat.type !== "private") return;
  const member = ctx.member;
  if (!member) {
    await ctx.reply("No profile found.");
    return;
  }
  await ctx.reply(
    "This will erase your profile and team assignment. It cannot be undone. Continue?",
    {
      reply_markup: InlineKeyboard.from([
        [
          { text: "Yes, delete everything", callback_data: "confirm:delete" },
          { text: "Cancel", callback_data: "cancel:delete" },
        ],
      ]),
    }
  );
});

bot.command("team", async (ctx) => {
  if (ctx.chat.type !== "private") return;
  const member = ctx.member;
  if (!member || member.onboard_step < STEP_FINISHED) {
    await ctx.reply("Finish onboarding first with /start.");
    return;
  }
  await showTeamStep(ctx, member);
});

bot.command("find", async (ctx) => {
  if (ctx.chat.type !== "private") {
    await ctx.reply("Use /find <name> in private chat.");
    return;
  }
  const query = ctx.match ? ctx.match.trim() : "";
  if (!query) {
    await ctx.reply("Search members by name, bio or interests:\n/find <query>");
    return;
  }
  const results = await findMembers(query);
  if (!results.length) {
    await ctx.reply("No members found.");
    return;
  }
  const lines = results.map(
    (m) =>
      `• ${m.display_name || m.username || "Member"}${
        m.team_name ? ` — ${m.team_name}` : ""
      }${m.bio ? ` — ${m.bio.slice(0, 60)}` : ""}`
  );
  await ctx.reply(`*Found ${results.length}:*\n\n${lines.join("\n")}`, {
    parse_mode: "Markdown",
  });
});

bot.command("handbook", async (ctx) => {
  const rows = sectionList().map((s) => [
    { text: s.title, callback_data: `hb:${s.id}` },
  ]);
  await ctx.reply(
    "*BuzzChat Labs Handbook* — pick a section:",
    { parse_mode: "Markdown", reply_markup: InlineKeyboard.from(rows) }
  );
});

bot.command("rules", async (ctx) => {
  const section = getSection("rules");
  if (!section) return await ctx.reply("Rules not found.");
  for (const chunk of chunkText(section.content)) {
    await ctx.reply(`*${section.title}*\n\n${chunk}`, {
      parse_mode: "Markdown",
    });
  }
});

bot.command("faq", async (ctx) => {
  const query = ctx.match ? ctx.match.trim() : "";
  if (!query) {
    const rows = handbookFaqList();
    await ctx.reply(
      "Frequently asked questions — tap one, or type /faq <your question>:",
      { reply_markup: InlineKeyboard.from(rows) }
    );
    return;
  }
  const match = searchFaq(query);
  if (!match) {
    await ctx.reply(
      "I'm not sure — ask an organiser.",
      {
        reply_markup: InlineKeyboard.from([
          [
            {
              text: "Message an admin",
              url: `https://t.me/${BOT_USERNAME}`,
            },
          ],
        ]),
      }
    );
    return;
  }
  await ctx.reply(`*Q: ${match.q}*\n\n${match.a}`, { parse_mode: "Markdown" });
});

function handbookFaqList() {
  const rows = [];
  let row = [];
  for (const [i, entry] of handbook.faq.entries()) {
    row.push({ text: entry.q, callback_data: `faq:${i}` });
    if (row.length === 2) {
      rows.push(row);
      row = [];
    }
  }
  if (row.length) rows.push(row);
  return rows;
}

bot.command("next", async (ctx) => {
  const event = await getNextEvent();
  if (!event) {
    await ctx.reply(
      "No upcoming event scheduled yet. Build Weekends run the last weekend of every month (Friday–Sunday)."
    );
    return;
  }
  await ctx.reply(
    `*Next event: ${event.title}*\n${event.description || ""}${
      event.theme ? `\nTheme: ${event.theme}` : ""
    }\nDeadline: ${new Date(event.deadline).toLocaleString()}`,
    { parse_mode: "Markdown" }
  );
});

bot.command("submit", async (ctx) => {
  const text = [
    "*Submitting a Build-Off entry*",
    "",
    "1. Project name and a one-line description.",
    "2. A link or a file.",
    "3. A 1–2 minute video, or 3 photos, showing that it works.",
    "4. Who did what.",
    "5. A short document: what problem it solves and who it helps.",
    "",
    "Post your entry in the Build-Off Submissions topic.",
    "Entries after the deadline are not ranked, but you can still share them for feedback.",
  ].join("\n");
  await ctx.reply(text, { parse_mode: "Markdown" });
});

bot.command("status", async (ctx) => {
  if (!(await isAdmin(ctx))) {
    await ctx.reply("Admins only.");
    return;
  }
  try {
    const { sql } = require("./db");
    await sql.query(`SELECT 1`);
  } catch (err) {
    await ctx.reply(`Database: ❌ ${err.message}`);
    return;
  }
  const counts = await getTeamMemberCounts();
  const totalMembers = counts.reduce((a, c) => a + Number(c.member_count), 0);
  const lines = [
    "*Bot status*",
    `Database: ✅ connected`,
    `Members: ${totalMembers}`,
    `Teams: ${counts.map((c) => `${c.name}: ${c.member_count}`).join(", ")}`,
  ];
  await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" });
});

/* Require admin (owner/admin) — leads are not admins unless also admin/owner. */
async function requireAdmin(ctx) {
  return await isAdmin(ctx);
}

/* Require admin or lead of a specific team. */
async function requireAdminOrLead(ctx, teamId) {
  if (await isAdmin(ctx)) return true;
  const from = ctx.from;
  if (!from) return false;
  return await isLeadOf(from.id, teamId);
}

/* Format a member line for admin listing. */
function memberLine(m) {
  const roles = (m.roles || [])
    .map((r) => (r.team_id ? `${r.role}:Team ${r.team_id}` : r.role))
    .join(", ");
  return `• ${m.display_name || m.first_name || m.username || "Member"}${
    m.team_name ? ` — ${m.team_name}` : " — no team"
  }${roles ? ` [${roles}]` : ""}${
    m.onboard_step >= 7 ? "" : " (onboarding)"
  }${m.bio ? ` — ${m.bio.slice(0, 50)}` : ""}`;
}

/* /who <name> — look up a member. */
bot.command("who", async (ctx) => {
  if (!(await requireAdmin(ctx))) {
    await ctx.reply("Admins only.");
    return;
  }
  const query = ctx.match ? ctx.match.trim() : "";
  if (!query) {
    await ctx.reply("Usage: /who <name or @username or chat id>");
    return;
  }
  const member = await resolveMember(query);
  if (!member) {
    await ctx.reply("Member not found.");
    return;
  }
  const detail = await getMemberDetail(member.id);
  const roles = (detail.roles || [])
    .map((r) => (r.team_id ? `${r.role} (Team ${r.team_id})` : r.role))
    .join(", ") || "none";
  const lines = [
    `*Who: ${detail.display_name || detail.first_name || detail.username}*`,
    `Chat id: ${detail.telegram_id}`,
    `Username: ${detail.username || "—"}`,
    `Team: ${detail.team_name || "none"}`,
    `Roles: ${roles}`,
    `Admin: ${(await isAdminMember(detail.telegram_id)) ? "yes" : "no"}`,
    `Onboarding: ${detail.onboard_step >= 7 ? "finished" : "in progress"}`,
    detail.bio ? `Bio: ${detail.bio}` : "",
    detail.country || detail.university
      ? `Location: ${detail.country || ""} ${detail.university || ""}`.trim()
      : "",
  ];
  const rows = [];
  for (const t of await getTeams()) {
    rows.push([
      { text: `Move to ${t.name}`, callback_data: `action:move:${detail.id}:${t.id}` },
      { text: `Lead ${t.name}`, callback_data: `action:setlead:${detail.id}:${t.id}` },
    ]);
  }
  if (detail.team_id) {
    rows.push([{ text: "Remove from team", callback_data: `action:unteam:${detail.id}` }]);
  }
  // Admins listed in ADMIN_IDS can only be changed in the environment.
  if (!adminIds().includes(String(detail.telegram_id))) {
    const isDbAdmin = await isAdminMember(detail.telegram_id);
    rows.push([
      isDbAdmin
        ? { text: "Remove admin", callback_data: `action:unadmin:${detail.id}` }
        : { text: "Make admin", callback_data: `action:admin:${detail.id}` },
    ]);
  }
  rows.push([{ text: "Close", callback_data: `action:close:${detail.id}` }]);
  await ctx.reply(lines.filter(Boolean).join("\n"), {
    reply_markup: InlineKeyboard.from(rows),
  });
});

/* /viewteam <1-5> — show team members, leads, active count (admin). */
bot.command("viewteam", async (ctx) => {
  if (!(await requireAdmin(ctx))) {
    await ctx.reply("Admins only.");
    return;
  }
  const arg = ctx.match ? ctx.match.trim() : "";
  const teamNum = parseInt(arg, 10);
  if (!teamNum || teamNum < 1 || teamNum > 5) {
    await ctx.reply('Usage: /viewteam <1-5>');
    return;
  }
  const team = await getTeamByName(`Team ${teamNum}`);
  if (!team) {
    await ctx.reply("Team not found.");
    return;
  }
  const members = await getMembersForAdmin(team.id);
  const leads = members.filter((m) =>
    (m.roles || []).some((r) => r.role === "lead" && r.team_id === team.id)
  );
  const active = members.filter((m) => m.onboard_step >= 7);
  const lines = [
    `*Team ${teamNum}* — ${members.length} members, ${active.length} active`,
    `Leads: ${leads.length ? leads.map((l) => l.display_name || l.first_name).join(", ") : "none set"}`,
    "",
    members.length ? members.map(memberLine).join("\n") : "No members yet.",
  ];
  await ctx.reply(lines.join("\n"));
});

/* /unassigned — list members with no team. */
bot.command("unassigned", async (ctx) => {
  if (!(await requireAdmin(ctx))) {
    await ctx.reply("Admins only.");
    return;
  }
  const members = await getUnassigned();
  if (!members.length) {
    await ctx.reply("No unassigned members.");
    return;
  }
  const lines = [
    `*Unassigned:* ${members.length}`,
    "",
    members.map(memberLine).join("\n"),
  ];
  await ctx.reply(lines.join("\n"));
});

/* /move <member> <team> — move a member to a team. */
bot.command("move", async (ctx) => {
  if (!(await requireAdmin(ctx))) {
    await ctx.reply("Admins only.");
    return;
  }
  const parts = (ctx.match ? ctx.match.trim() : "").split(/\s+/);
  if (parts.length < 2) {
    await ctx.reply("Usage: /move <name or @username> <1-5>");
    return;
  }
  const teamNum = parseInt(parts[parts.length - 1], 10);
  if (!teamNum || teamNum < 1 || teamNum > 5) {
    await ctx.reply("Team must be 1-5.");
    return;
  }
  const nameQuery = parts.slice(0, -1).join(" ");
  const member = await resolveMember(nameQuery);
  if (!member) {
    await ctx.reply("Member not found.");
    return;
  }
  const team = await getTeamByName(`Team ${teamNum}`);
  await moveMember(member.id, team.id);
  await updateMember(member.id, { team_id: team.id });
  await auditLog(
    ctx.member?.id ?? null,
    "move_member",
    "member",
    String(member.id),
    { from_team: member.team_id, to_team: team.id }
  );
  await ctx.reply(
    `Moved ${member.display_name || member.first_name} to ${team.name}.`
  );
});

/* /setlead <member> <team> — set a member as lead of a team. */
bot.command("setlead", async (ctx) => {
  if (!(await requireAdmin(ctx))) {
    await ctx.reply("Admins only.");
    return;
  }
  const parts = (ctx.match ? ctx.match.trim() : "").split(/\s+/);
  if (parts.length < 2) {
    await ctx.reply("Usage: /setlead <name or @username> <1-5>");
    return;
  }
  const teamNum = parseInt(parts[parts.length - 1], 10);
  if (!teamNum || teamNum < 1 || teamNum > 5) {
    await ctx.reply("Team must be 1-5.");
    return;
  }
  const nameQuery = parts.slice(0, -1).join(" ");
  const member = await resolveMember(nameQuery);
  if (!member) {
    await ctx.reply("Member not found.");
    return;
  }
  const team = await getTeamByName(`Team ${teamNum}`);
  if (member.team_id !== team.id) await moveMember(member.id, team.id);
  await setRole(member.id, "lead", team.id);
  await auditLog(
    ctx.member?.id ?? null,
    "set_lead",
    "member",
    String(member.id),
    { team_id: team.id }
  );
  await ctx.reply(
    `${member.display_name || member.first_name} is now in ${team.name} as its lead.`
  );
});

/* /addteam <name> — create a new team (admin). */
bot.command("addteam", async (ctx) => {
  if (!(await requireAdmin(ctx))) {
    await ctx.reply("Admins only.");
    return;
  }
  const name = (ctx.match ? ctx.match.trim() : "").replace(/^team\s+/i, "");
  if (!name) {
    await ctx.reply("Usage: /addteam <name>");
    return;
  }
  try {
    const existing = await getTeamByName(name);
    if (existing) {
      await ctx.reply(`Team "${name}" already exists (id ${existing.id}).`);
      return;
    }
  const { sql } = require("./db");
  const rows = await sql.query(
      `INSERT INTO teams (name, description) VALUES ($1, $2) RETURNING *`,
      [name, `BuzzChat Labs ${name}`]
    );
    await auditLog(ctx.member?.id ?? null, "add_team", "team", String(rows[0].id), {
      name,
    });
    await ctx.reply(`Created team "${name}" (id ${rows[0].id}).`);
  } catch (err) {
    console.error("addteam error:", err);
    await ctx.reply("Something went wrong creating the team.");
  }
});

/* /broadcast <team|all> <message> — broadcast to a team or everyone. */
bot.command("broadcast", async (ctx) => {
  if (!(await requireAdmin(ctx))) {
    await ctx.reply("Admins only.");
    return;
  }
  const parts = (ctx.match ? ctx.match.trim() : "").split(/\s+/);
  if (parts.length < 2) {
    await ctx.reply('Usage: /broadcast <team|all> <message>');
    return;
  }
  const target = parts[0].toLowerCase();
  const message = parts.slice(1).join(" ");
  if (!message) {
    await ctx.reply("Please provide a message.");
    return;
  }
  let members;
  if (target === "all") {
    members = await getMembersForAdmin(null);
  } else {
    const teamNum = parseInt(target.replace("team", ""), 10);
    if (!teamNum || teamNum < 1 || teamNum > 5) {
      await ctx.reply('Target must be "all" or "team1".."team5".');
      return;
    }
    const team = await getTeamByName(`Team ${teamNum}`);
    members = await getMembersForAdmin(team.id);
  }
  let sent = 0;
  let failed = 0;
  for (const m of members) {
    if (m.onboard_step < 7) continue; // skip members who haven't finished onboarding
    try {
      await bot.api.sendMessage(String(m.telegram_id), `📢 *Broadcast:*\n\n${message}`, {
        parse_mode: "Markdown",
      });
      sent++;
    } catch (_) {
      failed++;
    }
  }
  await auditLog(ctx.member?.id ?? null, "broadcast", "broadcast", target, {
    target,
    sent,
    failed,
  });
  await ctx.reply(`Broadcast sent: ${sent} delivered, ${failed} failed.`);
});

/* /stats — members per team, new this week, unassigned, pending onboarding. */
bot.command("stats", async (ctx) => {
  if (!(await requireAdmin(ctx))) {
    await ctx.reply("Admins only.");
    return;
  }
  const stats = await getStats();
  const lines = [
    "*Community stats*",
    `New this week: ${stats.new_this_week}`,
    `Unassigned: ${stats.unassigned}`,
    "",
    stats.teams.map((t) =>
      `• ${t.name}: ${t.member_count} members (${t.finished} done onboarding, ${t.pending_onboarding} pending)`
    ).join("\n"),
  ];
  await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" });
});

/* /export — CSV of all members. */
bot.command("export", async (ctx) => {
  if (!(await requireAdmin(ctx))) {
    await ctx.reply("Admins only.");
    return;
  }
  if (ctx.chat.type !== "private") {
    await ctx.reply("Use /export in a private chat with me.");
    return;
  }
  const csv = await exportMembersCSV();
  await ctx.replyWithDocument(
    { filename: "buzzchat_members.csv", source: Buffer.from(csv) },
    { caption: "BuzzChat Labs member export" }
  );
  await auditLog(ctx.member?.id ?? null, "export_members", "members", "all");
});

bot.command("admins", async (ctx) => {
  if (!(await requireAdmin(ctx))) {
    await ctx.reply("Admins only.");
    return;
  }
  const rows = await sql.query(
    `SELECT telegram_id, display_name, first_name, username, is_admin FROM members WHERE is_admin = TRUE AND deleted_at IS NULL ORDER BY display_name`
  );
  const envAdmins = adminIds();
  const lines = ["*Admins*", ""];
  const seen = new Set();
  for (const a of envAdmins) {
    lines.push(`• ${a} (env)`);
    seen.add(String(a));
  }
  for (const r of rows) {
    if (seen.has(String(r.telegram_id))) continue;
    lines.push(`• ${r.display_name || r.first_name || r.telegram_id} (@${r.username || "—"}) — ${r.telegram_id}`);
  }
  if (lines.length === 2) lines.push("No DB admins yet.");
  await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" });
});

async function setAdmin(ctx, target, makeAdmin) {
  await updateMember(target.id, { is_admin: makeAdmin });
  await setAdminMenu(target.telegram_id, makeAdmin);
  await auditLog(
    ctx.member?.id ?? null,
    makeAdmin ? "add_admin" : "remove_admin",
    "member",
    String(target.id)
  );
  const name = target.display_name || target.first_name;
  await ctx.reply(
    makeAdmin ? `${name} is now an admin.` : `${name} is no longer an admin.`
  );
  if (!makeAdmin) return;
  try {
    await ctx.api.sendMessage(
      String(target.telegram_id),
      "You're now a BuzzChat Labs admin. Send /help to see the admin commands."
    );
  } catch (_) {} // they may have blocked the bot
}

bot.command("addadmin", async (ctx) => {
  if (!(await requireAdmin(ctx))) {
    await ctx.reply("Admins only.");
    return;
  }
  const parts = (ctx.match ? ctx.match.trim() : "").split(/\s+/);
  if (!parts[0]) {
    await ctx.reply("Usage: /addadmin <telegram_id or @username>");
    return;
  }
  const target = await resolveMember(parts[0].replace("@", ""));
  if (!target) {
    await ctx.reply("Member not found.");
    return;
  }
  await setAdmin(ctx, target, true);
});

bot.command("removeadmin", async (ctx) => {
  if (!(await requireAdmin(ctx))) {
    await ctx.reply("Admins only.");
    return;
  }
  const parts = (ctx.match ? ctx.match.trim() : "").split(/\s+/);
  if (!parts[0]) {
    await ctx.reply("Usage: /removeadmin <telegram_id or @username>");
    return;
  }
  const target = await resolveMember(parts[0].replace("@", ""));
  if (!target) {
    await ctx.reply("Member not found.");
    return;
  }
  await setAdmin(ctx, target, false);
});

/* Action buttons from /who: move to team, set lead, close. */
bot.callbackQuery(/^action:(move|setlead|close|admin|unadmin|unteam):(\d+):?(\d*)$/, async (ctx) => {
  if (!(await requireAdmin(ctx))) {
    await answerCbQuerySafe(ctx, "Admins only.");
    return;
  }
  const [, act, memberIdStr, teamIdStr] = ctx.match;
  const memberId = parseInt(memberIdStr, 10);
  const teamId = teamIdStr ? parseInt(teamIdStr, 10) : null;
  const member = await getMemberById(memberId);
  if (!member) {
    await answerCbQuerySafe(ctx, "Member not found.");
    return;
  }
  await answerCbQuerySafe(ctx);
  try {
    if (act === "close") {
      await ctx.editMessageText("Action cancelled.");
      return;
    }
    const team = teamId ? await getTeamById(teamId) : null;
    if (!team && (act === "move" || act === "setlead")) {
      await ctx.reply("Team not found.");
      return;
    }
    if (act === "move") {
      await moveMember(memberId, team.id);
      await updateMember(memberId, { team_id: team.id });
      await auditLog(
        ctx.member?.id ?? null,
        "move_member",
        "member",
        String(memberId),
        { from_team: member.team_id, to_team: team.id }
      );
      await ctx.reply(
        `Moved ${member.display_name || member.first_name} to ${team.name}.`
      );
    } else if (act === "setlead") {
      if (member.team_id !== team.id) await moveMember(memberId, team.id);
      await setRole(memberId, "lead", team.id);
      await auditLog(
        ctx.member?.id ?? null,
        "set_lead",
        "member",
        String(memberId),
        { team_id: team.id }
      );
      await ctx.reply(
        `${member.display_name || member.first_name} is now in ${team.name} as its lead.`
      );
    } else if (act === "unteam") {
      await removeFromTeam(memberId);
      await auditLog(ctx.member?.id ?? null, "remove_from_team", "member", String(memberId), {
        from_team: member.team_id,
      });
      await ctx.reply(`${member.display_name || member.first_name} is no longer in a team.`);
    } else if (act === "admin" || act === "unadmin") {
      await setAdmin(ctx, member, act === "admin");
    }
  } catch (err) {
    console.error("action callback error:", err);
    await ctx.reply("Something went wrong.");
  }
});

bot.command("cancel", async (ctx) => {
  if (ctx.chat.type !== "private") return;
  pendingEdit.delete(ctx.from.id);
  await ctx.reply("Edit cancelled.");
});

// ---------- Onboarding: free-text input ----------

bot.on("message:text", async (ctx) => {
  if (ctx.chat.type !== "private") return;
  const member = ctx.member;
  if (!member) return;

  // Pending profile edit (takes priority; only set after onboarding).
  const editing = pendingEdit.get(member.telegram_id);
  if (editing) {
    pendingEdit.delete(member.telegram_id);
    let field = editing;
    if (field === "interests") {
      await updateMember(member.id, {
        interests: textArray(ctx.msg.text),
      });
    } else if (field === "wants") {
      await updateMember(member.id, {
        wants: textArray(ctx.msg.text),
      });
    } else {
      const column = { name: "display_name", location: "country" }[field] || field;
      await updateMember(member.id, { [column]: ctx.msg.text.trim() });
    }
    await ctx.reply("Saved.");
    return;
  }

  if (member.onboard_step >= STEP_FINISHED) return; // no-op for finished members

  const step = member.onboard_step;
  const text = ctx.msg.text.trim();

  // Free-text "Other…" entries during multi-select steps.
  const draft = draftOf(member);
  if (draft._awaiting === "interests") {
    delete draft._awaiting;
    draft.interests = draft.interests || [];
    draft.interests.push(text);
    await saveDraft(member.id, draft);
    await ctx.reply(`Added "${text}" to your interests.`);
    await showStep(ctx, member, STEP_INTERESTS);
    return;
  }
  if (draft._awaiting === "wants") {
    delete draft._awaiting;
    draft.wants = draft.wants || [];
    draft.wants.push(text);
    await saveDraft(member.id, draft);
    await ctx.reply(`Added "${text}" to what you're looking for.`);
    await showStep(ctx, member, STEP_WANTS);
    return;
  }

  if (step === STEP_NAME || step === STEP_BIO || step === STEP_LOCATION) {
    if (text.toLowerCase() === "skip") {
      // keep step, advance
    } else {
      const draft = draftOf(member);
      if (step === STEP_NAME) draft.name = text;
      if (step === STEP_BIO) draft.bio = text;
      if (step === STEP_LOCATION) draft.location = text;
      await saveDraft(member.id, draft);
    }
    await updateMember(member.id, {
      onboard_step: step + 1,
    });
    return await showStep(ctx, member, step + 1);
  }

  await ctx.reply("Use the buttons to continue your introduction, or type /start to see the menu.");
});

/* Split a comma- or newline-separated message into clean options. */
function textArray(text) {
  return text.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);
}

// ---------- Callbacks ----------

bot.callbackQuery("onboard:skip", async (ctx) => {
  const member = ctx.member;
  if (!member || member.onboard_step >= STEP_FINISHED) {
    await answerCbQuerySafe(ctx,);
    return;
  }
  await answerCbQuerySafe(ctx,);
  try {
    await updateMember(member.id, { onboard_step: member.onboard_step + 1 });
    await showStep(ctx, member, member.onboard_step + 1);
  } catch (err) {
    console.error("onboard:skip error:", err);
    await ctx.reply("Something went wrong. Try /start again.");
  }
});

bot.callbackQuery("onboard:back", async (ctx) => {
  const member = ctx.member;
  if (!member || member.onboard_step >= STEP_FINISHED) {
    await answerCbQuerySafe(ctx,);
    return;
  }
  await answerCbQuerySafe(ctx,);
  try {
    const newStep = Math.max(0, member.onboard_step - 1);
    await updateMember(member.id, { onboard_step: newStep });
    await showStep(ctx, member, newStep);
  } catch (err) {
    console.error("onboard:back error:", err);
    await ctx.reply("Something went wrong. Try /start again.");
  }
});

bot.callbackQuery("onboard:next", async (ctx) => {
  const member = ctx.member;
  if (!member || member.onboard_step >= STEP_FINISHED) {
    await answerCbQuerySafe(ctx,);
    return;
  }
  await answerCbQuerySafe(ctx,);
  try {
    await updateMember(member.id, { onboard_step: STEP_CONSENT });
    await showStep(ctx, member, STEP_CONSENT);
  } catch (err) {
    console.error("onboard:next error:", err);
    await ctx.reply("Something went wrong. Try /start again.");
  }
});

bot.callbackQuery(/^int:(.+)$/, async (ctx) => {
  const member = ctx.member;
  if (!member || member.onboard_step !== STEP_INTERESTS) {
    await answerCbQuerySafe(ctx,);
    return;
  }
  await answerCbQuerySafe(ctx,);
  try {
    const raw = ctx.match[1];
    const draft = draftOf(member);
    draft.interests = draft.interests || [];
    if (raw === "done") {
      await saveDraft(member.id, draft);
      await updateMember(member.id, { onboard_step: STEP_WANTS });
      await showStep(ctx, member, STEP_WANTS);
      return;
    }
    if (raw === "other") {
      // signal free text: set a marker in draft so next text goes to interests
      draft._awaiting = "interests";
      await saveDraft(member.id, draft);
      await ctx.reply("Send me the skill as a message.");
      return;
    }
    const key = raw;
    const idx = draft.interests.indexOf(key);
    if (idx === -1) draft.interests.push(key);
    else draft.interests.splice(idx, 1);
    await saveDraft(member.id, draft);
    // re-render current step
    await showStep(ctx, member, STEP_INTERESTS);
  } catch (err) {
    console.error("int: error:", err);
    await ctx.reply("Something went wrong. Try /start again.");
  }
});

bot.callbackQuery(/^want:(.+)$/, async (ctx) => {
  const member = ctx.member;
  if (!member || member.onboard_step !== STEP_WANTS) {
    await answerCbQuerySafe(ctx,);
    return;
  }
  await answerCbQuerySafe(ctx,);
  try {
    const raw = ctx.match[1];
    const draft = draftOf(member);
    draft.wants = draft.wants || [];
    if (raw === "done") {
      await saveDraft(member.id, draft);
      await updateMember(member.id, { onboard_step: STEP_LOCATION });
      await showStep(ctx, member, STEP_LOCATION);
      return;
    }
    if (raw === "other") {
      draft._awaiting = "wants";
      await saveDraft(member.id, draft);
      await ctx.reply("Send me what you're looking for as a message.");
      return;
    }
    const key = raw;
    const idx = draft.wants.indexOf(key);
    if (idx === -1) draft.wants.push(key);
    else draft.wants.splice(idx, 1);
    await saveDraft(member.id, draft);
    await showStep(ctx, member, STEP_WANTS);
  } catch (err) {
    console.error("want: error:", err);
    await ctx.reply("Something went wrong. Try /start again.");
  }
});

bot.callbackQuery("consent:yes", async (ctx) => {
  const member = ctx.member;
  if (!member) {
    await answerCbQuerySafe(ctx,);
    return;
  }
  await answerCbQuerySafe(ctx,"Thanks!");
  try {
    const draft = draftOf(member);
    draft.consent = true;
    await saveDraft(member.id, draft);
    await finishOnboarding(ctx, member);
  } catch (err) {
    console.error("consent:yes error:", err);
    await ctx.reply("Something went wrong. Try /start again.");
  }
});

bot.callbackQuery("consent:no", async (ctx) => {
  const member = ctx.member;
  if (!member) {
    await answerCbQuerySafe(ctx,);
    return;
  }
  await answerCbQuerySafe(ctx,"No problem.");
  try {
    const draft = draftOf(member);
    draft.consent = false;
    await saveDraft(member.id, draft);
    await finishOnboarding(ctx, member);
  } catch (err) {
    console.error("consent:no error:", err);
    await ctx.reply("Something went wrong. Try /start again.");
  }
});

bot.callbackQuery(/^gender:(.+)$/, async (ctx) => {
  const member = ctx.member;
  if (!member) {
    await answerCbQuerySafe(ctx,);
    return;
  }
  await answerCbQuerySafe(ctx,);
  try {
    const gender = ctx.match[1];
    const value = gender === "prefer_not_to_say" ? null : gender;
    if (member.onboard_step >= STEP_FINISHED) {
      await updateMember(member.id, { gender: value });
      try {
        await ctx.editMessageText(
          `Gender updated. ${value || "—"}`,
          { reply_markup: InlineKeyboard.from([[{ text: "Back to profile", callback_data: "menu:profile" }]]) }
        );
      } catch (e) {
        await ctx.reply(`Gender updated to ${value || "—"}.`);
      }
      return;
    }
    const draft = draftOf(member);
    draft.gender = value;
    await saveDraft(member.id, draft);
    await updateMember(member.id, { onboard_step: STEP_TEAM });
    await showStep(ctx, member, STEP_TEAM);
  } catch (err) {
    console.error("gender: error:", err);
    await ctx.reply("Something went wrong. Try /start again.");
  }
});

// Move to another team (admin)
bot.callbackQuery(/^moveto:(\d+)$/, async (ctx) => {
  const member = ctx.member;
  if (!member) {
    await answerCbQuerySafe(ctx,);
    return;
  }
  if (!(await isAdminMember(member.telegram_id))) {
    await answerCbQuerySafe(ctx,"Admins only.");
    return;
  }
  await answerCbQuerySafe(ctx,"Moved.");
  try {
    const teamId = parseInt(ctx.match[1], 10);
    await moveMember(member.id, teamId);
    await showTeamStep(ctx, await getMemberById(member.id));
  } catch (err) {
    console.error("moveto error:", err);
    await ctx.reply("Something went wrong moving teams.");
  }
});

// ---------- Menu callbacks ----------

bot.callbackQuery("menu:profile", async (ctx) => {
  const member = ctx.member;
  if (!member || member.onboard_step < STEP_FINISHED) {
    await answerCbQuerySafe(ctx,"Finish onboarding first.");
    return;
  }
  await answerCbQuerySafe(ctx,);
  try {
    const hidden = member.hidden_fields || [];
    const lines = [
      `*Profile:* ${member.display_name || member.first_name || "Member"}`,
      `Username: ${member.username || "—"}`,
      hidden.includes("bio") ? "" : `Bio: ${member.bio || "—"}`,
      hidden.includes("interests")
        ? ""
        : `Interests: ${(member.interests || []).join(", ") || "—"}`,
      hidden.includes("wants")
        ? ""
        : `Looking for: ${(member.wants || []).join(", ") || "—"}`,
      hidden.includes("location")
        ? ""
        : `Location: ${member.country || "—"}`,
      hidden.includes("gender")
        ? ""
        : `Gender: ${member.gender || "—"}`,
      `Team: ${member.team_id ? "assigned" : "none yet"}`,
    ];
    const keyboard = InlineKeyboard.from([
      [
        { text: "Edit name", callback_data: "edit:name" },
        { text: "Edit bio", callback_data: "edit:bio" },
      ],
      [
        { text: "Edit interests", callback_data: "edit:interests" },
        { text: "Edit wants", callback_data: "edit:wants" },
      ],
      [
        { text: "Edit location", callback_data: "edit:location" },
        { text: "Edit gender", callback_data: "edit:gender" },
      ],
      [
        { text: "Hide/show fields", callback_data: "edit:hide" },
      ],
      [{ text: "Delete my profile (/deleteme)", callback_data: "profile:delete" }],
      [{ text: "Main menu", callback_data: "menu:main" }],
    ]);
    await ctx.editMessageText(lines.filter(Boolean).join("\n"), {
      reply_markup: keyboard,
    });
  } catch (err) {
    console.error("menu:profile error:", err);
    await ctx.reply("Something went wrong loading your profile.");
  }
});

bot.callbackQuery("menu:team", async (ctx) => {
  const member = ctx.member;
  if (!member || member.onboard_step < STEP_FINISHED) {
    await answerCbQuerySafe(ctx,"Finish onboarding first.");
    return;
  }
  await answerCbQuerySafe(ctx,);
  try {
    await showTeamStep(ctx, member);
  } catch (err) {
    console.error("menu:team error:", err);
    await ctx.reply("Something went wrong loading your team.");
  }
});

bot.callbackQuery("menu:handbook", async (ctx) => {
  await answerCbQuerySafe(ctx,);
  const rows = sectionList().map((s) => [
    { text: s.title, callback_data: `hb:${s.id}` },
  ]);
  await ctx.reply(
    "*BuzzChat Labs Handbook* — pick a section:",
    { parse_mode: "Markdown", reply_markup: InlineKeyboard.from(rows) }
  );
});

bot.callbackQuery("menu:next", async (ctx) => {
  await answerCbQuerySafe(ctx,);
  const event = await getNextEvent();
  if (!event) {
    await ctx.reply(
      "No upcoming event scheduled yet. Build Weekends run the last weekend of every month (Friday–Sunday)."
    );
    return;
  }
  await ctx.reply(
    `*Next event: ${event.title}*\n${event.description || ""}${
      event.theme ? `\nTheme: ${event.theme}` : ""
    }\nDeadline: ${new Date(event.deadline).toLocaleString()}`,
    { parse_mode: "Markdown" }
  );
});

bot.callbackQuery("menu:find", async (ctx) => {
  await answerCbQuerySafe(ctx,);
  await ctx.reply("Search members by name, bio or interests:\n/find <query>");
});

bot.callbackQuery("menu:help", async (ctx) => {
  await answerCbQuerySafe(ctx,);
  await ctx.reply("Use /help for the full command list.");
});

bot.callbackQuery("menu:main", async (ctx) => {
  await answerCbQuerySafe(ctx,);
  await ctx.reply("Main menu:", { reply_markup: mainMenuKeyboard() });
});

bot.callbackQuery(/^hb:(.+)$/, async (ctx) => {
  await answerCbQuerySafe(ctx,);
  try {
    const section = getSection(ctx.match[1]);
    if (!section) return;
    for (const chunk of chunkText(section.content)) {
      await ctx.reply(`*${section.title}*\n\n${chunk}`);
    }
  } catch (err) {
    console.error("hb: error:", err);
    await ctx.reply("Something went wrong loading that section.");
  }
});

bot.callbackQuery(/^faq:(\d+)$/, async (ctx) => {
  await answerCbQuerySafe(ctx,);
  try {
    const entry = handbook.faq[parseInt(ctx.match[1], 10)];
    if (!entry) return;
    await ctx.reply(`*Q: ${entry.q}*\n\n${entry.a}`);
  } catch (err) {
    console.error("faq: error:", err);
    await ctx.reply("Something went wrong loading that answer.");
  }
});

// ---------- Profile edit flow ----------

bot.callbackQuery(/^edit:(.+)$/, async (ctx) => {
  const member = ctx.member;
  if (!member || member.onboard_step < STEP_FINISHED) {
    await answerCbQuerySafe(ctx,"Finish onboarding first.");
    return;
  }
  const field = ctx.match[1];
  if (field === "hide") {
    const hidden = member.hidden_fields || [];
    const fields = [
      ["bio", "Bio"],
      ["interests", "Interests"],
      ["wants", "Looking for"],
      ["location", "Location"],
      ["gender", "Gender"],
    ];
    const rows = fields.map(([key, label]) => [
      {
        text: (hidden.includes(key) ? "👁️‍🗨️ " : "🙈 ") + label,
        callback_data: `hide:${key}`,
      },
    ]);
    rows.push([{ text: "Back", callback_data: "menu:profile" }]);
    await ctx.editMessageText("Tap a field to hide or show it on your profile:", {
      reply_markup: InlineKeyboard.from(rows),
    });
    await answerCbQuerySafe(ctx,);
    return;
  }
  if (field === "gender") {
    await ctx.editMessageText("Choose your gender:", {
      reply_markup: InlineKeyboard.from([
        [
          { text: "Woman", callback_data: "gender:woman" },
          { text: "Man", callback_data: "gender:man" },
          { text: "Non-binary", callback_data: "gender:non_binary" },
        ],
        [
          { text: "Prefer not to say", callback_data: "gender:prefer_not_to_say" },
          { text: "Back", callback_data: "menu:profile" },
        ],
      ]),
    });
    await answerCbQuerySafe(ctx,);
    return;
  }
  pendingEdit.set(member.telegram_id, field);
  await answerCbQuerySafe(ctx,`Send me the new ${field}.`);
  await ctx.reply(`Send me the new ${field} (or /cancel to abort).`);
});

bot.callbackQuery(/^hide:(.+)$/, async (ctx) => {
  const member = ctx.member;
  if (!member) {
    await answerCbQuerySafe(ctx,);
    return;
  }
  await answerCbQuerySafe(ctx,"Updated.");
  try {
    const field = ctx.match[1];
    const hidden = member.hidden_fields || [];
    if (hidden.includes(field)) {
      hidden.splice(hidden.indexOf(field), 1);
    } else {
      hidden.push(field);
    }
    await updateMember(member.id, { hidden_fields: hidden });
    // re-render hide menu with fresh data
    const fresh = await getMemberById(member.id);
    const hh = fresh ? fresh.hidden_fields : hidden;
    const fields = [
      ["bio", "Bio"],
      ["interests", "Interests"],
      ["wants", "Looking for"],
      ["location", "Location"],
      ["gender", "Gender"],
    ];
    const rows = fields.map(([key, label]) => [
      {
        text: (hh.includes(key) ? "👁️‍🗨️ " : "🙈 ") + label,
        callback_data: `hide:${key}`,
      },
    ]);
    rows.push([{ text: "Back", callback_data: "menu:profile" }]);
    await ctx.editMessageText(
      "Tap a field to hide or show it on your profile:",
      { reply_markup: InlineKeyboard.from(rows) }
    );
  } catch (err) {
    console.error("hide: error:", err);
    await ctx.reply("Something went wrong updating visibility.");
  }
});

bot.callbackQuery("profile:delete", async (ctx) => {
  const member = ctx.member;
  if (!member) return;
  await ctx.reply(
    "This will erase your profile and team assignment. It cannot be undone. Continue?",
    {
      reply_markup: InlineKeyboard.from([
        [
          { text: "Yes, delete everything", callback_data: "confirm:delete" },
          { text: "Cancel", callback_data: "cancel:delete" },
        ],
      ]),
    }
  );
  await answerCbQuerySafe(ctx,);
});

bot.callbackQuery("confirm:delete", async (ctx) => {
  const member = ctx.member;
  if (!member) return;
  await deleteMember(member.id);
  await answerCbQuerySafe(ctx,"Deleted.");
  try {
    await ctx.editMessageText("Your profile has been deleted.");
  } catch (_) {}
  await auditLog(member.id, "member_delete", "member", String(member.id));
});

bot.callbackQuery("cancel:delete", async (ctx) => {
  await answerCbQuerySafe(ctx,"Cancelled.");
});

// ---------- Group integration ----------

// Welcome new members with an "Introduce yourself" deep link.
bot.on("message:new_chat_members", async (ctx) => {
  if (!GROUP_CHAT_ID_NUMBER || ctx.chat.id !== GROUP_CHAT_ID_NUMBER) return;
  const newUsers = ctx.msg.new_chat_members.filter(
    (u) => !u.is_bot
  );
  if (!newUsers.length) return;
  const names = newUsers.map((u) => u.first_name).join(", ");
  await ctx.reply(
    `Welcome ${names} to BuzzChat Labs! 👋\nTap below to set up your profile in a private chat with me.`,
    {
      reply_markup: InlineKeyboard.from([
        [
          {
            text: "Introduce yourself",
            url: `https://t.me/${BOT_USERNAME}?start=join`,
          },
        ],
      ]),
      message_thread_id: ctx.msg.message_thread_id,
    }
  );
});

// When the bot is added to a group, say hello.
bot.on("my_chat_member", async (ctx) => {
  const { chat, new_chat_member } = ctx.update.my_chat_member;
  if (new_chat_member.status === "member" || new_chat_member.status === "administrator") {
    await ctx.reply(
      "Hi! I'm the BuzzChat Labs assistant. 👋\n\nI help members set up their profiles, find teammates, and stay connected. Each member should start me in a private chat to introduce themselves and join a team.\n\nOrganisers: use /myid privately to get this group's chat and topic IDs, then add them to the bot's environment variables."
    );
  }
});

// Detect which topic a group message was posted in and map it to a team.
// (TEAM_TOPIC_IDS in .env maps topic ids to team names.)
bot.on("message", async (ctx) => {
  if (ctx.chat.type === "private") return;
  if (!ctx.msg.message_thread_id) return;
  const team = teamForTopic(ctx.msg.message_thread_id);
  if (team) {
    console.log(
      `Message in topic ${ctx.msg.message_thread_id} -> ${team}`
    );
  }
});

// ---------- Startup ----------

/* Telegram sends this back with each webhook call, so forged requests can be
   rejected. Derived from the token so there is no extra variable to set. */
function webhookSecret() {
  return createHash("sha256").update(process.env.BOT_TOKEN || "").digest("hex");
}

async function main() {
  if (!process.env.BOT_TOKEN) {
    console.error("FATAL: BOT_TOKEN is not set");
    process.exit(1);
  }

  await bot.api.setMyCommands(COMMANDS.filter((c) => !c.description.startsWith("Admin:")));

  const webhookUrl = process.env.WEBHOOK_URL;
  if (webhookUrl) {
    await bot.api.setWebhook(webhookUrl, { secret_token: webhookSecret() });
    console.log("Webhook set to", webhookUrl);
  }

  for (const id of await adminRecipients()) await setAdminMenu(id, true);
}

/* Admin commands appear only in the menu of admins. */
async function setAdminMenu(telegramId, on) {
  const scope = { type: "chat", chat_id: Number(telegramId) };
  try {
    if (on) await bot.api.setMyCommands(COMMANDS, { scope });
    else await bot.api.deleteMyCommands({ scope });
  } catch (err) {
    console.warn(`command menu for ${telegramId}:`, err.message); // e.g. they have not started the bot
  }
}

const COMMANDS = [
  { command: "start", description: "Open the main menu / resume onboarding" },
  { command: "help", description: "Command list" },
  { command: "myid", description: "Show your chat / topic ids" },
  { command: "profile", description: "View and edit your profile" },
  { command: "team", description: "Your team and leads" },
  { command: "handbook", description: "Handbook sections" },
  { command: "rules", description: "Group rules" },
  { command: "faq", description: "Search the FAQ" },
  { command: "next", description: "Next event" },
  { command: "submit", description: "How to submit an entry" },
  { command: "find", description: "Find members" },
  { command: "deleteme", description: "Delete your profile" },
  { command: "tip", description: "Admin: write a daily tip" },
  { command: "tips", description: "Admin: tips waiting" },
  { command: "today", description: "Admin: today's tip count" },
  { command: "links", description: "Admin: link ideas" },
  { command: "status", description: "Admin: bot status" },
  { command: "who", description: "Admin: look up a member" },
  { command: "viewteam", description: "Admin: view a team (1-5)" },
  { command: "unassigned", description: "Admin: members with no team" },
  { command: "move", description: "Admin: move member to a team" },
  { command: "setlead", description: "Admin: set a team lead" },
  { command: "addteam", description: "Admin: create a new team" },
  { command: "broadcast", description: "Admin: broadcast to team/all" },
  { command: "stats", description: "Admin: community stats" },
  { command: "export", description: "Admin: export members CSV" },
  { command: "addadmin", description: "Admin: make someone an admin" },
  { command: "removeadmin", description: "Admin: remove an admin" },
  { command: "admins", description: "Admin: list admins" },
];

module.exports = {
  bot,
  main,
  handleBotError,
  webhookSecret,
  tips,
  tipStore,
  draftOf,
  toggleSelection,
};
