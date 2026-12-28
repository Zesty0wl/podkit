-- Sign-in with Google, Apple and emailed codes (see src/worker/sign-in/).

-- How each session was started, and when its owner last proved who they are. Connecting an account or
-- changing an email address needs that to be recent.
ALTER TABLE sessions ADD COLUMN method TEXT NOT NULL DEFAULT 'password';
ALTER TABLE sessions ADD COLUMN auth_at TEXT;

-- Google and Apple accounts connected to a user, by the provider's permanent account ID (subject).
-- `email` is only for display: it is never used to find the user once connected.
CREATE TABLE user_identities (
  id           INTEGER PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider     TEXT NOT NULL CHECK (provider IN ('google', 'apple')),
  subject      TEXT NOT NULL,
  email        TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  last_used_at TEXT,
  UNIQUE (provider, subject),
  UNIQUE (user_id, provider)
);

-- Emailed codes and links. Only keyed hashes are stored. A request for an address nobody has is
-- recorded too (user_id NULL, nothing sent), so the answer and the limits are the same either way.
CREATE TABLE login_codes (
  id         TEXT PRIMARY KEY,
  purpose    TEXT NOT NULL CHECK (purpose IN ('signin', 'confirm', 'email_change')),
  user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
  email      TEXT NOT NULL COLLATE NOCASE,
  code_hash  TEXT NOT NULL,
  link_hash  TEXT UNIQUE,
  next_path  TEXT,
  ip         TEXT NOT NULL DEFAULT '',
  attempts   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at    TEXT
);
CREATE INDEX idx_login_codes_email ON login_codes(email, created_at);
CREATE INDEX idx_login_codes_ip ON login_codes(ip, created_at);
