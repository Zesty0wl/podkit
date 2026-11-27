/**
 * Every 5 minutes: requeue interrupted sends, start a `social_publish` job for due posts
 * (episode live), and fill the weekly back-catalogue slot when the autopilot is on.
 */
import { first } from '../../lib/db';
import { getPodcast } from '../../lib/podcast';
import { toIso } from '../../lib/time';
import { startJob } from '../../jobs/queue';
import {
  backfillSlotDue,
  dueSocialPostIds,
  getBackfillState,
  getSocialSettings,
  omnipostEnabled,
  recoverStaleClaims,
  setBackfillState,
} from './service';

/** A social job of this mode started recently and hasn't finished. */
async function jobInFlight(db: D1Database, mode: string, now: Date, minutes = 10): Promise<boolean> {
  const since = toIso(new Date(now.getTime() - minutes * 60_000));
  return !!(await first(
    db,
    `SELECT 1 FROM jobs WHERE type = 'social_publish' AND status IN ('queued', 'running')
       AND json_extract(params, '$.mode') = ? AND created_at >= ? LIMIT 1`,
    mode,
    since,
  ));
}

export async function runDueSocialPosts(env: Env, now: Date): Promise<void> {
  const db = env.DB;
  await recoverStaleClaims(db, now);
  const social = await getSocialSettings(db);
  // While publishing is paused, scheduled posts simply wait.
  if (!omnipostEnabled(social)) return;

  const due = await dueSocialPostIds(db, now);
  if (due.length && !(await jobInFlight(db, 'due', now))) {
    await startJob(env, 'social_publish', { mode: 'due', post_ids: due }, { message: `Publishing ${due.length} scheduled post(s)` });
  }

  if (social.backfill_enabled) {
    const podcast = await getPodcast(db);
    const check = await backfillSlotDue(db, social, podcast.timezone || 'Europe/London', now);
    if ('slot' in check) {
      const slotIso = toIso(check.slot);
      const state = await getBackfillState(db);
      if (state.last_slot !== slotIso) {
        // Claim the slot before starting so the next tick never starts a second job for it.
        await setBackfillState(db, { last_slot: slotIso });
        const jobId = await startJob(env, 'social_publish', { mode: 'backfill', slot: slotIso }, { message: 'Back-catalogue autopilot' });
        await setBackfillState(db, { last_slot: slotIso, job_id: jobId });
      }
    }
  }
}
