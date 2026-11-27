/**
 * /api/uploads: resumable R2 multipart uploads from the admin console (episode audio, backup files).
 *
 *   POST   /api/uploads                {purpose, episode_id?, filename, content_type, size} -> {id, key, part_size, parts}
 *   GET    /api/uploads/:id            -> {id, key, part_size, size, filename, parts: [{part_number, size}]}
 *   PUT    /api/uploads/:id/parts/:n   raw bytes (every part is part_size except the last)
 *   POST   /api/uploads/:id/complete   {duration_seconds?} -> audio: episode response; backup: {key}
 *   DELETE /api/uploads/:id            abort
 */
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { requireRole, roleAtLeast } from '../lib/auth';
import { all, first, run } from '../lib/db';
import { badRequest, forbidden, jsonBody, notFound } from '../lib/http';
import { getEpisode } from '../lib/podcast';
import { attachAudio, episodeResponse } from './episodes';
import { freshKey } from './core/episodes';
import { audioExtFor, audioMimeFor, r2Reader, readAudioInfo } from './core/audio-meta';
import { cleanLine } from './core/text';

export const PART_SIZE = 16 * 1024 * 1024;
const MAX_AUDIO = 2 * 1024 * 1024 * 1024;
const MAX_BACKUP = 4 * 1024 * 1024 * 1024;

interface UploadRow {
  id: string;
  r2_key: string;
  r2_upload_id: string;
  purpose: 'audio' | 'backup';
  episode_id: number | null;
  user_id: number | null;
  filename: string;
  content_type: string;
  size: number;
  part_size: number;
  created_at: string;
}

async function loadUpload(c: { env: Env; var: AppEnv['Variables'] }, id: string): Promise<UploadRow> {
  const u = await first<UploadRow>(c.env.DB, 'SELECT * FROM uploads WHERE id = ?', id);
  if (!u) notFound('Upload not found or already finished');
  const me = c.var.user!;
  if (u!.user_id !== me.id && !roleAtLeast(me.role, 'admin')) forbidden('This upload belongs to someone else');
  if (u!.purpose === 'backup' && !roleAtLeast(me.role, 'admin')) forbidden('Requires admin role');
  return u!;
}

async function partsOf(db: D1Database, id: string) {
  return all<{ part_number: number; etag: string; size: number }>(
    db,
    'SELECT part_number, etag, size FROM upload_parts WHERE upload_id = ? ORDER BY part_number',
    id,
  );
}

export const uploadsApi = new Hono<AppEnv>()
  .use('*', requireRole('editor'))

  .post('/', async (c) => {
    const body = await jsonBody<{ purpose?: string; episode_id?: number; filename?: string; content_type?: string; size?: number }>(c.req);
    const filename = cleanLine(body.filename, 255) || 'upload';
    const size = Number(body.size);
    if (!Number.isFinite(size) || size <= 0) badRequest('File size is required');
    let key: string;
    let contentType = cleanLine(body.content_type, 100);
    let episodeId: number | null = null;
    if (body.purpose === 'audio') {
      const ep = await getEpisode(c.env.DB, Number(body.episode_id));
      if (!ep) notFound('Episode not found');
      const ext = filename.toLowerCase().split('.').pop() ?? '';
      if (!['mp3', 'm4a', 'mp4', 'aac'].includes(ext) && !/audio\/(mpeg|mp3|mp4|x-m4a|aac)/.test(contentType)) {
        badRequest('Audio must be an MP3 or M4A file');
      }
      if (size > MAX_AUDIO) badRequest('Audio files are limited to 2 GB');
      contentType = audioMimeFor(filename, contentType);
      key = await freshKey(c.env.MEDIA, 'audio/', ep!.slug, audioExtFor(contentType));
      episodeId = ep!.id;
    } else if (body.purpose === 'backup') {
      if (!roleAtLeast(c.var.user!.role, 'admin')) forbidden('Requires admin role');
      if (size > MAX_BACKUP) badRequest('Backup file is too large');
      const safe = filename.replace(/[^\w.-]+/g, '_').slice(-100);
      key = `backups/uploaded-${new Date().toISOString().replace(/[:.]/g, '-')}-${safe}`;
      contentType = contentType || 'application/octet-stream';
    } else {
      badRequest('purpose must be audio or backup');
    }
    const mp = await c.env.MEDIA.createMultipartUpload(key!, {
      httpMetadata: { contentType, ...(body.purpose === 'audio' ? { cacheControl: 'public, max-age=31536000, immutable' } : {}) },
    });
    const id = crypto.randomUUID();
    await run(
      c.env.DB,
      `INSERT INTO uploads (id, r2_key, r2_upload_id, purpose, episode_id, user_id, filename, content_type, size, part_size)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      key!,
      mp.uploadId,
      body.purpose!,
      episodeId,
      c.var.user!.id,
      filename,
      contentType,
      size,
      PART_SIZE,
    );
    return c.json({ id, key: key!, part_size: PART_SIZE, size, parts: [] }, 201);
  })

  .get('/:id', async (c) => {
    const u = await loadUpload(c, c.req.param('id'));
    const parts = await partsOf(c.env.DB, u.id);
    return c.json({
      id: u.id,
      key: u.r2_key,
      purpose: u.purpose,
      episode_id: u.episode_id,
      filename: u.filename,
      size: u.size,
      part_size: u.part_size,
      parts: parts.map((p) => ({ part_number: p.part_number, size: p.size })),
    });
  })

  .put('/:id/parts/:n', async (c) => {
    const u = await loadUpload(c, c.req.param('id'));
    const n = Number(c.req.param('n'));
    const total = Math.ceil(u.size / u.part_size);
    if (!Number.isInteger(n) || n < 1 || n > total) badRequest(`Part number must be between 1 and ${total}`);
    const expected = n < total ? u.part_size : u.size - u.part_size * (total - 1);
    const data = await c.req.arrayBuffer();
    if (data.byteLength !== expected) badRequest(`Part ${n} should be ${expected} bytes, got ${data.byteLength}`);
    const part = await c.env.MEDIA.resumeMultipartUpload(u.r2_key, u.r2_upload_id).uploadPart(n, data);
    await run(
      c.env.DB,
      `INSERT INTO upload_parts (upload_id, part_number, etag, size) VALUES (?, ?, ?, ?)
       ON CONFLICT(upload_id, part_number) DO UPDATE SET etag = excluded.etag, size = excluded.size`,
      u.id,
      n,
      part.etag,
      data.byteLength,
    );
    return c.json({ part_number: n, size: data.byteLength });
  })

  .post('/:id/complete', async (c) => {
    const u = await loadUpload(c, c.req.param('id'));
    const body = await jsonBody<{ duration_seconds?: number }>(c.req).catch(() => ({}) as { duration_seconds?: number });
    const parts = await partsOf(c.env.DB, u.id);
    const total = Math.ceil(u.size / u.part_size);
    if (parts.length !== total) badRequest(`Upload incomplete: ${parts.length} of ${total} parts received`);
    const obj = await c.env.MEDIA.resumeMultipartUpload(u.r2_key, u.r2_upload_id).complete(
      parts.map((p) => ({ partNumber: p.part_number, etag: p.etag })),
    );
    await run(c.env.DB, 'DELETE FROM uploads WHERE id = ?', u.id);

    if (u.purpose === 'backup') {
      return c.json({ key: u.r2_key, size: obj.size });
    }

    // Audio: confirm the format and read the duration from the stored file. A duration measured
    // by the browser (sent by the client) wins; the server reading is the fallback.
    const info = await readAudioInfo(r2Reader(c.env.MEDIA, u.r2_key), obj.size).catch(() => null);
    if (info && info.format === 'unknown') {
      await c.env.MEDIA.delete(u.r2_key);
      badRequest('That file does not look like MP3 or M4A audio');
    }
    const clientDuration = Number(body.duration_seconds);
    const duration = Number.isFinite(clientDuration) && clientDuration > 0 ? clientDuration : (info?.duration ?? null);
    const ep = await attachAudio(
      c.env,
      u.episode_id!,
      { key: u.r2_key, size: obj.size, mime: info?.mime ?? u.content_type, duration },
      c.var.user!.id,
    );
    return c.json(await episodeResponse(c.env.DB, ep));
  })

  .delete('/:id', async (c) => {
    const u = await loadUpload(c, c.req.param('id'));
    try {
      await c.env.MEDIA.resumeMultipartUpload(u.r2_key, u.r2_upload_id).abort();
    } catch {
      /* already gone */
    }
    await run(c.env.DB, 'DELETE FROM uploads WHERE id = ?', u.id);
    return c.json({ ok: true });
  });
