-- The app and bot lists the stats classifier uses (src/worker/stats/agent-lists.ts), as last
-- downloaded from GitHub. One row per source: 'opawg' (OPAWG's podcast user-agent lists) and
-- 'podkit' (lists/agents.json in the PodKit repo). Without a row, the copy built into the Worker
-- is used, and a row whose data is NULL has only failed checks so far. This is a cache, so backups
-- leave it out.
CREATE TABLE agent_lists (
  source        TEXT PRIMARY KEY CHECK (source IN ('opawg', 'podkit')),
  version       TEXT,                      -- SHA-256 prefix of the normalised content
  data          TEXT,                      -- normalised JSON (names, patterns, categories)
  counts        TEXT NOT NULL DEFAULT '{}', -- entries per list, e.g. {"bots":312,"apps":574}
  changes       TEXT,                      -- what the latest version added and removed
  upstream_sha  TEXT,                      -- latest commit touching the list, when GitHub says
  upstream_date TEXT,
  fetched_from  TEXT,                      -- URL the current version came from
  updated_at    TEXT,                      -- when this version was first downloaded
  checked_at    TEXT,                      -- last successful check
  last_error    TEXT,                      -- last failed check (kept until a check succeeds)
  last_error_at TEXT
);
