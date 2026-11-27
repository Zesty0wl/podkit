import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { Hono } from 'hono';
import type { AppEnv } from '../src/worker/types';
import { mediaRoutes } from '../src/worker/media/routes';
import { loggedRange, parseRange, resolveRange } from '../src/worker/media/range';
import { clearCountingCache } from '../src/worker/stats/counting';

const app = new Hono<AppEnv>().route('/', mediaRoutes);
const SIZE = 1000;
const AUDIO = new Uint8Array(SIZE).map((_, i) => i % 251);
// 1x1 red PNG
const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='), (ch) => ch.charCodeAt(0));

async function get(path: string, init: RequestInit = {}) {
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(`https://podkit.test${path}`, init), env, ctx);
  const body = res.body ? new Uint8Array(await res.arrayBuffer()) : null;
  await waitOnExecutionContext(ctx);
  return { res, body };
}

async function rows() {
  return (await env.DB.prepare('SELECT * FROM downloads ORDER BY id').all<Record<string, unknown>>()).results;
}

beforeAll(async () => {
  await env.MEDIA.put('ep1.mp3', AUDIO, { httpMetadata: { contentType: 'audio/mpeg' } });
  await env.MEDIA.put('art.jpg', new Uint8Array([1, 2, 3]));
  await env.MEDIA.put('backups/secret.json', '{}');
  await env.MEDIA.put('hidden.mp3', AUDIO, { customMetadata: { private: '1' } });
  await env.MEDIA.put('cover.png', PNG, { httpMetadata: { contentType: 'image/png' } });
  await env.DB.prepare(
    `INSERT INTO episodes (id, title, slug, guid, audio_key, status, published_at) VALUES (1, 'Episode one', 'ep1', 'guid-1', 'ep1.mp3', 'published', '2026-11-01T05:00:00Z')`,
  ).run();
});

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM downloads').run();
  clearCountingCache();
});

describe('range parsing', () => {
  it('parses single ranges and ignores the rest', () => {
    expect(parseRange(null)).toEqual({ kind: 'none' });
    expect(parseRange('bytes=0-99')).toEqual({ kind: 'from', start: 0, end: 99 });
    expect(parseRange('bytes=10-')).toEqual({ kind: 'from', start: 10, end: null });
    expect(parseRange('bytes=-5')).toEqual({ kind: 'suffix', length: 5 });
    expect(parseRange('bytes=0-1,5-6').kind).toBe('ignored');
    expect(parseRange('items=0-1').kind).toBe('ignored');
    expect(parseRange('bytes=9-3').kind).toBe('ignored');
    expect(resolveRange(parseRange('bytes=900-5000'), 1000)).toEqual({ start: 900, end: 999 });
    expect(resolveRange(parseRange('bytes=1000-'), 1000)).toBe('unsatisfiable');
  });

  it('applies the old logging rules for probes', () => {
    expect(loggedRange(null, 1000)).toEqual({ start: 0, end: 999 });
    expect(loggedRange('bytes=0-1', 1000)).toEqual({ start: 0, end: 1 }); // allowed: player check
    expect(loggedRange('bytes=0-0', 1000)).toBeNull(); // connectivity probe
    expect(loggedRange('bytes=500-501', 1000)).toBeNull();
    expect(loggedRange('bytes=-2', 1000)).toBeNull();
    expect(loggedRange('bytes=0-2', 1000)).toEqual({ start: 0, end: 2 });
    expect(loggedRange('bytes=100-', 1000)).toEqual({ start: 100, end: 999 });
  });
});

describe('media delivery', () => {
  it('serves a whole file with the right headers', async () => {
    const { res, body } = await get('/media/ep1.mp3', { headers: { 'User-Agent': 'Overcast/3.0 (+http://overcast.fm/; iOS podcast app)' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('audio/mpeg');
    expect(res.headers.get('Content-Length')).toBe(String(SIZE));
    expect(res.headers.get('Accept-Ranges')).toBe('bytes');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(res.headers.get('Cache-Control')).toContain('private');
    expect(res.headers.get('ETag')).toBeTruthy();
    expect(body).toEqual(AUDIO);
  });

  it('serves byte ranges (206) and refuses unsatisfiable ones (416)', async () => {
    const a = await get('/media/ep1.mp3', { headers: { Range: 'bytes=0-99' } });
    expect(a.res.status).toBe(206);
    expect(a.res.headers.get('Content-Range')).toBe(`bytes 0-99/${SIZE}`);
    expect(a.res.headers.get('Content-Length')).toBe('100');
    expect(a.body).toEqual(AUDIO.slice(0, 100));

    const b = await get('/media/ep1.mp3', { headers: { Range: 'bytes=900-' } });
    expect(b.res.status).toBe(206);
    expect(b.res.headers.get('Content-Range')).toBe(`bytes 900-999/${SIZE}`);
    expect(b.body).toEqual(AUDIO.slice(900));

    const c = await get('/media/ep1.mp3', { headers: { Range: 'bytes=-10' } });
    expect(c.res.status).toBe(206);
    expect(c.res.headers.get('Content-Range')).toBe(`bytes 990-999/${SIZE}`);
    expect(c.body).toEqual(AUDIO.slice(990));

    const d = await get('/media/ep1.mp3', { headers: { Range: 'bytes=500-999999' } });
    expect(d.res.status).toBe(206);
    expect(d.res.headers.get('Content-Range')).toBe(`bytes 500-999/${SIZE}`);
    expect(d.body).toEqual(AUDIO.slice(500));

    const e = await get('/media/ep1.mp3', { headers: { Range: 'bytes=1000-' } });
    expect(e.res.status).toBe(416);
    expect(e.res.headers.get('Content-Range')).toBe(`bytes */${SIZE}`);

    const f = await get('/media/ep1.mp3', { headers: { Range: 'bytes=0-1,4-5' } });
    expect(f.res.status).toBe(200);
  });

  it('answers conditional requests with 304 and 412', async () => {
    const first = await get('/media/art.jpg');
    const etag = first.res.headers.get('ETag')!;
    expect(first.res.headers.get('Cache-Control')).toContain('public');
    expect((await get('/media/art.jpg', { headers: { 'If-None-Match': etag } })).res.status).toBe(304);
    expect((await get('/media/art.jpg', { headers: { 'If-None-Match': `W/${etag}` } })).res.status).toBe(304);
    expect((await get('/media/art.jpg', { headers: { 'If-None-Match': '"other"' } })).res.status).toBe(200);
    const future = new Date(Date.now() + 86400_000).toUTCString();
    expect((await get('/media/art.jpg', { headers: { 'If-Modified-Since': future } })).res.status).toBe(304);
    expect((await get('/media/art.jpg', { headers: { 'If-Modified-Since': 'Mon, 01 Jan 2001 00:00:00 GMT' } })).res.status).toBe(200);
    expect((await get('/media/art.jpg', { headers: { 'If-Match': '"nope"' } })).res.status).toBe(412);
    // If-Range with a stale validator: whole file
    const r = await get('/media/ep1.mp3', { headers: { Range: 'bytes=0-9', 'If-Range': '"stale"' } });
    expect(r.res.status).toBe(200);
    const r2 = await get('/media/ep1.mp3', { headers: { Range: 'bytes=0-9', 'If-Range': (await get('/media/ep1.mp3', { method: 'HEAD' })).res.headers.get('ETag')! } });
    expect(r2.res.status).toBe(206);
  });

  it('answers HEAD without a body and without counting', async () => {
    const { res, body } = await get('/media/ep1.mp3', { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Length')).toBe(String(SIZE));
    expect(body === null || body.length === 0).toBe(true);
    expect(await rows()).toHaveLength(0);
  });

  it('keeps legacy /cdn URLs working and counts them', async () => {
    const { res, body } = await get('/cdn/ep1.mp3', { headers: { 'User-Agent': 'AppleCoreMedia/1.0.0.21A329 (iPhone; U; CPU OS 17_0 like Mac OS X; en_gb)' } });
    expect(res.status).toBe(200);
    expect(body).toEqual(AUDIO);
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0].is_unique).toBe(1);
  });

  it('never serves private keys or missing files', async () => {
    expect((await get('/media/backups/secret.json')).res.status).toBe(404);
    expect((await get('/media/hidden.mp3')).res.status).toBe(404);
    expect((await get('/media/nope.mp3')).res.status).toBe(404);
    expect((await get('/media/')).res.status).toBe(404);
    expect((await get('/media/a/..%2Fep1.mp3')).res.status).toBe(404);
  });

  it('makes missing thumbnails from the original image', async () => {
    const { res, body } = await get('/media/cover_thumb.webp');
    expect(res.status).toBe(200);
    const type = res.headers.get('Content-Type');
    if (type === 'image/webp') {
      // Generated and stored for next time.
      expect(await env.MEDIA.head('cover_thumb.webp')).not.toBeNull();
    } else {
      // The Images binding could not transform it: the original is served instead.
      expect(type).toBe('image/png');
      expect(body).toEqual(PNG);
    }
    expect((await get('/media/nothing_thumb.webp')).res.status).toBe(404);
  });

  it('answers CORS preflights', async () => {
    const { res } = await get('/media/ep1.mp3', { method: 'OPTIONS' });
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('Range');
  });
});
