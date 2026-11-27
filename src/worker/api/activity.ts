/**
 * /api/activity: the app's event log (replaces Docker PodKit's container/processor log views).
 *   GET /api/activity?source=&level=&q=&before=<id>&limit=50
 *   -> { events: [...], sources: string[], next_before: number | null }
 * `level` is a minimum: warn shows warn + error.
 * Sign-in events (source `auth`: failed attempts with IPs and the names people tried) are for admins only.
 */
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { requireRole } from '../lib/auth';
import { all, parseJson, type SqlValue } from '../lib/db';

const LEVELS = ['debug', 'info', 'warn', 'error'];
const ADMIN_ONLY_SOURCES = ['auth'];

export const activityApi = new Hono<AppEnv>().get('/', requireRole('report'), async (c) => {
  const where: string[] = [];
  const params: SqlValue[] = [];
  const source = c.req.query('source');
  const level = c.req.query('level');
  const q = (c.req.query('q') ?? '').trim();
  const before = Number(c.req.query('before') ?? 0);
  const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') ?? 50) || 50));
  const hidden = c.var.user!.role === 'admin' ? [] : ADMIN_ONLY_SOURCES;
  if (hidden.length) {
    where.push(`e.source NOT IN (${hidden.map(() => '?').join(',')})`);
    params.push(...hidden);
  }
  if (source) {
    where.push('e.source = ?');
    params.push(source);
  }
  if (level && LEVELS.includes(level)) {
    const allowed = LEVELS.slice(LEVELS.indexOf(level));
    where.push(`e.level IN (${allowed.map(() => '?').join(',')})`);
    params.push(...allowed);
  }
  if (q) {
    where.push('e.message LIKE ?');
    params.push(`%${q}%`);
  }
  if (before > 0) {
    where.push('e.id < ?');
    params.push(before);
  }
  const rows = await all<{ id: number; ts: string; level: string; source: string; message: string; data: string | null; user_id: number | null; username: string | null }>(
    c.env.DB,
    `SELECT e.id, e.ts, e.level, e.source, e.message, e.data, e.user_id, u.username
       FROM events e LEFT JOIN users u ON u.id = e.user_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY e.id DESC LIMIT ?`,
    ...params,
    limit + 1,
  );
  const sources = (await all<{ source: string }>(c.env.DB, 'SELECT DISTINCT source FROM events ORDER BY source')).filter((s) => !hidden.includes(s.source));
  const page = rows.slice(0, limit);
  return c.json({
    events: page.map((r) => ({ ...r, data: parseJson<unknown>(r.data, null) })),
    sources: sources.map((s) => s.source),
    next_before: rows.length > limit ? page[page.length - 1].id : null,
  });
});
