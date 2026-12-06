-- Analytics schema for Da Nang Jerry Mini App (Cloudflare D1)
-- Tracks client/admin sessions, active engagement time, listing views, and contact ("Message") leads.

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  day_ict TEXT NOT NULL,
  visitor_key TEXT NOT NULL,
  tg_user_id INTEGER,
  username TEXT NOT NULL DEFAULT '',
  first_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'client',
  lang TEXT NOT NULL DEFAULT 'en',
  platform TEXT NOT NULL DEFAULT '',
  active_sec INTEGER NOT NULL DEFAULT 0,
  views_count INTEGER NOT NULL DEFAULT 0,
  leads_count INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_day_role ON sessions(day_ict, role);
CREATE INDEX IF NOT EXISTS idx_sessions_visitor_day ON sessions(visitor_key, day_ict);

CREATE TABLE IF NOT EXISTS listing_events (
  day_ict TEXT NOT NULL,
  uid TEXT NOT NULL,
  views INTEGER NOT NULL DEFAULT 0,
  leads INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day_ict, uid)
);

CREATE INDEX IF NOT EXISTS idx_listing_events_day ON listing_events(day_ict);
