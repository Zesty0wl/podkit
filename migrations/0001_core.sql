-- PodKit schema, version 1.
-- Conventions:
--   * Timestamps are UTC ISO 8601 text: 2026-11-27T12:00:00Z (or with milliseconds).
--   * Booleans are INTEGER 0/1.
--   * JSON columns are TEXT holding valid JSON.
--   * Media columns hold R2 object keys relative to the bucket root. A file with key K is
--     served publicly at /media/K, so keys imported from Docker PodKit keep their old URLs.

-- ---------------------------------------------------------------------------
-- People and access
-- ---------------------------------------------------------------------------

CREATE TABLE users (
  id            INTEGER PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  -- pbkdf2-sha256$<iterations>$<salt b64>$<hash b64>; NULL means "set a password via invite link".
  password_hash TEXT,
  role          TEXT NOT NULL DEFAULT 'report' CHECK (role IN ('admin', 'editor', 'report')),
  is_active     INTEGER NOT NULL DEFAULT 1,
  last_login_at TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  created_by    INTEGER
);

-- Browser sessions. The cookie holds a random token; only its SHA-256 is stored.
CREATE TABLE sessions (
  id           TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  expires_at   TEXT NOT NULL,
  last_seen_at TEXT,
  ip           TEXT,
  user_agent   TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

-- One-time links: account invites and password resets (and post-migration password setup).
CREATE TABLE user_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose    TEXT NOT NULL CHECK (purpose IN ('invite', 'reset')),
  expires_at TEXT NOT NULL,
  used_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- Bearer tokens for the MCP server and automation. Only the SHA-256 is stored.
CREATE TABLE api_tokens (
  id           INTEGER PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  read_only    INTEGER NOT NULL DEFAULT 0,
  revoked      INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- ---------------------------------------------------------------------------
-- The show
-- ---------------------------------------------------------------------------

CREATE TABLE podcast (
  id                    INTEGER PRIMARY KEY CHECK (id = 1),
  title                 TEXT NOT NULL DEFAULT 'My Podcast',
  description           TEXT NOT NULL DEFAULT '',
  author                TEXT NOT NULL DEFAULT '',
  email                 TEXT NOT NULL DEFAULT '',
  website_url           TEXT NOT NULL DEFAULT '',
  language              TEXT NOT NULL DEFAULT 'en',
  copyright             TEXT NOT NULL DEFAULT '',
  artwork_key           TEXT,
  explicit              INTEGER NOT NULL DEFAULT 0,
  categories            TEXT NOT NULL DEFAULT '[]',
  -- Public origin used in the feed, enclosure URLs and page links, e.g. https://riffology.co
  base_url              TEXT NOT NULL DEFAULT '',
  guid                  TEXT,
  podcast_type          TEXT NOT NULL DEFAULT 'episodic' CHECK (podcast_type IN ('episodic', 'serial')),
  podtrac_enabled       INTEGER NOT NULL DEFAULT 0,
  podtrac_prefix        TEXT NOT NULL DEFAULT 'https://dts.podtrac.com/redirect.mp3/',
  op3_enabled           INTEGER NOT NULL DEFAULT 0,
  op3_prefix            TEXT NOT NULL DEFAULT 'https://op3.dev/e/',
  setup_completed       INTEGER NOT NULL DEFAULT 0,
  description_footer    TEXT NOT NULL DEFAULT '',
  feed_redirect_enabled INTEGER NOT NULL DEFAULT 0,
  feed_redirect_url     TEXT NOT NULL DEFAULT '',
  feed_redirect_type    INTEGER NOT NULL DEFAULT 301,
  new_feed_url_enabled  INTEGER NOT NULL DEFAULT 0,
  new_feed_url          TEXT NOT NULL DEFAULT '',
  funding_url           TEXT NOT NULL DEFAULT '',
  funding_text          TEXT NOT NULL DEFAULT '',
  location_name         TEXT NOT NULL DEFAULT '',
  location_geo          TEXT NOT NULL DEFAULT '',
  location_osm          TEXT NOT NULL DEFAULT '',
  persons               TEXT NOT NULL DEFAULT '[]',
  -- IANA zone the show is run from. Stats days, schedules and admin times use it.
  timezone              TEXT NOT NULL DEFAULT 'Europe/London',
  -- Public website design: { preset, tokens: {...}, options: {...}, custom_css }
  theme                 TEXT NOT NULL DEFAULT '{"preset":"default"}',
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
INSERT INTO podcast (id) VALUES (1);

-- Integration and feature settings, one JSON document per key (same keys as Docker PodKit's
-- podcast.settings, e.g. 'ai_settings', 'social_settings', 'youtube', 'vault', 'mcp',
-- 'distribution', 'analytics', 'podcastindex', 'excluded_download_ips').
-- Secret values inside a document are stored as {"$enc": "<AES-GCM, base64>"}.
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE episodes (
  id                    INTEGER PRIMARY KEY,
  title                 TEXT NOT NULL,
  slug                  TEXT NOT NULL UNIQUE,
  guid                  TEXT NOT NULL,
  description           TEXT NOT NULL DEFAULT '',
  audio_key             TEXT,
  audio_size            INTEGER NOT NULL DEFAULT 0,
  audio_mime_type       TEXT NOT NULL DEFAULT 'audio/mpeg',
  duration_seconds      INTEGER NOT NULL DEFAULT 0,
  artwork_key           TEXT,
  transcript_key        TEXT,
  episode_number        INTEGER,
  season_number         INTEGER,
  episode_type          TEXT NOT NULL DEFAULT 'full' CHECK (episode_type IN ('full', 'trailer', 'bonus')),
  explicit              INTEGER NOT NULL DEFAULT 0,
  status                TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'scheduled', 'published', 'archived')),
  -- UTC. A 'scheduled' episode goes live once published_at <= now (no job needed).
  published_at          TEXT,
  transcript_job_id     TEXT,
  transcript_job_status TEXT NOT NULL DEFAULT '',
  -- {detected: [...], mapping: {A: 'Name'}, utterances: [...]}
  transcript_speakers   TEXT NOT NULL DEFAULT '{}',
  soundbites            TEXT NOT NULL DEFAULT '[]',
  persons               TEXT NOT NULL DEFAULT '[]',
  location_name         TEXT NOT NULL DEFAULT '',
  location_geo          TEXT NOT NULL DEFAULT '',
  location_osm          TEXT NOT NULL DEFAULT '',
  -- Extra per-episode data (vault album, SEO fields, etc.)
  meta                  TEXT NOT NULL DEFAULT '{}',
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX idx_episodes_status_published ON episodes(status, published_at);
CREATE UNIQUE INDEX idx_episodes_guid ON episodes(guid);
CREATE INDEX idx_episodes_audio_key ON episodes(audio_key);

-- In-progress multipart uploads from the admin console (audio and backups).
CREATE TABLE uploads (
  id          TEXT PRIMARY KEY,
  r2_key      TEXT NOT NULL,
  r2_upload_id TEXT NOT NULL,
  purpose     TEXT NOT NULL,
  episode_id  INTEGER,
  user_id     INTEGER,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- ---------------------------------------------------------------------------
-- Listening analytics
-- ---------------------------------------------------------------------------

-- One row per counted media request (and one row per imported YouTube view bucket).
CREATE TABLE downloads (
  id                 INTEGER PRIMARY KEY,
  ts                 TEXT NOT NULL,             -- UTC
  date               TEXT NOT NULL,             -- YYYY-MM-DD in the show's timezone
  hour               INTEGER NOT NULL,          -- 0-23 in the show's timezone
  episode_id         INTEGER,
  episode_guid       TEXT,
  episode_slug       TEXT,
  filename           TEXT NOT NULL DEFAULT '',
  ip                 TEXT NOT NULL DEFAULT '',
  country_code       TEXT NOT NULL DEFAULT '',
  country_name       TEXT NOT NULL DEFAULT '',
  region             TEXT NOT NULL DEFAULT '',
  city               TEXT NOT NULL DEFAULT '',
  asn                INTEGER,
  as_org             TEXT NOT NULL DEFAULT '',
  user_agent         TEXT NOT NULL DEFAULT '',
  referrer           TEXT NOT NULL DEFAULT '',
  platform           TEXT NOT NULL DEFAULT 'other',
  device_type        TEXT NOT NULL DEFAULT 'unknown',
  device_name        TEXT NOT NULL DEFAULT '',
  bytes_start        INTEGER NOT NULL DEFAULT 0,
  bytes_end          INTEGER NOT NULL DEFAULT 0,
  bytes_total        INTEGER NOT NULL DEFAULT 0,
  bytes_downloaded   INTEGER NOT NULL DEFAULT 0,
  is_unique          INTEGER NOT NULL DEFAULT 0,  -- counts as a download (IAB-style dedupe)
  is_complete        INTEGER NOT NULL DEFAULT 0,
  is_metadata        INTEGER NOT NULL DEFAULT 0,
  is_bot             INTEGER NOT NULL DEFAULT 0,
  source             TEXT NOT NULL DEFAULT 'media', -- media | youtube
  views              INTEGER NOT NULL DEFAULT 1     -- weight; YouTube rows carry several views
);
CREATE INDEX idx_downloads_date ON downloads(date, is_unique);
CREATE INDEX idx_downloads_episode_date ON downloads(episode_id, date);
CREATE INDEX idx_downloads_ts ON downloads(ts);
CREATE INDEX idx_downloads_dedupe ON downloads(ip, episode_id, ts);
CREATE INDEX idx_downloads_platform ON downloads(platform, date);
CREATE INDEX idx_downloads_country ON downloads(country_code, date);
CREATE INDEX idx_downloads_source ON downloads(source, date);

-- ---------------------------------------------------------------------------
-- Background jobs (Workflows report progress here so the UI can poll it)
-- ---------------------------------------------------------------------------

CREATE TABLE jobs (
  id          TEXT PRIMARY KEY,
  type        TEXT NOT NULL,          -- transcribe | zen | fetch_audio | import_feed | youtube_sync | ...
  status      TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'error', 'cancelled')),
  progress    REAL NOT NULL DEFAULT 0, -- 0..1
  message     TEXT NOT NULL DEFAULT '',
  params      TEXT NOT NULL DEFAULT '{}',
  result      TEXT,
  error       TEXT,
  episode_id  INTEGER,
  user_id     INTEGER,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX idx_jobs_type_status ON jobs(type, status);

-- App activity log (replaces the container/processor log views).
CREATE TABLE events (
  id         INTEGER PRIMARY KEY,
  ts         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  level      TEXT NOT NULL DEFAULT 'info' CHECK (level IN ('debug', 'info', 'warn', 'error')),
  source     TEXT NOT NULL,           -- e.g. 'episodes', 'social', 'youtube', 'auth'
  message    TEXT NOT NULL,
  data       TEXT,
  user_id    INTEGER
);
CREATE INDEX idx_events_ts ON events(ts);
CREATE INDEX idx_events_source ON events(source, ts);

-- ---------------------------------------------------------------------------
-- Zen (AI insights)
-- ---------------------------------------------------------------------------

CREATE TABLE zen_responses (
  id                INTEGER PRIMARY KEY,
  response_type     TEXT NOT NULL,
  prompt_summary    TEXT NOT NULL DEFAULT '',
  response_text     TEXT NOT NULL,
  model_used        TEXT NOT NULL DEFAULT '',
  prompt_tokens     INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens      INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX idx_zen_responses_type ON zen_responses(response_type, created_at);

CREATE TABLE zen_prompts (
  prompt_type TEXT PRIMARY KEY,
  prompt_text TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- ---------------------------------------------------------------------------
-- Social publishing (via Omnipost)
-- ---------------------------------------------------------------------------

CREATE TABLE social_posts (
  id                    INTEGER PRIMARY KEY,
  episode_id            INTEGER NOT NULL,
  platform              TEXT NOT NULL,
  text                  TEXT NOT NULL DEFAULT '',
  comment_text          TEXT NOT NULL DEFAULT '',
  include_artwork       INTEGER NOT NULL DEFAULT 1,
  status                TEXT NOT NULL DEFAULT 'draft'
                        CHECK (status IN ('draft', 'scheduled', 'publishing', 'posted', 'failed', 'cancelled')),
  source                TEXT NOT NULL DEFAULT 'manual',  -- manual | backfill
  publisher             TEXT NOT NULL DEFAULT 'omnipost',
  omnipost_account_id   TEXT,
  omnipost_account_name TEXT NOT NULL DEFAULT '',
  omnipost_post_id      TEXT,
  publish_attempt       INTEGER NOT NULL DEFAULT 1,
  publish_batch_id      TEXT,
  first_reply_status    TEXT NOT NULL DEFAULT '',
  first_reply_url       TEXT NOT NULL DEFAULT '',
  scheduled_at          TEXT,   -- UTC
  posted_at             TEXT,   -- UTC
  post_url              TEXT NOT NULL DEFAULT '',
  error                 TEXT NOT NULL DEFAULT '',
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX idx_social_posts_episode ON social_posts(episode_id);
CREATE INDEX idx_social_posts_status ON social_posts(status, scheduled_at);
CREATE INDEX idx_social_posts_omnipost ON social_posts(omnipost_post_id);
CREATE UNIQUE INDEX idx_social_posts_batch_platform ON social_posts(publish_batch_id, platform);

-- ---------------------------------------------------------------------------
-- YouTube
-- ---------------------------------------------------------------------------

CREATE TABLE youtube_videos (
  video_id         TEXT PRIMARY KEY,
  title            TEXT NOT NULL DEFAULT '',
  published_at     TEXT,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  episode_id       INTEGER,
  match_source     TEXT NOT NULL DEFAULT '',  -- '' | auto | manual | ignored
  synced_through   TEXT,                      -- YYYY-MM-DD
  total_views      INTEGER NOT NULL DEFAULT 0,
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX idx_youtube_videos_episode ON youtube_videos(episode_id);
