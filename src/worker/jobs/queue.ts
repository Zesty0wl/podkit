/** Start background jobs and read their status. */
import { first, run } from '../lib/db';

export interface JobRow {
  id: string;
  type: string;
  status: 'queued' | 'running' | 'done' | 'error' | 'cancelled';
  progress: number;
  message: string;
  params: string;
  result: string | null;
  error: string | null;
  episode_id: number | null;
  user_id: number | null;
  created_at: string;
  updated_at: string;
}

export async function startJob(
  env: Env,
  type: string,
  params: Record<string, unknown> = {},
  opts: { episodeId?: number | null; userId?: number | null; message?: string } = {},
): Promise<string> {
  const jobId = crypto.randomUUID();
  await run(
    env.DB,
    'INSERT INTO jobs (id, type, status, message, params, episode_id, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
    jobId,
    type,
    'queued',
    opts.message ?? '',
    JSON.stringify(params),
    opts.episodeId ?? null,
    opts.userId ?? null,
  );
  await env.JOBS.create({ id: jobId, params: { jobId, type, params } });
  return jobId;
}

export async function getJob(db: D1Database, id: string): Promise<JobRow | null> {
  return first<JobRow>(db, 'SELECT * FROM jobs WHERE id = ?', id);
}

/** Cancel a job: mark it and terminate the Workflow instance if it is still running. */
export async function cancelJob(env: Env, id: string): Promise<void> {
  await run(env.DB, `UPDATE jobs SET status = 'cancelled', updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ? AND status IN ('queued','running')`, id);
  try {
    const inst = await env.JOBS.get(id);
    await inst.terminate();
  } catch {
    /* already finished */
  }
}

/** Deliver an external event (e.g. a webhook) to a waiting job. */
export async function sendJobEvent(env: Env, id: string, type: string, payload: unknown): Promise<void> {
  const inst = await env.JOBS.get(id);
  await inst.sendEvent({ type, payload });
}
