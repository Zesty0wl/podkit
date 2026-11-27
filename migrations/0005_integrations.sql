-- Integrations: social publishing (Omnipost), YouTube analytics, Podcast Index, Riffology Vault.
--
-- YouTube views are stored in `downloads` as source = 'youtube' rows (see
-- src/worker/integrations/youtube/rows.ts). Each sync replaces one video's rows for a date range,
-- and a mapping change rewrites or deletes all of a video's rows, so index them by video.
CREATE INDEX idx_downloads_youtube_video ON downloads(filename, date) WHERE source = 'youtube';

-- Composer lookups: an episode's drafts per platform, newest first.
CREATE INDEX idx_social_posts_episode_platform ON social_posts(episode_id, platform, status);
-- Back-catalogue autopilot: "has this slot been handled?" and "when was each episode last featured?".
CREATE INDEX idx_social_posts_source ON social_posts(source, status, scheduled_at);
