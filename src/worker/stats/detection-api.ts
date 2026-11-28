/**
 * /api/stats/detection: the app and bot lists behind the download counts (admin page "Apps and bots").
 *   GET  /                 list status, past-download re-check status, top unrecognised apps
 *   POST /check            check both lists for updates now (admin)
 *   POST /preview          what re-checking past downloads would change (admin)
 *   POST /reclassify       start re-checking past downloads, body {"confirm": true} (admin)
 */
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { requireRole } from '../lib/auth';
import { all, first } from '../lib/db';
import { badRequest, conflict, jsonBody } from '../lib/http';
import { logEvent } from '../lib/events';
import { startJob } from '../jobs/queue';
import { jobStatus } from '../api/jobs-api';
import type { JobRow } from '../jobs/queue';
import { listStatus, loadClassifier, refreshAgentLists } from './agent-lists';
import { lastReclassify, previewReclassify } from './reclassify';

async function runningJob(db: D1Database): Promise<JobRow | null> {
  return first<JobRow>(db, `SELECT * FROM jobs WHERE type = 'reclassify_downloads' AND status IN ('queued', 'running') ORDER BY created_at DESC LIMIT 1`);
}

async function status(env: Env) {
  const db = env.DB;
  const c = await loadClassifier(db);
  const since = new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
  const [lists, reclassified, job, unrecognised, totals] = await Promise.all([
    listStatus(db),
    lastReclassify(db),
    runningJob(db),
    all<{ user_agent: string; downloads: number }>(
      db,
      `SELECT user_agent, SUM(is_unique) AS downloads FROM downloads
        WHERE source = 'media' AND is_bot = 0 AND platform = 'other' AND date >= ?
        GROUP BY user_agent HAVING SUM(is_unique) > 0 ORDER BY downloads DESC LIMIT 50`,
      since,
    ),
    first<{ counted: number; other: number }>(
      db,
      `SELECT COALESCE(SUM(is_unique), 0) AS counted, COALESCE(SUM(CASE WHEN platform = 'other' THEN is_unique ELSE 0 END), 0) AS other
         FROM downloads WHERE source = 'media' AND is_bot = 0 AND date >= ?`,
      since,
    ),
  ]);
  return {
    lists,
    version: c.version,
    reclassified,
    needs_reclassify: (reclassified?.version ?? null) !== c.version,
    job: job ? jobStatus(job) : null,
    unrecognised: {
      since,
      downloads: totals?.other ?? 0,
      counted: totals?.counted ?? 0,
      // Only what the current lists still can't place (older rows may predate a list update).
      top: unrecognised
        .filter((r) => {
          const k = c.classify(r.user_agent);
          return k.platform === 'other' && !k.bot;
        })
        .slice(0, 10),
    },
  };
}

export const detectionApi = new Hono<AppEnv>()
  .get('/', async (c) => {
    c.header('Cache-Control', 'private, no-store');
    return c.json(await status(c.env));
  })

  .post('/check', requireRole('admin'), async (c) => {
    const results = await refreshAgentLists(c.env, { force: true });
    return c.json({ results, ...(await status(c.env)) });
  })

  .post('/preview', requireRole('admin'), async (c) => c.json(await previewReclassify(c.env.DB)))

  .post('/reclassify', requireRole('admin'), async (c) => {
    const body = await jsonBody<{ confirm?: boolean }>(c.req);
    if (body.confirm !== true) badRequest('Confirm the re-check first');
    if (await runningJob(c.env.DB)) conflict('Past downloads are already being re-checked');
    const user = c.var.user!;
    const jobId = await startJob(c.env, 'reclassify_downloads', { user_id: user.id }, { userId: user.id, message: 'Starting…' });
    await logEvent(c.env.DB, 'stats', 'Started re-checking past downloads with the current app and bot lists', { userId: user.id });
    return c.json({ job_id: jobId }, 202);
  });
