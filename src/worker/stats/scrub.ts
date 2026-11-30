/**
 * The listener-privacy scrub (see privacy.ts).
 *
 * Two passes, both bounded and safe to repeat:
 *  1. Fill: rows without a listener ID (listener = '') get one, plus their network, computed from
 *     the stored IP and user agent. New downloads get both when they are recorded, so this only
 *     finds rows from before migration 0007, imported Docker rows and restored backups. YouTube rows
 *     get the listener 'youtube' and no network, and lose their placeholder IP.
 *  2. Blank: rows older than IP_RETENTION_HOURS lose their raw IP (ip = ''). Only rows that already
 *     have a listener ID are blanked, so the ID is always computed from the real address first.
 *
 * The 5-minute cron runs both passes on small batches (scrubCron). When it finds a large backlog
 * (the first run after migration 0007, or a big import), it starts the `privacy_backfill` job
 * instead, which works through it a few thousand rows per durable Workflow step and can resume
 * after an interruption.
 */
import { first } from '../lib/db';
import { logEvent } from '../lib/events';
import { startJob } from '../jobs/queue';
import type { JobHandler } from '../jobs/types';
import { IP_RETENTION_HOURS, YOUTUBE_LISTENER, ipCutoff, listenerHash, networkOf } from './privacy';

/** Rows the backfill job fills per durable step. */
export const FILL_BATCH = 2500;
/** Rows whose IP one pass may blank. */
export const BLANK_BATCH = 5000;
/** Backlog above which the cron hands the work to the backfill job. */
export const CRON_FILL_LIMIT = 1000;
/** Rows per UPDATE statement (the values travel as one JSON parameter). */
const UPDATE_CHUNK = 500;

export const BACKFILL_JOB = 'privacy_backfill';

/** Give up to `limit` rows without a listener ID their listener and network. Returns rows changed. */
export async function fillListeners(db: D1Database, secret: string, limit = FILL_BATCH): Promise<number> {
  const youtube = await db
    .prepare(
      `UPDATE downloads SET listener = ?, network = '', ip = ''
        WHERE id IN (SELECT id FROM downloads WHERE listener = '' AND source = 'youtube' LIMIT ?)`,
    )
    .bind(YOUTUBE_LISTENER, limit)
    .run();
  let changed = youtube.meta.changes ?? 0;
  const left = limit - changed;
  if (left <= 0) return changed;

  const rows = (
    await db
      .prepare(`SELECT id, ip, user_agent FROM downloads WHERE listener = '' AND source <> 'youtube' LIMIT ?`)
      .bind(left)
      .all<{ id: number; ip: string; user_agent: string }>()
  ).results;
  if (!rows.length) return changed;
  const values = await Promise.all(
    rows.map(async (r) => ({ i: r.id, l: await listenerHash(r.ip ?? '', r.user_agent ?? '', secret), n: networkOf(r.ip ?? '') })),
  );
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < values.length; i += UPDATE_CHUNK) {
    stmts.push(
      db
        .prepare(
          // "+downloads.listener" keeps SQLite on the primary key: with the listener index it would
          // scan every unfilled row once per JSON entry.
          `UPDATE downloads SET listener = json_extract(j.value, '$.l'), network = json_extract(j.value, '$.n')
             FROM json_each(?) AS j
            WHERE downloads.id = json_extract(j.value, '$.i') AND +downloads.listener = ''`,
        )
        .bind(JSON.stringify(values.slice(i, i + UPDATE_CHUNK))),
    );
  }
  for (const r of await db.batch(stmts)) changed += r.meta.changes ?? 0;
  return changed;
}

/** Blank the raw IP of up to `limit` rows recorded more than IP_RETENTION_HOURS before `now`. */
export async function blankOldIps(db: D1Database, now: Date = new Date(), limit = BLANK_BATCH): Promise<number> {
  const res = await db
    .prepare(
      `UPDATE downloads SET ip = '' WHERE id IN (
         SELECT id FROM downloads WHERE ip <> '' AND ts < ? AND listener <> '' LIMIT ?)`,
    )
    .bind(ipCutoff(now), limit)
    .run();
  return res.meta.changes ?? 0;
}

/** Rows still waiting for a listener ID (counted up to `cap`). */
export async function listenerBacklog(db: D1Database, cap = 1_000_000): Promise<number> {
  const r = await first<{ n: number }>(db, `SELECT COUNT(*) AS n FROM (SELECT 1 FROM downloads WHERE listener = '' LIMIT ?)`, cap);
  return r?.n ?? 0;
}

async function backfillRunning(db: D1Database): Promise<boolean> {
  return !!(await first(db, `SELECT id FROM jobs WHERE type = ? AND status IN ('queued', 'running') LIMIT 1`, BACKFILL_JOB));
}

/** Start the backfill job unless one is already queued or running. Returns the new job's id, if any. */
export async function startBackfill(env: Env, userId: number | null = null): Promise<string | null> {
  if (await backfillRunning(env.DB)) return null;
  return startJob(env, BACKFILL_JOB, { user_id: userId }, { userId, message: 'Adding listener IDs to past downloads' });
}

/** The 5-minute cron task. */
export async function scrubCron(env: Env, now: Date): Promise<void> {
  const db = env.DB;
  const backlog = await listenerBacklog(db, CRON_FILL_LIMIT + 1);
  if (backlog > CRON_FILL_LIMIT) await startBackfill(env);
  else if (backlog) await fillListeners(db, env.SECRET_KEY, CRON_FILL_LIMIT);
  await blankOldIps(db, now);
}

/**
 * The privacy_backfill job: fills listener IDs and blanks IPs past the retention window, a batch per
 * durable step, until nothing is left. Each step selects its rows by state (listener = '', or an IP
 * older than the window), so a repeated or resumed step does no harm.
 */
export const privacyBackfillJob: JobHandler = async ({ env, step, progress, params }) => {
  const db = env.DB;
  const total = await step.do('count', async () => listenerBacklog(db));
  let filled = 0;
  let blanked = 0;
  // A generous ceiling: 10 million rows at FILL_BATCH a step.
  for (let i = 0; i < 4000; i++) {
    const r = await step.do(`batch ${i}`, async () => {
      const f = await fillListeners(db, env.SECRET_KEY, FILL_BATCH);
      const b = await blankOldIps(db, new Date(), BLANK_BATCH);
      const done = filled + f;
      await progress(total ? Math.min(0.99, done / total) : 0.5, `Added listener IDs to ${done.toLocaleString('en-GB')} of ${total.toLocaleString('en-GB')} downloads`);
      return { f, b };
    });
    filled += r.f;
    blanked += r.b;
    if (r.f < FILL_BATCH && r.b < BLANK_BATCH) break;
  }
  const result = { filled, blanked };
  await step.do('record', async () => {
    await logEvent(
      db,
      'privacy',
      `Added listener IDs to ${filled.toLocaleString('en-GB')} past downloads and deleted IP addresses older than ${IP_RETENTION_HOURS} hours from ${blanked.toLocaleString('en-GB')}`,
      { data: result, userId: Number(params.user_id) || null },
    );
    return null;
  });
  return result;
};

/** Test and maintenance helper: run both passes until nothing is left. */
export async function scrubAll(db: D1Database, secret: string, now: Date = new Date()): Promise<{ filled: number; blanked: number }> {
  let filled = 0;
  let blanked = 0;
  for (;;) {
    const f = await fillListeners(db, secret, FILL_BATCH);
    const b = await blankOldIps(db, now, BLANK_BATCH);
    filled += f;
    blanked += b;
    if (!f && !b) return { filled, blanked };
  }
}
