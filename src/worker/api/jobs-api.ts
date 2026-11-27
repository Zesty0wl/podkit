/**
 * /api/jobs: background job status for the console (shape matches JobStatus in admin lib/hooks.ts).
 *   GET  /api/jobs?type=&episode_id=&active=1   recent jobs
 *   GET  /api/jobs/:id                           one job
 *   POST /api/jobs/:id/cancel
 */
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { requireRole } from '../lib/auth';
import { all, parseJson, type SqlValue } from '../lib/db';
import { notFound } from '../lib/http';
import { logEvent } from '../lib/events';
import { cancelJob, getJob, type JobRow } from '../jobs/queue';

export function jobStatus(j: JobRow) {
  return {
    id: j.id,
    type: j.type,
    status: j.status,
    progress: j.progress,
    message: j.message,
    result: parseJson<unknown>(j.result, null),
    error: j.error,
    episode_id: j.episode_id,
    created_at: j.created_at,
    updated_at: j.updated_at,
  };
}

export const jobsApi = new Hono<AppEnv>()
  .get('/', requireRole('report'), async (c) => {
    const where: string[] = [];
    const params: SqlValue[] = [];
    const type = c.req.query('type');
    const ep = c.req.query('episode_id');
    if (type) {
      where.push('type = ?');
      params.push(type);
    }
    if (ep) {
      where.push('episode_id = ?');
      params.push(Number(ep));
    }
    if (c.req.query('active')) where.push(`status IN ('queued','running')`);
    const limit = Math.min(100, Number(c.req.query('limit') ?? 20) || 20);
    const rows = await all<JobRow>(
      c.env.DB,
      `SELECT * FROM jobs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`,
      ...params,
      limit,
    );
    return c.json({ jobs: rows.map(jobStatus) });
  })

  .get('/:id', requireRole('report'), async (c) => {
    const j = await getJob(c.env.DB, c.req.param('id'));
    if (!j) notFound('Job not found');
    c.header('Cache-Control', 'no-store');
    return c.json(jobStatus(j!));
  })

  .post('/:id/cancel', requireRole('editor'), async (c) => {
    const j = await getJob(c.env.DB, c.req.param('id'));
    if (!j) notFound('Job not found');
    await cancelJob(c.env, j!.id);
    await logEvent(c.env.DB, 'jobs', `${c.var.user!.username} cancelled a ${j!.type} job`, { userId: c.var.user!.id, data: { jobId: j!.id } });
    return c.json(jobStatus((await getJob(c.env.DB, j!.id))!));
  });
