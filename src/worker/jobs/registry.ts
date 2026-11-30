/** Job type -> handler. Each feature module owns its handlers. */
import type { JobHandler } from './types';
import { transcribeJob } from '../integrations/assemblyai/jobs';
import { zenJob } from '../integrations/zen/jobs';
import { fetchAudioJob } from '../api/jobs';
import { importFeedJob } from '../api/import-feed';
import { youtubeSyncJob } from '../integrations/youtube/jobs';
import { socialPublishJob, socialGenerateJob } from '../integrations/social/jobs';
import { reclassifyJob } from '../stats/reclassify';
import { BACKFILL_JOB, privacyBackfillJob } from '../stats/scrub';

export const JOB_HANDLERS: Record<string, JobHandler> = {
  transcribe: transcribeJob,
  zen: zenJob,
  fetch_audio: fetchAudioJob,
  import_feed: importFeedJob,
  youtube_sync: youtubeSyncJob,
  social_publish: socialPublishJob,
  social_generate: socialGenerateJob,
  reclassify_downloads: reclassifyJob,
  [BACKFILL_JOB]: privacyBackfillJob,
};
