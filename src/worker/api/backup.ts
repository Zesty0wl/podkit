/**
 * /api/backup (admin): D1 snapshots in R2.
 *   GET    /api/backup                      -> { backups: BackupInfo[] }
 *   POST   /api/backup                      {include_downloads?, include_events?} -> { backup }
 *   GET    /api/backup/download?key=…       the .ndjson.gz file
 *   DELETE /api/backup?key=…
 *   POST   /api/backup/restore              {key, confirm: "RESTORE"} -> { counts, safety_backup }
 * Upload a snapshot from another install with /api/uploads (purpose "backup") first.
 */
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { requireRole, requireSession } from '../lib/auth';
import { logEvent } from '../lib/events';
import { badRequest, jsonBody, notFound } from '../lib/http';
import { createBackup, isBackupKey, listBackups, restoreBackup, RestoreError } from './core/backup';

export const backupApi = new Hono<AppEnv>()
  .use('*', requireRole('admin'))

  .get('/', async (c) => c.json({ backups: await listBackups(c.env) }))

  .post('/', async (c) => {
    const body = await jsonBody<{ include_downloads?: boolean; include_events?: boolean }>(c.req).catch(() => ({}) as Record<string, boolean>);
    const backup = await createBackup(c.env, {
      includeDownloads: body.include_downloads !== false,
      includeEvents: body.include_events !== false,
    });
    await logEvent(c.env.DB, 'backup', `${c.var.user!.username} created backup ${backup.name}`, { userId: c.var.user!.id, data: backup.counts });
    return c.json({ backup }, 201);
  })

  .get('/download', async (c) => {
    const key = c.req.query('key');
    if (!isBackupKey(key)) badRequest('Invalid backup');
    const obj = await c.env.MEDIA.get(key!);
    if (!obj) notFound('Backup not found');
    const name = key!.split('/').pop()!.replace(/[^\w.-]/g, '_');
    return new Response(obj!.body, {
      headers: {
        'Content-Type': 'application/gzip',
        'Content-Length': String(obj!.size),
        'Content-Disposition': `attachment; filename="${name}"`,
        'Cache-Control': 'no-store',
      },
    });
  })

  .delete('/', async (c) => {
    const key = c.req.query('key');
    if (!isBackupKey(key)) badRequest('Invalid backup');
    await c.env.MEDIA.delete(key!);
    await logEvent(c.env.DB, 'backup', `${c.var.user!.username} deleted backup ${key}`, { userId: c.var.user!.id });
    return c.json({ ok: true });
  })

  .post('/restore', requireSession('Restore backups'), async (c) => {
    const body = await jsonBody<{ key?: string; confirm?: string }>(c.req);
    if (!isBackupKey(body.key)) badRequest('Choose a backup to restore');
    if (body.confirm !== 'RESTORE') badRequest('Type RESTORE to confirm');
    if (!(await c.env.MEDIA.head(body.key!))) notFound('Backup not found');
    const me = c.var.user!;
    // A safety copy of the current data first, so a mistaken restore can be undone.
    const safety = await createBackup(c.env, { includeDownloads: true, includeEvents: true, label: 'before-restore' });
    try {
      const counts = await restoreBackup(c.env, body.key!);
      await logEvent(c.env.DB, 'backup', `${me.username} restored ${body.key}`, { level: 'warn', data: { counts, safety: safety.key } });
      return c.json({ counts, safety_backup: safety });
    } catch (err) {
      await logEvent(c.env.DB, 'backup', `Restore of ${body.key} failed: ${String(err)}`, { level: 'error', data: { safety: safety.key } });
      if (err instanceof RestoreError) badRequest(`${err.message}. A copy of your data from before the restore is in ${safety.name}.`);
      throw err;
    }
  });
