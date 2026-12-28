/** Scheduled work. Each task is isolated so one failure doesn't stop the others. */
import { run } from '../lib/db';
import { nowIso } from '../lib/time';
import { runDueSocialPosts } from '../integrations/social/cron';
import { youtubeCron } from '../integrations/youtube/cron';
import { transcriptCron } from '../integrations/assemblyai/cron';
import { podcastIndexCron } from '../integrations/podcastindex/cron';
import { pruneDownloadNoise } from '../stats/counting';
import { refreshAgentLists } from '../stats/agent-lists';
import { scrubCron } from '../stats/scrub';

type Task = { name: string; run: (env: Env, now: Date) => Promise<unknown> };

const EVERY_5_MIN: Task[] = [
  { name: 'social', run: runDueSocialPosts },
  { name: 'transcripts', run: transcriptCron },
  { name: 'podcastindex', run: podcastIndexCron },
  // Listener privacy: listener IDs for rows that lack one, and raw IPs blanked after 24 hours.
  { name: 'privacy-scrub', run: scrubCron },
];

const HOURLY: Task[] = [
  { name: 'youtube', run: youtubeCron },
  { name: 'housekeeping', run: housekeeping },
  // App and bot lists from GitHub: each source is checked once a day (retried after 6 hours on failure).
  { name: 'agent-lists', run: (env, now) => refreshAgentLists(env, { now }) },
];

async function housekeeping(env: Env): Promise<void> {
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now),
    env.DB.prepare('DELETE FROM user_tokens WHERE expires_at < ?').bind(now),
    env.DB.prepare(`DELETE FROM login_codes WHERE created_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 day')`),
    env.DB.prepare(`DELETE FROM events WHERE ts < strftime('%Y-%m-%dT%H:%M:%fZ','now','-90 days')`),
    env.DB.prepare(`DELETE FROM jobs WHERE updated_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-30 days') AND status IN ('done','error','cancelled')`),
  ]);
  // Uncounted rows (bots, probes, excluded IPs) are kept 30 days for the pipeline view.
  await pruneDownloadNoise(env.DB);
  // Abandon multipart uploads older than a day.
  const stale = await env.DB.prepare(`SELECT id, r2_key, r2_upload_id FROM uploads WHERE created_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 day')`).all<{ id: string; r2_key: string; r2_upload_id: string }>();
  for (const u of stale.results) {
    try {
      await env.MEDIA.resumeMultipartUpload(u.r2_key, u.r2_upload_id).abort();
    } catch {
      /* already gone */
    }
    await run(env.DB, 'DELETE FROM uploads WHERE id = ?', u.id);
  }
}

export async function runScheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
  const now = new Date(controller.scheduledTime);
  const tasks = controller.cron === '7 * * * *' ? HOURLY : EVERY_5_MIN;
  const results = await Promise.allSettled(tasks.map((t) => t.run(env, now)));
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      console.error(JSON.stringify({ source: 'cron', task: tasks[i].name, error: String(r.reason) }));
    }
  });
}
