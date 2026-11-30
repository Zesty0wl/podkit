-- Listener privacy (see src/worker/stats/privacy.ts and scrub.ts).
--
-- Every download row gets a listener ID: a keyed hash (HMAC-SHA256 with the deployment's
-- SECRET_KEY) of IP address + user agent, stored as 12 hex characters ('youtube' for YouTube view
-- rows). Stats count listeners and de-duplicate downloads by it. A coarse network (IPv4 /16, first
-- three IPv6 hextets) is stored for the Networks view. The raw IP is then kept for 24 hours only:
-- a cron task blanks it (ip = '') once the row is older than that.
--
-- Existing rows start with listener = '' and are filled in by the privacy_backfill job, which the
-- 5-minute cron starts by itself after this migration. Until it finishes (a few minutes for
-- 100,000 rows) listener counts for older days are too low.

ALTER TABLE downloads ADD COLUMN listener TEXT NOT NULL DEFAULT '';
ALTER TABLE downloads ADD COLUMN network TEXT NOT NULL DEFAULT '';

-- De-duplication at ingest (listener + episode + day), listener filtering, and the scrub's
-- search for rows without a listener (listener = '').
CREATE INDEX idx_downloads_listener ON downloads(listener, episode_id, date);
-- Rows that still hold a raw IP: at most a day's worth once the backfill has run, so the scrub's
-- search for expired ones stays cheap.
CREATE INDEX idx_downloads_ip_held ON downloads(ts) WHERE ip <> '';
-- The old de-duplication index on the raw IP is no longer used.
DROP INDEX IF EXISTS idx_downloads_dedupe;
