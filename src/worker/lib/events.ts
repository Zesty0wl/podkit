import { run } from './db';

export type EventLevel = 'debug' | 'info' | 'warn' | 'error';

/** Record an app event (shown in the admin Activity log) and mirror it to Workers Logs. */
export async function logEvent(
  db: D1Database,
  source: string,
  message: string,
  opts: { level?: EventLevel; data?: unknown; userId?: number | null } = {},
): Promise<void> {
  const level = opts.level ?? 'info';
  console[level === 'debug' ? 'log' : level](JSON.stringify({ source, message, data: opts.data }));
  try {
    await run(
      db,
      'INSERT INTO events (level, source, message, data, user_id) VALUES (?, ?, ?, ?, ?)',
      level,
      source,
      message,
      opts.data === undefined ? null : JSON.stringify(opts.data),
      opts.userId ?? null,
    );
  } catch (err) {
    console.error(JSON.stringify({ source: 'events', message: 'failed to record event', error: String(err) }));
  }
}
