/**
 * Public media delivery from R2: /media/<key> and the legacy /cdn/<key>.
 *
 * - Streams the R2 body (never buffers), with single byte ranges (206/416), ETag and
 *   Last-Modified validators (304/412), CORS * and nosniff/sandbox headers.
 * - Audio requests are recorded for the stats after the response starts (ctx.waitUntil).
 * - /cdn/<key> serves the same file and counts the same way. Docker PodKit 302'd /media to /cdn so
 *   nginx could cache audio behind Cloudflare; apps, embeds and oEmbed thumbnails may still hold
 *   /cdn URLs. A redirect would cost a second billed Worker request and a round trip for every
 *   play, and nothing caches in front of the Worker any more, so we serve directly. Old /cdn hits
 *   were never counted because each one followed a counted /media hit; now a /cdn hit is the only
 *   request the listener makes, so it must count.
 *
 * Caching: there is no CDN cache in front of a Worker route, so every request reaches us. Audio
 * is `private` (browsers may keep it for a day; shared caches and proxies must not, or listens
 * from different people would be hidden). Images, transcripts and other files are public for a
 * week with revalidation.
 *
 * Keys under PRIVATE_PREFIXES (backups, temporary uploads) and objects with customMetadata
 * private=1 are never served.
 *
 * Thumbnails: a missing <name>_thumb.webp is made from <name>.jpg|.png|.jpeg|.webp with the Images
 * binding (280 px wide, WebP), served, and stored in R2 (ctx.waitUntil) so the next request is a
 * plain R2 read. If the transform fails the original is served. Failures and missing originals
 * are remembered per isolate for ten minutes, so a missing thumbnail costs at most one original
 * lookup and one transform attempt.
 */
import { Hono, type Context } from 'hono';
import type { AppEnv } from '../types';
import { clientIp } from '../lib/http';
import { isAudioKey, recordDownload } from '../stats/counting';
import { parseRange, resolveRange } from './range';

export const PRIVATE_PREFIXES = ['backups/', '_private/', 'private/', 'tmp/', 'imports/'];

const TYPES: Record<string, string> = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  wav: 'audio/wav',
  flac: 'audio/flac',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  vtt: 'text/vtt; charset=utf-8',
  srt: 'application/x-subrip; charset=utf-8',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  html: 'text/plain; charset=utf-8', // never render uploaded HTML on the admin origin
  pdf: 'application/pdf',
};

function contentType(key: string, obj: R2Object): string {
  const ext = key.toLowerCase().split('.').pop() ?? '';
  return TYPES[ext] ?? obj.httpMetadata?.contentType ?? 'application/octet-stream';
}

function decodeKey(path: string, prefix: string): string | null {
  const raw = path.slice(prefix.length);
  if (!raw) return null;
  try {
    const key = raw.split('/').map(decodeURIComponent).join('/');
    if (!key || key.startsWith('/') || key.split('/').some((s) => s === '..' || s === '.')) return null;
    if (PRIVATE_PREFIXES.some((p) => key.startsWith(p))) return null;
    return key;
  } catch {
    return null;
  }
}

function baseHeaders(key: string, obj: R2Object, audio: boolean): Headers {
  const h = new Headers();
  h.set('Content-Type', contentType(key, obj));
  h.set('Accept-Ranges', 'bytes');
  h.set('ETag', obj.httpEtag);
  h.set('Last-Modified', obj.uploaded.toUTCString());
  h.set('Cache-Control', audio ? 'private, max-age=86400, no-transform' : 'public, max-age=604800, must-revalidate');
  h.set('Access-Control-Allow-Origin', '*');
  h.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified');
  h.set('X-Content-Type-Options', 'nosniff');
  // Media is served from the admin's origin: never let an uploaded file run script there.
  h.set('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox");
  h.set('Cross-Origin-Resource-Policy', 'cross-origin');
  if (obj.httpMetadata?.contentDisposition) h.set('Content-Disposition', obj.httpMetadata.contentDisposition);
  return h;
}

/** Strong/weak ETag comparison for If-None-Match (weak comparison, as RFC 9110 requires). */
function etagMatches(header: string, etag: string): boolean {
  const strip = (s: string) => s.trim().replace(/^W\//, '');
  return header.split(',').some((t) => t.trim() === '*' || strip(t) === strip(etag));
}

/** Evaluate If-None-Match / If-Modified-Since. True means "not modified". */
function notModified(req: Request, obj: R2Object): boolean {
  const inm = req.headers.get('If-None-Match');
  if (inm) return etagMatches(inm, obj.httpEtag);
  const ims = req.headers.get('If-Modified-Since');
  if (ims) {
    const t = Date.parse(ims);
    // HTTP dates have one-second precision.
    return !Number.isNaN(t) && Math.floor(obj.uploaded.getTime() / 1000) <= Math.floor(t / 1000);
  }
  return false;
}

/** If-Match / If-Unmodified-Since failures (412). */
function preconditionFailed(req: Request, obj: R2Object): boolean {
  const im = req.headers.get('If-Match');
  if (im) return !im.split(',').some((t) => t.trim() === '*' || t.trim() === obj.httpEtag);
  const ius = req.headers.get('If-Unmodified-Since');
  if (ius) {
    const t = Date.parse(ius);
    return !Number.isNaN(t) && Math.floor(obj.uploaded.getTime() / 1000) > Math.floor(t / 1000);
  }
  return false;
}

/** If-Range: serve the range only if the validator still matches. */
function ifRangeOk(req: Request, obj: R2Object): boolean {
  const v = req.headers.get('If-Range');
  if (!v) return true;
  if (v.trim().startsWith('"') || v.trim().startsWith('W/')) return v.trim() === obj.httpEtag;
  const t = Date.parse(v);
  return !Number.isNaN(t) && Math.floor(obj.uploaded.getTime() / 1000) <= Math.floor(t / 1000);
}

function notFoundResponse(): Response {
  return new Response('Not found', {
    status: 404,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' },
  });
}

const CONDITIONAL_HEADERS = ['If-None-Match', 'If-Modified-Since', 'If-Match', 'If-Unmodified-Since', 'If-Range'];

async function serve(c: Context<AppEnv>, prefix: '/media/' | '/cdn/'): Promise<Response> {
  const key = decodeKey(new URL(c.req.url).pathname, prefix);
  if (!key) return notFoundResponse();
  const res = await serveObject(c, key);
  if (res.status === 404 && THUMB_RE.test(key) && (c.req.method === 'GET' || c.req.method === 'HEAD')) return serveMissingThumb(c, key);
  return res;
}

async function serveObject(c: Context<AppEnv>, key: string): Promise<Response> {
  const req = c.req.raw;
  const audio = isAudioKey(key);
  const spec = parseRange(req.headers.get('Range'));
  const conditional = CONDITIONAL_HEADERS.some((h) => req.headers.has(h));

  let obj: R2Object | R2ObjectBody | null = null;
  let range: { start: number; end: number } | null = null;

  if (req.method === 'GET' && !conditional) {
    // Fast path (what podcast apps do): one R2 read, ranged by R2 itself.
    try {
      obj = await c.env.MEDIA.get(key, {
        range:
          spec.kind === 'from'
            ? { offset: spec.start, ...(spec.end !== null ? { length: spec.end - spec.start + 1 } : {}) }
            : spec.kind === 'suffix'
              ? { suffix: spec.length }
              : undefined,
      });
    } catch {
      // R2 refuses ranges past the end of the object: resolve against the real size instead.
      const h = await c.env.MEDIA.head(key);
      if (!h) return notFoundResponse();
      const r = resolveRange(spec, h.size);
      if (r === 'unsatisfiable' || !r) return rangeNotSatisfiable(key, h, audio);
      obj = await c.env.MEDIA.get(key, { range: { offset: r.start, length: r.end - r.start + 1 } });
    }
    if (!obj) return notFoundResponse();
    if (spec.kind !== 'none' && spec.kind !== 'ignored') {
      const r = resolveRange(spec, obj.size);
      if (r === 'unsatisfiable') {
        await (obj as R2ObjectBody).body?.cancel();
        return rangeNotSatisfiable(key, obj, audio);
      }
      range = r;
    }
  } else {
    // HEAD, or validators present: metadata first, then (for GET) the body.
    const head = await c.env.MEDIA.head(key);
    if (!head || head.customMetadata?.private === '1') return notFoundResponse();
    const headers = baseHeaders(key, head, audio);
    if (preconditionFailed(req, head)) return new Response(null, { status: 412, headers });
    if (notModified(req, head)) {
      headers.delete('Content-Type');
      return new Response(null, { status: 304, headers });
    }
    const r = ifRangeOk(req, head) ? resolveRange(spec, head.size) : null;
    if (r === 'unsatisfiable') return rangeNotSatisfiable(key, head, audio);
    range = r;
    if (req.method === 'HEAD') {
      headers.set('Content-Length', String(range ? range.end - range.start + 1 : head.size));
      if (range) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${head.size}`);
      return new Response(null, { status: range ? 206 : 200, headers });
    }
    obj = await c.env.MEDIA.get(key, {
      range: range ? { offset: range.start, length: range.end - range.start + 1 } : undefined,
      onlyIf: { etagMatches: head.etag },
    });
    if (!obj || !('body' in obj)) {
      // Replaced or deleted between head() and get(): let the client retry.
      return new Response('Media changed, please retry', { status: 503, headers: { 'Retry-After': '1', 'Cache-Control': 'no-store' } });
    }
  }

  const body = (obj as R2ObjectBody).body;
  if (obj.customMetadata?.private === '1') {
    await body?.cancel();
    return notFoundResponse();
  }

  const size = obj.size;
  const headers = baseHeaders(key, obj, audio);
  let status = 200;
  if (range) {
    status = 206;
    headers.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    headers.set('Content-Length', String(range.end - range.start + 1));
  } else {
    headers.set('Content-Length', String(size));
  }

  if (audio) {
    c.executionCtx.waitUntil(
      recordDownload(c.env.DB, {
        key,
        ip: clientIp(req),
        userAgent: req.headers.get('User-Agent') ?? '',
        referrer: req.headers.get('Referer') ?? '',
        // Logged with the range actually served (an ignored If-Range means the whole file).
        rangeHeader: range ? req.headers.get('Range') : null,
        size,
        cf: req.cf as Partial<IncomingRequestCfProperties> | undefined,
      }),
    );
  }

  return new Response(body, { status, headers });
}

function rangeNotSatisfiable(key: string, obj: R2Object, audio: boolean): Response {
  const headers = baseHeaders(key, obj, audio);
  headers.set('Content-Range', `bytes */${obj.size}`);
  headers.set('Content-Length', '0');
  return new Response(null, { status: 416, headers });
}

// ---------------------------------------------------------------------------
// Thumbnails generated on demand: foo.jpg -> foo_thumb.webp (see thumbKey() in lib/podcast.ts)
// ---------------------------------------------------------------------------

const THUMB_RE = /_thumb\.webp$/i;
const THUMB_WIDTH = 280;
const ORIGINAL_EXTENSIONS = ['jpg', 'png', 'jpeg', 'webp', 'JPG', 'PNG', 'JPEG'];
const IMAGE_TYPES: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

/**
 * Per-isolate memory of thumbnails we could not make: thumb key -> original key (serve the
 * original without retrying the transform) or null (no original). Keeps a missing thumbnail to
 * one original lookup and one transform attempt per isolate for ten minutes.
 */
const thumbFailures = new Map<string, { original: string | null; expires: number }>();
/** Concurrent requests for the same missing thumbnail share one generation. */
const thumbsInFlight = new Map<string, Promise<{ body: ArrayBuffer; type: string; generated: boolean } | null>>();

function thumbHeaders(type: string, length: number): Headers {
  const h = new Headers({
    'Content-Type': type,
    'Content-Length': String(length),
    'Cache-Control': 'public, max-age=604800, must-revalidate',
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'cross-origin',
  });
  return h;
}

async function findOriginal(env: Env, base: string, knownKey?: string | null): Promise<{ key: string; obj: R2ObjectBody } | null> {
  const candidates = knownKey ? [knownKey] : ORIGINAL_EXTENSIONS.map((ext) => `${base}.${ext}`);
  for (const key of candidates) {
    const obj = await env.MEDIA.get(key);
    if (obj && obj.customMetadata?.private !== '1') return { key, obj };
    if (obj) await obj.body.cancel();
  }
  return null;
}

async function makeThumb(c: Context<AppEnv>, thumb: string): Promise<{ body: ArrayBuffer; type: string; generated: boolean } | null> {
  const failed = thumbFailures.get(thumb);
  if (failed && failed.expires > Date.now()) {
    if (!failed.original) return null;
    const o = await findOriginal(c.env, '', failed.original);
    return o ? { body: await o.obj.arrayBuffer(), type: IMAGE_TYPES[o.key.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream', generated: false } : null;
  }
  const base = thumb.replace(THUMB_RE, '');
  const original = await findOriginal(c.env, base);
  const remember = (orig: string | null) => {
    if (thumbFailures.size > 500) thumbFailures.clear();
    thumbFailures.set(thumb, { original: orig, expires: Date.now() + 600_000 });
  };
  if (!original) {
    remember(null);
    return null;
  }
  const bytes = await original.obj.arrayBuffer();
  const origType = IMAGE_TYPES[original.key.split('.').pop()!.toLowerCase()] ?? original.obj.httpMetadata?.contentType ?? 'application/octet-stream';
  try {
    const stream = new Response(bytes).body!;
    const result = await c.env.IMAGES.input(stream).transform({ width: THUMB_WIDTH, fit: 'scale-down' }).output({ format: 'image/webp', quality: 82 });
    const out = await new Response(result.image()).arrayBuffer();
    if (!out.byteLength) throw new Error('empty thumbnail');
    c.executionCtx.waitUntil(
      c.env.MEDIA.put(thumb, out, { httpMetadata: { contentType: 'image/webp', cacheControl: 'public, max-age=604800' }, customMetadata: { generatedFrom: original.key } }).catch((err) =>
        console.error(JSON.stringify({ source: 'media', message: 'failed to store thumbnail', key: thumb, error: String(err) })),
      ),
    );
    return { body: out, type: 'image/webp', generated: true };
  } catch (err) {
    console.warn(JSON.stringify({ source: 'media', message: 'thumbnail transform failed; serving the original', key: thumb, error: String(err) }));
    remember(original.key);
    return { body: bytes, type: origType, generated: false };
  }
}

/** A requested _thumb.webp is missing: make it from the original (and store it), or serve the original. */
async function serveMissingThumb(c: Context<AppEnv>, thumb: string): Promise<Response> {
  let p = thumbsInFlight.get(thumb);
  if (!p) {
    p = makeThumb(c, thumb).finally(() => thumbsInFlight.delete(thumb));
    thumbsInFlight.set(thumb, p);
  }
  const made = await p;
  if (!made) return notFoundResponse();
  const headers = thumbHeaders(made.type, made.body.byteLength);
  // A fallback original must not be cached as if it were the thumbnail for long.
  if (!made.generated) headers.set('Cache-Control', 'public, max-age=300');
  return new Response(c.req.method === 'HEAD' ? null : made.body.slice(0), { status: 200, headers });
}

function preflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Range, If-None-Match, If-Modified-Since, If-Range',
      'Access-Control-Max-Age': '86400',
    },
  });
}

export const mediaRoutes = new Hono<AppEnv>()
  .on(['GET', 'HEAD'], '/media/*', (c) => serve(c, '/media/'))
  .on(['GET', 'HEAD'], '/cdn/*', (c) => serve(c, '/cdn/'))
  .options('/media/*', () => preflight())
  .options('/cdn/*', () => preflight());
