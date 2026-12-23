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

/* Move a member to a team (admin action). */
async function moveMember(memberId, teamId) {
  await updateMember(memberId, { team_id: teamId });
  await sql.query(
    `INSERT INTO memberships (member_id, team_id) VALUES ($1, $2)`,
    [memberId, teamId]
  );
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
};
