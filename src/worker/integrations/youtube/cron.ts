/**
 * Hourly tick: import views every 6 hours when enabled; otherwise still re-check access daily;
 * delete stored data once Google access has been gone for 25 days.
 */
import { logEvent } from '../../lib/events';
import { startJob } from '../../jobs/queue';
import { cronDecision, getYouTubeSettings, purgeAfterAuthLost, syncJobInFlight } from './service';

export async function youtubeCron(env: Env, now: Date): Promise<void> {
  const db = env.DB;
  const s = await getYouTubeSettings(db);
  const decision = cronDecision(s, now);
  if (decision.action === 'purge') {
    const lost = s.auth_lost_at;
    const removed = await purgeAfterAuthLost(db);
    await logEvent(db, 'youtube', `Google access revoked since ${lost}; deleted ${removed} imported view(s)`, { level: 'warn' });
    return;
  }
  if (decision.action !== 'sync') return;
  if (await syncJobInFlight(db, now)) return;
  await startJob(env, 'youtube_sync', { import_views: decision.importViews }, {
    message: decision.importViews ? 'Scheduled YouTube sync' : 'Daily YouTube access check',
  });
}
