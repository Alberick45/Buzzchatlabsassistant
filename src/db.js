"use strict";

// Database helpers for the BuzzChat Labs assistant.
// Backed by Neon Postgres via @neondatabase/serverless.
// All secrets come from environment variables (DATABASE_URL).

const { neon } = require("@neondatabase/serverless");

const sql = neon(process.env.DATABASE_URL);

// ---------- Members ----------

/* Create or update a member row from a Telegram user object.
   Returns the member row. */
async function upsertMember(user) {
  const rows = await sql.query(
    `INSERT INTO members (telegram_id, username, first_name, last_name)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (telegram_id) DO UPDATE
       SET username = EXCLUDED.username,
           first_name = EXCLUDED.first_name,
           last_name = EXCLUDED.last_name,
           -- someone returning after /deleteme starts again from scratch
           onboard_step = CASE WHEN members.deleted_at IS NULL THEN members.onboard_step ELSE 0 END,
           is_admin = CASE WHEN members.deleted_at IS NULL THEN members.is_admin ELSE FALSE END,
           deleted_at = NULL,
           updated_at = NOW()
     RETURNING *`,
    [user.id, user.username, user.first_name, user.last_name]
  );
  return rows[0];
}

/* Get a member by Telegram id. */
async function getMemberByTelegramId(telegram_id) {
  const rows = await sql.query(
    `SELECT * FROM members WHERE telegram_id = $1 AND deleted_at IS NULL`,
    [telegram_id]
  );
  return rows[0] || null;
}

/* Get a member by internal id. */
async function getMemberById(id) {
  const rows = await sql.query(
    `SELECT * FROM members WHERE id = $1 AND deleted_at IS NULL`,
    [id]
  );
  return rows[0] || null;
}

/* Update fields on a member. */
async function updateMember(id, fields) {
  const keys = Object.keys(fields);
  if (keys.length === 0) return getMemberById(id);
  const set = keys.map((k, i) => `${k} = $${i + 2}${k === "draft" ? "::jsonb" : ""}`).join(", ");
  const values = [id, ...keys.map((k) => fields[k])];
  const rows = await sql.query(
    `UPDATE members SET ${set}, updated_at = NOW() WHERE id = $1 RETURNING *`,
    values
  );
  return rows[0] || null;
}

/* Soft-delete a member (GDPR-style /deleteme). */
async function deleteMember(id) {
  await sql.query(
    `UPDATE members SET deleted_at = NOW(), display_name = NULL,
      bio = NULL, interests = '{}', skills = '{}', wants = '{}',
      country = NULL, university = NULL, team_id = NULL,
      hidden_fields = '{}', draft = '{}', updated_at = NOW()
      WHERE id = $1`,
    [id]
  );
  await sql.query(
    `UPDATE memberships SET is_active = FALSE WHERE member_id = $1`,
    [id]
  );
}

// ---------- Teams ----------

async function getTeams() {
  return sql.query(`SELECT * FROM teams ORDER BY id`);
}

async function getTeamById(id) {
  const rows = await sql.query(`SELECT * FROM teams WHERE id = $1`, [id]);
  return rows[0] || null;
}

async function getTeamByName(name) {
  const rows = await sql.query(`SELECT * FROM teams WHERE name = $1`, [name]);
  return rows[0] || null;
}

/* Count active members per team. */
async function getTeamMemberCounts() {
  return sql.query(
    `SELECT t.id, t.name, COUNT(m.id) AS member_count
     FROM teams t
     LEFT JOIN members m ON m.team_id = t.id AND m.deleted_at IS NULL
     GROUP BY t.id, t.name
     ORDER BY t.id`
  );
}

/* Assign a member to the team with the fewest members. */
async function assignToLeastFullTeam(memberId) {
  const rows = await sql.query(
    `SELECT t.id
     FROM teams t
     LEFT JOIN members m ON m.team_id = t.id AND m.deleted_at IS NULL
     GROUP BY t.id
     ORDER BY COUNT(m.id) ASC, t.id ASC
     LIMIT 1`
  );
  if (!rows[0]) return null;
  await updateMember(memberId, { team_id: rows[0].id });
  await sql.query(
    `INSERT INTO memberships (member_id, team_id) VALUES ($1, $2)`,
    [memberId, rows[0].id]
  );
  return rows[0].id;
}

/* Move a member to a team (admin action). Leading another team ends here. */
async function moveMember(memberId, teamId) {
  await sql.query(
    `DELETE FROM roles WHERE member_id = $1 AND role = 'lead' AND team_id <> $2`,
    [memberId, teamId]
  );
  await sql.query(
    `UPDATE memberships SET is_active=false WHERE member_id=$1 AND is_active=true`,
    [memberId]
  );
  await updateMember(memberId, { team_id: teamId });
  await sql.query(
    `INSERT INTO memberships (member_id, team_id) VALUES ($1, $2)`,
    [memberId, teamId]
  );
}

/* Take a member out of their team; any lead role goes with it. */
async function removeFromTeam(memberId) {
  await sql.query(
    `UPDATE memberships SET is_active=false WHERE member_id=$1 AND is_active=true`,
    [memberId]
  );
  await sql.query(`DELETE FROM roles WHERE member_id = $1 AND role = 'lead'`, [memberId]);
  await updateMember(memberId, { team_id: null });
}

// ---------- Roles / admin ----------

async function getRoles() {
  return sql.query(`SELECT * FROM roles`);
}

async function getMemberRoles(memberId) {
  return sql.query(`SELECT * FROM roles WHERE member_id = $1`, [memberId]);
}

async function setRole(memberId, role, teamId) {
  await sql.query(
    `DELETE FROM roles WHERE member_id = $1 AND role = $2`,
    [memberId, role]
  );
  await sql.query(
    `INSERT INTO roles (member_id, role, team_id) VALUES ($1, $2, $3)
     ON CONFLICT (member_id, role, team_id) DO NOTHING`,
    [memberId, role, teamId]
  );
}

async function isAdminOrLead(telegram_id) {
  const member = await getMemberByTelegramId(telegram_id);
  if (!member) return false;
  const rows = await sql.query(
    `SELECT role, team_id FROM roles WHERE member_id = $1`,
    [member.id]
  );
  return rows.some((r) => r.role === "owner" || r.role === "admin");
}

async function isLeadOf(telegram_id, teamId) {
  const member = await getMemberByTelegramId(telegram_id);
  if (!member) return false;
  const rows = await sql.query(
    `SELECT role FROM roles WHERE member_id = $1 AND team_id = $2 AND role = 'lead'`,
    [member.id, teamId]
  );
  return rows.length > 0;
}

function adminIds() {
  const raw = process.env.ADMIN_IDS || "";
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

async function auditLog(actorId, action, targetType, targetId, details = {}) {
  try {
    await sql.query(
    `INSERT INTO audit_log (actor_id, action, target_type, target_id, details)
     VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [actorId, action, targetType, targetId, JSON.stringify(details)]
    );
  } catch (err) {
    console.error("audit log failed:", err);
  }
}

// ---------- Admin helpers ----------

const ROLES_COLUMN = `(SELECT COALESCE(json_agg(json_build_object('role', r.role, 'team_id', r.team_id)), '[]')
   FROM roles r WHERE r.member_id = m.id) AS roles`;

/* Get all members with their team name and roles, optionally filtered by team. */
async function getMembersForAdmin(teamId) {
  if (teamId) {
    return sql.query(
      `SELECT m.id, m.telegram_id, m.username, m.first_name, m.last_name,
              m.display_name, m.bio, m.interests, m.wants, m.country, m.university,
              m.team_id, t.name AS team_name, m.onboard_step, m.hidden_fields,
              m.created_at, ${ROLES_COLUMN}
       FROM members m
       LEFT JOIN teams t ON t.id = m.team_id
       WHERE m.deleted_at IS NULL AND m.team_id = $1
       ORDER BY m.display_name`,
      [teamId]
    );
  }
  return sql.query(
    `SELECT m.id, m.telegram_id, m.username, m.first_name, m.last_name,
            m.display_name, m.bio, m.interests, m.wants, m.country, m.university,
            m.team_id, t.name AS team_name, m.onboard_step, m.hidden_fields,
            m.created_at, ${ROLES_COLUMN}
     FROM members m
     LEFT JOIN teams t ON t.id = m.team_id
     WHERE m.deleted_at IS NULL
     ORDER BY m.display_name`
  );
}

/* Get a single member's full details including roles. */
async function getMemberDetail(memberId) {
  const rows = await sql.query(
    `SELECT m.id, m.telegram_id, m.username, m.first_name, m.last_name,
            m.display_name, m.bio, m.interests, m.skills, m.wants, m.country,
            m.university, m.team_id, t.name AS team_name, m.onboard_step,
            m.hidden_fields, m.created_at
     FROM members m
     LEFT JOIN teams t ON t.id = m.team_id
     WHERE m.id = $1 AND m.deleted_at IS NULL`,
    [memberId]
  );
  if (!rows[0]) return null;
  const member = rows[0];
  const roleRows = await sql.query(
    `SELECT role, team_id FROM roles WHERE member_id = $1`,
    [memberId]
  );
  member.roles = roleRows.map((r) => ({ role: r.role, team_id: r.team_id }));
  return member;
}

/* Members waiting for a team. Admins don't need one, so they're left out. */
async function getUnassigned() {
  return sql.query(
    `SELECT m.id, m.telegram_id, m.username, m.first_name, m.last_name,
            m.display_name, m.bio, m.country, m.university, m.onboard_step,
            m.created_at
     FROM members m
     WHERE m.deleted_at IS NULL AND m.team_id IS NULL
       AND m.is_admin IS NOT TRUE AND m.telegram_id::text <> ALL($1::text[])
     ORDER BY m.created_at`,
    [adminIds()]
  );
}

/* Stats: members per team, new this week, not finished onboarding. */
async function getStats() {
  const counts = await sql.query(
    `SELECT t.id, t.name,
            COUNT(m.id) FILTER (WHERE m.deleted_at IS NULL) AS member_count,
            COUNT(m.id) FILTER (WHERE m.deleted_at IS NULL AND m.onboard_step >= 7) AS finished,
            COUNT(m.id) FILTER (WHERE m.deleted_at IS NULL AND m.onboard_step < 7) AS pending_onboarding
     FROM teams t
     LEFT JOIN members m ON m.team_id = t.id
     GROUP BY t.id, t.name
     ORDER BY t.id`
  );
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const newThisWeek = await sql.query(
    `SELECT COUNT(*) AS cnt FROM members
     WHERE deleted_at IS NULL AND created_at >= $1`,
    [weekAgo]
  );
  const totalUnassigned = await sql.query(
    `SELECT COUNT(*) AS cnt FROM members
     WHERE deleted_at IS NULL AND team_id IS NULL
       AND is_admin IS NOT TRUE AND telegram_id::text <> ALL($1::text[])`,
    [adminIds()]
  );
  return {
    teams: counts,
    new_this_week: parseInt(newThisWeek[0].cnt, 10),
    unassigned: parseInt(totalUnassigned[0].cnt, 10),
  };
}

/* Export members as CSV text. */
async function exportMembersCSV() {
  const rows = await sql.query(
    `SELECT m.telegram_id, m.username, m.first_name, m.last_name,
            m.display_name, m.bio, m.interests, m.wants, m.country,
            m.university, t.name AS team_name, m.onboard_step,
            m.created_at
     FROM members m
     LEFT JOIN teams t ON t.id = m.team_id
     WHERE m.deleted_at IS NULL
     ORDER BY m.created_at`
  );
  const esc = (v) => {
    if (v === null || v === undefined) return "";
    const s = String(v);
    if (s.includes(",") || s.includes('"') || s.includes("\n")) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  };
  const header = [
    "telegram_id","username","first_name","last_name","display_name","bio",
    "interests","wants","country","university","team","onboard_step","created_at",
  ];
  const lines = [header.join(",")];
  for (const r of rows) {
    lines.push([
      r.telegram_id, r.username, r.first_name, r.last_name, r.display_name,
      r.bio, Array.isArray(r.interests) ? r.interests.join(";") : r.interests,
      Array.isArray(r.wants) ? r.wants.join(";") : r.wants, r.country,
      r.university, r.team_name, r.onboard_step, r.created_at,
    ].map(esc).join(","));
  }
  return lines.join("\n");
}

/* Recent audit log entries. */
async function getAuditLog(limit = 50) {
  return sql.query(
    `SELECT a.id, a.action, a.target_type, a.target_id, a.details, a.created_at,
            m.username, m.display_name AS actor_name
     FROM audit_log a
     LEFT JOIN members m ON m.id = a.actor_id
     ORDER BY a.created_at DESC
     LIMIT $1`,
    [limit]
  );
}

// ---------- Events ----------

async function getNextEvent() {
  const rows = await sql.query(
    `SELECT * FROM events
     WHERE status IN ('planned', 'active') AND deadline IS NOT NULL
     ORDER BY deadline ASC LIMIT 1`
  );
  return rows[0] || null;
}

async function createEvent(event) {
  const rows = await sql.query(
    `INSERT INTO events (title, description, theme, starts_at, ends_at, deadline, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [
      event.title,
      event.description,
      event.theme,
      event.starts_at,
      event.ends_at,
      event.deadline,
      event.status || "planned",
      event.created_by,
    ]
  );
  return rows[0];
}

// ---------- Submissions ----------

async function createSubmission(sub) {
  const rows = await sql.query(
    `INSERT INTO submissions (event_id, team_id, member_id, project_name, one_line, link, media, who_did, document, late)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [
      sub.event_id,
      sub.team_id,
      sub.member_id,
      sub.project_name,
      sub.one_line,
      sub.link,
      sub.media,
      sub.who_did,
      sub.document,
      sub.late || false,
    ]
  );
  return rows[0];
}

async function getSubmissionsByEvent(eventId) {
  return sql.query(
    `SELECT s.*, t.name AS team_name, m.display_name
     FROM submissions s
     LEFT JOIN teams t ON t.id = s.team_id
     LEFT JOIN members m ON m.id = s.member_id
     WHERE s.event_id = $1
     ORDER BY s.submitted_at`,
    [eventId]
  );
}

// ---------- Member search ----------

async function findMembers(query) {
  const like = `%${query}%`;
  return sql.query(
    `SELECT m.id, m.display_name, m.username, m.bio, m.interests, m.team_id, t.name AS team_name
     FROM members m
     LEFT JOIN teams t ON t.id = m.team_id
     WHERE m.deleted_at IS NULL
       AND (m.display_name ILIKE $1 OR m.username ILIKE $1 OR m.bio ILIKE $1
            OR m.interests::text ILIKE $1)
     ORDER BY m.display_name
     LIMIT 20`,
    [like]
  );
}

/* Resolve a member by display name, username, first name, or telegram id. */
async function resolveMember(query) {
  const q = String(query).trim().replace(/^@/, "");
  if (/^\d+$/.test(q)) {
    const rows = await sql.query(
      `SELECT * FROM members WHERE telegram_id = $1 AND deleted_at IS NULL`,
      [BigInt(q)]
    );
    return rows[0] || null;
  }
  const like = `%${q}%`;
  const rows = await sql.query(
    `SELECT * FROM members
     WHERE deleted_at IS NULL
       AND (display_name ILIKE $1 OR username ILIKE $1 OR first_name ILIKE $1
            OR last_name ILIKE $1)
     ORDER BY
       CASE WHEN display_name ILIKE $2 THEN 0
            WHEN username ILIKE $2 THEN 1
            ELSE 2 END
     LIMIT 5`,
    [like, q]
  );
  return rows[0] || null;
}

module.exports = {
  sql,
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
  getRoles,
  getMemberRoles,
  setRole,
  isAdminOrLead,
  isLeadOf,
  adminIds,
  auditLog,
  getNextEvent,
  createEvent,
  createSubmission,
  getSubmissionsByEvent,
  findMembers,
  resolveMember,
  getMembersForAdmin,
  getMemberDetail,
  getUnassigned,
  getStats,
  exportMembersCSV,
  getAuditLog,
};
