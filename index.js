"use strict";

// Entry point for the BuzzChat Labs assistant.
// Two modes:
//   * WEBHOOK_URL set: Express webhook (Render production).
//   * Otherwise: long-polling (local development).
require("dotenv").config();              // your .env
require("dotenv").config({ path: ".env.local" }); // Neon DB URL (won't override .env)

const { randomBytes } = require("node:crypto");
const express = require("express");
const session = require("express-session");
const { bot, main, handleBotError, webhookSecret, tips, tipStore } = require("./src/bot");
const { tipRoutes } = require("./src/tips/web");
const {
  getMembersForAdmin,
  getUnassigned,
  getStats,
  exportMembersCSV,
  getAuditLog,
} = require("./src/db");

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Simple session-based auth for the admin dashboard.
app.use(
  session({
    secret: process.env.SESSION_SECRET || randomBytes(32).toString("hex"),
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 8 * 60 * 60 * 1000 }, // 8 hours
  })
);

function requireAuth(req, res, next) {
  if (req.session.isAdmin) return next();
  res.redirect("/admin/login");
}

const PORT = parseInt(process.env.PORT || "10000", 10);

// ---------- Manual webhook handler ----------
app.post("/", (req, res) => {
  if (req.get("X-Telegram-Bot-Api-Secret-Token") !== webhookSecret()) {
    return res.sendStatus(401);
  }
  // Acknowledge first: a slow or failing update must not be re-sent by
  // Telegram over and over, holding up everything queued behind it.
  res.sendStatus(200);
  bot.handleUpdate(req.body).catch(handleBotError);
});

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "buzzchat-labs-assistant" });
});

tipRoutes(app, tipStore);

// ---------- Admin dashboard ----------

// Login page
app.get("/admin/login", (_req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html>
    <head><meta charset="utf-8"><title>BuzzChat Labs Admin — Login</title>
    <style>body{font-family:sans-serif;max-width:400px;margin:60px auto;padding:0 16px}
    input{width:100%;padding:10px;margin:8px 0;border:1px solid #ccc;border-radius:6px}
    button{width:100%;padding:10px;background:#0a74da;color:#fff;border:none;border-radius:6px;cursor:pointer}
    button:hover{background:#085bb2}.err{color:#c00;margin:8px 0}
    </style></head>
    <body>
    <h2>BuzzChat Labs Admin</h2>
    <form method="POST" action="/admin/login">
      <label>Admin password</label>
      <input name="password" type="password" required>
      <button type="submit">Sign in</button>
    </form>
    <p>Set ADMIN_PASSWORD in your Render environment variables.</p>
    </body></html>
  `);
});

// Login handler
app.post("/admin/login", (req, res) => {
  const password = req.body.password;
  if (password && password === process.env.ADMIN_PASSWORD) {
    req.session.isAdmin = true;
    res.redirect("/admin");
  } else {
    res.status(401).send(`
      <!DOCTYPE html>
      <html><head><meta charset="utf-8"><title>Login failed</title>
      <style>body{font-family:sans-serif;max-width:400px;margin:60px auto;padding:0 16px}
      a{color:#0a74da}</style></head>
      <body>
      <h2>Login failed</h2>
      <p>Incorrect admin password.</p>
      <a href="/admin/login">Try again</a>
      </body></html>
    `);
  }
});

// Logout
app.get("/admin/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/admin/login"));
});

// Dashboard home
app.get("/admin", requireAuth, async (_req, res) => {
  const stats = await getStats();
  const unassigned = await getUnassigned();
  res.send(`
    <!DOCTYPE html>
    <html><head><meta charset="utf-8"><title>BuzzChat Labs Admin</title>
    <style>
    body{font-family:sans-serif;margin:0;background:#f5f7fa}
    header{background:#0a74da;color:#fff;padding:12px 24px;display:flex;justify-content:space-between;align-items:center}
    nav a{color:#fff;margin-left:16px;text-decoration:none}
    nav a:hover{text-decoration:underline}
    main{padding:24px}
    h1{margin-top:0}
    table{border-collapse:collapse;width:100%;margin-top:16px;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.1)}
    th,td{border:1px solid #e2e8f0;padding:10px;text-align:left;font-size:14px}
    th{background:#f1f5f9;text-transform:uppercase;font-size:12px;letter-spacing:0.5px}
    tr:nth-child(even){background:#fafbfc}
    .badge{display:inline-block;padding:2px 8px;border-radius:10px;font-size:12px;background:#e2e8f0}
    .ok{background:#dcfce7;color:#166534}.warn{background:#fef3c7;color:#92400e}
    .card{background:#fff;border-radius:8px;padding:16px;margin-bottom:16px;box-shadow:0 1px 3px rgba(0,0,0,0.1)}
    .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:16px}
    .stat{font-size:32px;font-weight:700;color:#0a74da}.statlabel{font-size:13px;color:#64748b;margin-top:4px}
    input[type=search]{width:100%;padding:10px;border:1px solid #ccc;border-radius:6px;margin-bottom:16px}
    .btn{padding:6px 12px;background:#0a74da;color:#fff;border:none;border-radius:6px;cursor:pointer;text-decoration:none;font-size:14px}
    .btn:hover{background:#085bb2}.btn-sm{padding:4px 8px;font-size:12px}
    .muted{color:#64748b}
    </style></head>
    <body>
    <header>
      <div><strong>BuzzChat Labs Admin</strong></div>
      <nav><a href="/admin/export">Export CSV</a> <a href="/admin/logout">Sign out</a></nav>
    </header>
    <main>
      <h1>Dashboard</h1>
      <div class="grid">
        <div class="card"><div class="stat">${stats.teams.reduce((a,t)=>a+Number(t.member_count),0)}</div><div class="statlabel">Total members</div></div>
        <div class="card"><div class="stat">${stats.new_this_week}</div><div class="statlabel">New this week</div></div>
        <div class="card"><div class="stat badge ${stats.unassigned?'warn':'ok'}">${stats.unassigned}</div><div class="statlabel">Unassigned</div></div>
        <div class="card"><div class="stat">${stats.teams.length}</div><div class="statlabel">Teams</div></div>
      </div>

      <h2 style="margin-top:24px">Teams</h2>
      <table>
        <thead><tr><th>Team</th><th>Members</th><th>Done onboarding</th><th>Pending onboarding</th><th>Leads</th></tr></thead>
        <tbody>
        ${stats.teams.map(t => `
          <tr>
            <td><strong>${escapeHtml(t.name)}</strong></td>
            <td>${t.member_count}</td>
            <td>${t.finished}</td>
            <td>${t.pending_onboarding}</td>
            <td><span class="badge muted">set via /setlead</span></td>
          </tr>
        `).join("")}
        </tbody>
      </table>

      <h2 style="margin-top:24px">Unassigned members</h2>
      ${unassigned.length ? `
      <table>
        <thead><tr><th>Name</th><th>Username</th><th>Onboarding</th><th>Joined</th></tr></thead>
        <tbody>
        ${unassigned.map(m => `
          <tr>
            <td>${escapeHtml(m.display_name || m.first_name || "Member")}</td>
            <td>${escapeHtml(m.username || "—")}</td>
            <td>${m.onboard_step >= 7 ? "done" : "in progress"}</td>
            <td>${new Date(m.created_at).toLocaleDateString()}</td>
          </tr>
        `).join("")}
        </tbody>
      </table>` : `<p>No unassigned members.</p>`}

      <p class="muted">Use /who, /move, /setlead, /broadcast in Telegram for member actions.</p>
    </main>
    </body></html>
  `);
});

// Members table with search
app.get("/admin/members", requireAuth, async (req, res) => {
  const search = req.query.q || "";
  let members;
  if (search) {
    members = await getMembersForAdmin(null);
    members = members.filter((m) =>
      [m.display_name, m.username, m.first_name, m.last_name, m.bio, m.team_name]
        .join(" ")
        .toLowerCase()
        .includes(search.toLowerCase())
    );
  } else {
    members = await getMembersForAdmin(null);
  }
  res.send(`
    <!DOCTYPE html>
    <html><head><meta charset="utf-8"><title>Members — BuzzChat Labs Admin</title>
    <style>
    body{font-family:sans-serif;margin:0;background:#f5f7fa}
    header{background:#0a74da;color:#fff;padding:12px 24px;display:flex;justify-content:space-between;align-items:center}
    nav a{color:#fff;margin-left:16px;text-decoration:none}
    main{padding:24px}
    table{border-collapse:collapse;width:100%;margin-top:16px;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.1)}
    th,td{border:1px solid #e2e8f0;padding:10px;text-align:left;font-size:14px}
    th{background:#f1f5f9;text-transform:uppercase;font-size:12px;letter-spacing:0.5px}
    tr:nth-child(even){background:#fafbfc}
    input[type=search]{width:100%;max-width:400px;padding:10px;border:1px solid #ccc;border-radius:6px;margin-bottom:16px}
    .btn{padding:6px 12px;background:#0a74da;color:#fff;border:none;border-radius:6px;cursor:pointer;text-decoration:none;font-size:14px;margin-right:8px}
    .btn:hover{background:#085bb2}.muted{color:#64748b}
    .chip{display:inline-block;padding:2px 8px;border-radius:10px;font-size:12px;background:#e2e8f0}
    </style></head>
    <body>
    <header>
      <div><strong>BuzzChat Labs Admin — Members</strong></div>
      <nav><a href="/admin">Dashboard</a> <a href="/admin/logout">Sign out</a></nav>
    </header>
    <main>
      <input type="search" id="q" placeholder="Search name, username, bio…" value="${escapeHtml(search)}">
      <table>
        <thead><tr><th>Name</th><th>Username</th><th>Team</th><th>Roles</th><th>Onboarding</th><th>Joined</th></tr></thead>
        <tbody>
        ${members.map(m => {
          const roles = (m.roles || []).map(r => (r.team_id ? `${r.role}:T${r.team_id}` : r.role)).join(", ") || "member";
          return `
          <tr>
            <td><strong>${escapeHtml(m.display_name || m.first_name || "Member")}</strong></td>
            <td>${escapeHtml(m.username || "—")}</td>
            <td>${escapeHtml(m.team_name || "none")}</td>
            <td><span class="chip">${escapeHtml(roles)}</span></td>
            <td>${m.onboard_step >= 7 ? "done" : "in progress"}</td>
            <td>${new Date(m.created_at).toLocaleDateString()}</td>
          </tr>`;
        }).join("")}
        </tbody>
      </table>
      <p class="muted">${members.length} members. Use Telegram /who, /move, /setlead for actions.</p>
      <script>
      document.getElementById('q').oninput = () => {
        const url = new URL(window.location);
        url.searchParams.set('q', document.getElementById('q').value);
        window.location.href = url;
      };
      </script>
    </main>
    </body></html>
  `);
});

// Activity / audit log
app.get("/admin/activity", requireAuth, async (_req, res) => {
  const log = await getAuditLog(100);
  res.send(`
    <!DOCTYPE html>
    <html><head><meta charset="utf-8"><title>Activity — BuzzChat Labs Admin</title>
    <style>
    body{font-family:sans-serif;margin:0;background:#f5f7fa}
    header{background:#0a74da;color:#fff;padding:12px 24px;display:flex;justify-content:space-between;align-items:center}
    nav a{color:#fff;margin-left:16px;text-decoration:none}
    main{padding:24px}
    table{border-collapse:collapse;width:100%;margin-top:16px;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.1)}
    th,td{border:1px solid #e2e8f0;padding:10px;text-align:left;font-size:14px}
    th{background:#f1f5f9;text-transform:uppercase;font-size:12px;letter-spacing:0.5px}
    tr:nth-child(even){background:#fafbfc}
    .btn{padding:6px 12px;background:#0a74da;color:#fff;border:none;border-radius:6px;cursor:pointer;text-decoration:none;font-size:14px}
    .btn:hover{background:#085bb2}.muted{color:#64748b}
    </style></head>
    <body>
    <header>
      <div><strong>BuzzChat Labs Admin — Activity</strong></div>
      <nav><a href="/admin">Dashboard</a> <a href="/admin/logout">Sign out</a></nav>
    </header>
    <main>
      <table>
        <thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Target</th><th>Details</th></tr></thead>
        <tbody>
        ${log.map(a => {
          const details = a.details ? JSON.stringify(a.details) : "";
          return `
          <tr>
            <td>${new Date(a.created_at).toLocaleString()}</td>
            <td>${escapeHtml(a.actor_name || a.username || "—")}</td>
            <td>${escapeHtml(a.action)}</td>
            <td>${escapeHtml(a.target_type + (a.target_id ? ":" + a.target_id : ""))}</td>
            <td class="muted">${escapeHtml(details)}</td>
          </tr>`;
        }).join("")}
        </tbody>
      </table>
    </main>
    </body></html>
  `);
});

// CSV export
app.get("/admin/export", requireAuth, async (_req, res) => {
  const csv = await exportMembersCSV();
  res.setHeader("Content-Type", "text/csv");
  res.setHeader("Content-Disposition", 'attachment; filename="buzzchat_members.csv"');
  res.send(csv);
});

function escapeHtml(s) {
  if (s == null) return "";
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/* Retry: a brief network error at boot should not take the bot down. */
async function initBot(attempts = 5) {
  for (let i = 1; ; i++) {
    try {
      return await bot.init();
    } catch (err) {
      if (i >= attempts) throw err;
      console.error(`bot.init failed (attempt ${i}):`, err.message);
      await new Promise((resolve) => setTimeout(resolve, i * 2000));
    }
  }
}

/* Render's free tier sleeps after about 15 idle minutes. Pinging our own
   public URL keeps it awake. It cannot wake a service that is already down,
   so use an external uptime monitor as well. */
function keepAwake(baseUrl) {
  const url = new URL("/health", baseUrl);
  setInterval(() => {
    fetch(url).catch((err) => console.error("keep-awake failed:", err.message));
  }, 10 * 60 * 1000);
}

function startTips() {
  tips.start().catch((err) => console.error("daily tips failed to start:", err));
}

(async () => {
  await initBot(); // must finish before the first webhook update arrives

  app.listen(PORT, () => {
    console.log(`BuzzChat Labs assistant listening on port ${PORT}`);
  });

  try {
    await main(); // sets commands + webhook URL if configured
  } catch (err) {
    console.error("bot setup error:", err);
  }

  if (process.env.WEBHOOK_URL) {
    keepAwake(process.env.WEBHOOK_URL);
    startTips();
    return;
  }

  // Polling deletes the webhook, which takes the deployed bot offline.
  const { url } = await bot.api.getWebhookInfo();
  if (url && process.env.ALLOW_POLLING !== "1") {
    console.error(
      `Not polling: this bot token is serving the webhook at ${url}. Use a separate test bot token, or set ALLOW_POLLING=1 to take the bot over.`
    );
    return;
  }
  console.log("Polling mode (set WEBHOOK_URL for webhook mode)");
  startTips();
  await bot.start();
})().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
