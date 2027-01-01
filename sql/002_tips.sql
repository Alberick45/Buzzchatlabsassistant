-- Daily tips. Safe to run more than once; the bot runs it at startup.
CREATE TABLE IF NOT EXISTS tips (
  id SERIAL PRIMARY KEY,
  level TEXT NOT NULL,
  course TEXT NOT NULL,
  kind TEXT NOT NULL,
  opener TEXT NOT NULL,
  body TEXT NOT NULL,
  link TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'posted', 'discarded')),
  version INTEGER NOT NULL DEFAULT 1,
  created_by BIGINT NOT NULL,
  approved_by BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  posted_at TIMESTAMPTZ
);

-- The picture on a card, kept apart so lists of tips stay small.
CREATE TABLE IF NOT EXISTS tip_images (
  tip_id INTEGER PRIMARY KEY REFERENCES tips(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  own BOOLEAN NOT NULL DEFAULT FALSE
);

ALTER TABLE tips ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS tip_places (
  tip_id INTEGER NOT NULL REFERENCES tips(id) ON DELETE CASCADE,
  place TEXT NOT NULL,
  posted_by BIGINT NOT NULL,
  posted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tip_id, place)
);

CREATE TABLE IF NOT EXISTS tip_reminders (
  day TEXT NOT NULL,
  slot TEXT NOT NULL,
  PRIMARY KEY (day, slot)
);

CREATE TABLE IF NOT EXISTS tip_claims (
  day TEXT PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tip_links (
  id SERIAL PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  course TEXT NOT NULL,
  found_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
