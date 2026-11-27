-- Download analytics, version 2.
--
-- Every audio request that the old app wrote to downloads.log is now a row in `downloads`,
-- including the ones the stats never count (bots, metadata probes, excluded IPs). That keeps
-- the "how requests were counted" pipeline view and the raw download log working without a
-- separate log file. Counted stats always filter on is_unique = 1, which those rows never have.
--
-- Row category (derived, in this order):
--   is_unique = 1    -> listen     (counted)
--   is_filtered = 1  -> filtered   (IP in settings.excluded_download_ips)
--   is_bot = 1       -> bot        (OPAWG bot list, keyword rules, blocked networks, no user agent)
--   is_metadata = 1  -> metadata   (bytes=0-1 probe)
--   otherwise        -> duplicate  (same episode + IP + user agent already counted that day,
--                                   or a file that is not an episode)

ALTER TABLE downloads ADD COLUMN is_filtered INTEGER NOT NULL DEFAULT 0;
-- OPAWG bot name, or "Blocked network (<label>)", for is_bot rows.
ALTER TABLE downloads ADD COLUMN bot_name TEXT NOT NULL DEFAULT '';

-- Noise rows are pruned after 30 days (pruneDownloadNoise); this keeps that delete cheap.
CREATE INDEX idx_downloads_noise ON downloads(ts) WHERE is_bot = 1 OR is_metadata = 1 OR is_filtered = 1;
