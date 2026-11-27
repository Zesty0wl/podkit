-- AI and transcription additions (Zen, AssemblyAI).

-- One row per AssemblyAI transcription attempt. The `jobs` row (same id) carries progress for
-- the UI; this row remembers the provider's transcript id so the webhook and the cron fallback
-- can find the waiting job.
CREATE TABLE transcriptions (
  job_id          TEXT PRIMARY KEY,           -- jobs.id / Workflow instance id
  episode_id      INTEGER NOT NULL,
  provider        TEXT NOT NULL DEFAULT 'assemblyai',
  provider_id     TEXT,                        -- AssemblyAI transcript id once submitted
  status          TEXT NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued', 'processing', 'completed', 'error', 'cancelled')),
  speakers        TEXT NOT NULL DEFAULT '[]',  -- names given before transcribing, in A, B, C order
  speech_model    TEXT NOT NULL DEFAULT '',    -- model AssemblyAI reports it used
  audio_seconds   INTEGER NOT NULL DEFAULT 0,
  word_count      INTEGER NOT NULL DEFAULT 0,
  error           TEXT NOT NULL DEFAULT '',
  submitted_at    TEXT,                        -- UTC
  last_checked_at TEXT,                        -- UTC, cron fallback
  completed_at    TEXT,                        -- UTC
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX idx_transcriptions_episode ON transcriptions(episode_id, created_at);
CREATE INDEX idx_transcriptions_status ON transcriptions(status, submitted_at);

-- Zen analyses keep a little more detail than the Docker version did.
ALTER TABLE zen_responses ADD COLUMN job_id TEXT;
ALTER TABLE zen_responses ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE zen_responses ADD COLUMN truncated INTEGER NOT NULL DEFAULT 0;
ALTER TABLE zen_responses ADD COLUMN parent_id INTEGER;
