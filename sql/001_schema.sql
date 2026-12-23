-- BuzzChat Labs assistant database schema (Phase 1 core)
-- Run once against the Neon Postgres DATABASE_URL.

-- The five community teams (created first because members reference it).
CREATE TABLE IF NOT EXISTS teams (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,   -- 'Team 1' .. 'Team 5'
  description TEXT,
  lead_1 BIGINT,               -- telegram_id of lead
  lead_2 BIGINT,               -- telegram_id of lead
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Members who have started or finished onboarding.
CREATE TABLE IF NOT EXISTS members (
  id SERIAL PRIMARY KEY,
  telegram_id BIGINT NOT NULL UNIQUE,
  username TEXT,
  first_name TEXT,
  last_name TEXT,
  display_name TEXT,           -- preferred display name (consent to show publicly)
  bio TEXT,                    -- what they are building or want to learn
  interests TEXT[] DEFAULT '{}',
  skills TEXT[] DEFAULT '{}',
  wants TEXT[] DEFAULT '{}',   -- collaborators, mentors, learning
  country TEXT,
  university TEXT,
  gender TEXT,
is_admin BOOLEAN DEFAULT FALSE,            -- gender (optional)
  team_id INTEGER REFERENCES teams(id),
  onboard_step INTEGER DEFAULT 0, -- 0 = not started, N = finished onboarding
  hidden_fields TEXT[] DEFAULT '{}', -- fields the member asked to hide
  draft JSONB DEFAULT '{}',          -- in-progress onboarding answers
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Membership links (member <-> team history).
CREATE TABLE IF NOT EXISTS memberships (
  id SERIAL PRIMARY KEY,
  member_id INTEGER REFERENCES members(id) ON DELETE CASCADE,
  team_id INTEGER REFERENCES teams(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ DEFAULT NOW(),
  is_active BOOLEAN DEFAULT TRUE
);

-- Admin / lead / owner roles.
CREATE TABLE IF NOT EXISTS roles (
  id SERIAL PRIMARY KEY,
  member_id INTEGER REFERENCES members(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'lead', 'member')),
  team_id INTEGER REFERENCES teams(id),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (member_id, role, team_id)
);

-- Audit log of admin actions.
CREATE TABLE IF NOT EXISTS audit_log (
  id SERIAL PRIMARY KEY,
  actor_id INTEGER REFERENCES members(id),
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  details JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Events (Build Weekends, mini competitions).
CREATE TABLE IF NOT EXISTS events (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  theme TEXT,
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  deadline TIMESTAMPTZ,
  status TEXT DEFAULT 'planned', -- planned, active, finished
  created_by INTEGER REFERENCES members(id),
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Event submissions (Phase 3, created now so later phases can use them).
CREATE TABLE IF NOT EXISTS submissions (
  id SERIAL PRIMARY KEY,
  event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
  team_id INTEGER REFERENCES teams(id),
  member_id INTEGER REFERENCES members(id), -- solo entry owner
  project_name TEXT,
  one_line TEXT,
  link TEXT,
  media TEXT,      -- video/photo file_ids or urls
  who_did TEXT,
  document TEXT,   -- what problem it solves and who it helps
  submitted_at TIMESTAMPTZ DEFAULT NOW(),
  late BOOLEAN DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS idx_members_telegram_id ON members(telegram_id);
CREATE INDEX IF NOT EXISTS idx_members_team_id ON members(team_id);
CREATE INDEX IF NOT EXISTS idx_roles_member_id ON roles(member_id);
CREATE INDEX IF NOT EXISTS idx_submissions_event_id ON submissions(event_id);

-- Add draft column to existing members tables (idempotent).
ALTER TABLE members ADD COLUMN IF NOT EXISTS draft JSONB DEFAULT '{}';
-- Add gender column to existing members tables (idempotent).
ALTER TABLE members ADD COLUMN IF NOT EXISTS gender TEXT;
