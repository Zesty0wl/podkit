/**
 * Media upload endpoints for the Docker PodKit import. Files keep their old relative paths as R2
 * keys, so /media/<key> and /cdn/<key> URLs keep working. Large files go through R2 multipart
 * uploads in fixed-size parts (R2 needs equal parts apart from the last), which the importer can
 * resume after an interruption. Every object records the source file's SHA-256 and mtime in its
 * custom metadata, which the importer compares to skip files that are already here.
 */
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { AppEnv } from '../../types';
import { badRequest, jsonBody } from '../../lib/http';
import { PRIVATE_PREFIXES } from '../../media/routes';

export const PART_SIZE = 32 * 1024 * 1024; // what the importer uses; any size 5 MiB..MAX_PART_BYTES works
export const MAX_PART_BYTES = 50 * 1024 * 1024;
export const MIN_PART_BYTES = 5 * 1024 * 1024;

/** Validate an R2 key taken from a bundle (relative path, no traversal, not a private prefix). */
export function checkKey(key: unknown): string {
  if (typeof key !== 'string' || !key || new TextEncoder().encode(key).byteLength > 1024) badRequest('Invalid media key');
  if (key.startsWith('/') || key.includes('\\') || /[\u0000-\u001f\u007f]/.test(key)) badRequest(`Invalid media key: ${key}`);
  if (key.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) badRequest(`Invalid media key: ${key}`);
  if (PRIVATE_PREFIXES.some((p) => key.startsWith(p))) badRequest(`Media key is in a private folder: ${key}`);
  return key;
}

function meta(h: { sha256?: unknown; mtime?: unknown }): Record<string, string> {
  const m: Record<string, string> = { imported: 'docker' };
  if (typeof h.sha256 === 'string' && /^[0-9a-f]{64}$/.test(h.sha256)) m.sha256 = h.sha256;
  if (h.mtime !== undefined && h.mtime !== null && /^\d{1,12}$/.test(String(h.mtime))) m.mtime = String(h.mtime);
  return m;
}

function contentType(v: unknown): string {
  return typeof v === 'string' && /^[\w.+-]+\/[\w.+-]+(;\s*charset=[\w-]+)?$/i.test(v) ? v : 'application/octet-stream';
}

function bodyLength(req: Request, max: number): number {
  const len = Number(req.headers.get('Content-Length'));
  if (!req.body || !req.headers.has('Content-Length') || !Number.isFinite(len) || len < 0) {
    throw new HTTPException(411, { message: 'Content-Length is required' });
  }
  if (len > max) throw new HTTPException(413, { message: `Body too large (max ${max} bytes)` });
  return len;
}

export const importMediaApi = new Hono<AppEnv>()
  // Listing with sizes and checksums, so the importer can skip what is already uploaded.
  .get('/list', async (c) => {
    const cursor = c.req.query('cursor') || undefined;
    const prefix = c.req.query('prefix') || undefined;
    const r = await c.env.MEDIA.list({ cursor, prefix, limit: 1000, include: ['customMetadata'] });
    return c.json({
      objects: r.objects.map((o) => ({ key: o.key, size: o.size, etag: o.etag, sha256: o.customMetadata?.sha256 ?? null })),
      cursor: r.truncated ? r.cursor : null,
    });
  })

  // Small files: one request. Headers: Content-Type, Content-Length, X-Sha256, X-Mtime.
  .put('/object', async (c) => {
    const key = checkKey(c.req.query('key'));
    const len = bodyLength(c.req.raw, MAX_PART_BYTES);
    const sha256 = c.req.header('X-Sha256')?.toLowerCase();
    const customMetadata = meta({ sha256, mtime: c.req.header('X-Mtime') });
    const obj = await c.env.MEDIA.put(key, c.req.raw.body, {
      httpMetadata: { contentType: contentType(c.req.header('Content-Type')) },
      customMetadata,
      ...(customMetadata.sha256 ? { sha256: customMetadata.sha256 } : {}),
    });
    if (!obj || obj.size !== len) badRequest(`Upload of ${key} was incomplete`);
    return c.json({ key, size: obj.size, etag: obj.etag });
  })

  .post('/multipart/create', async (c) => {
    const b = await jsonBody<{ key?: string; content_type?: string; sha256?: string; mtime?: number }>(c.req);
    const key = checkKey(b.key);
    const up = await c.env.MEDIA.createMultipartUpload(key, {
      httpMetadata: { contentType: contentType(b.content_type) },
      customMetadata: meta(b),
    });
    return c.json({ key, upload_id: up.uploadId });
  })

  .put('/multipart/part', async (c) => {
    const key = checkKey(c.req.query('key'));
    const uploadId = c.req.query('upload_id');
    const part = Number(c.req.query('part'));
    if (!uploadId) badRequest('upload_id is required');
    if (!Number.isInteger(part) || part < 1 || part > 10000) badRequest('part must be 1-10000');
    bodyLength(c.req.raw, MAX_PART_BYTES);
    const up = c.env.MEDIA.resumeMultipartUpload(key, uploadId);
    try {
      const r = await up.uploadPart(part, c.req.raw.body!);
      return c.json({ part_number: r.partNumber, etag: r.etag });
    } catch (err) {
      // Unknown/expired upload ids surface here; the importer then starts the file again.
      return c.json({ error: `Part upload failed: ${String((err as Error).message ?? err)}`, restart: true }, 409);
    }
  })

  .post('/multipart/complete', async (c) => {
    const b = await jsonBody<{ key?: string; upload_id?: string; parts?: { part_number: number; etag: string }[]; size?: number }>(c.req);
    const key = checkKey(b.key);
    if (!b.upload_id || !Array.isArray(b.parts) || !b.parts.length) badRequest('upload_id and parts are required');
    const parts = b.parts
      .map((p) => ({ partNumber: Number(p.part_number), etag: String(p.etag) }))
      .sort((a, z) => a.partNumber - z.partNumber);
    try {
      const obj = await c.env.MEDIA.resumeMultipartUpload(key, b.upload_id).complete(parts);
      if (typeof b.size === 'number' && obj.size !== b.size) {
        await c.env.MEDIA.delete(key);
        badRequest(`${key}: uploaded ${obj.size} bytes, expected ${b.size}; deleted, upload it again`);
      }
      return c.json({ key, size: obj.size, etag: obj.etag });
    } catch (err) {
      if (err instanceof HTTPException) throw err;
      return c.json({ error: `Completing ${key} failed: ${String((err as Error).message ?? err)}`, restart: true }, 409);
    }
  })

  .post('/multipart/abort', async (c) => {
    const b = await jsonBody<{ key?: string; upload_id?: string }>(c.req);
    const key = checkKey(b.key);
    if (!b.upload_id) badRequest('upload_id is required');
    try {
      await c.env.MEDIA.resumeMultipartUpload(key, b.upload_id).abort();
    } catch {
      /* already gone */
    }
    return c.json({ ok: true });
  });
