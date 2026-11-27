/**
 * Response headers for public pages: security headers matching what the Docker deployment sent
 * (HSTS, nosniff, frame denial), a Content-Security-Policy built from the show's configured
 * third parties, and caching with ETags.
 */

export interface CspSources {
  scripts: string[];
  connect: string[];
  frames: string[];
  styles: string[];
  fonts: string[];
}

export function emptySources(): CspSources {
  return { scripts: [], connect: [], frames: [], styles: [], fonts: [] };
}

/** Origin of an https URL, or null. */
export function originOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

const uniq = (xs: string[]) => [...new Set(xs.filter(Boolean))].join(' ');

/** sha256 hashes of the (fixed) inline scripts we allow, filled in by the layout. */
export function buildCsp(src: CspSources, opts: { embed: boolean; scriptHashes: string[] }): string {
  const directives = [
    `default-src 'self'`,
    `script-src 'self' ${uniq([...opts.scriptHashes.map((h) => `'${h}'`), ...src.scripts])}`.trim(),
    // Inline <style> carries the theme tokens and the admin's custom CSS.
    `style-src 'self' 'unsafe-inline' ${uniq(src.styles)}`.trim(),
    `img-src 'self' data: https:`,
    `media-src 'self' https:`,
    `font-src 'self' data: ${uniq(src.fonts)}`.trim(),
    `connect-src 'self' ${uniq(src.connect)}`.trim(),
    src.frames.length ? `frame-src ${uniq(src.frames)}` : `frame-src 'none'`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `form-action 'self'`,
    opts.embed ? `frame-ancestors *` : `frame-ancestors 'self'`,
  ];
  return directives.join('; ');
}

export function securityHeaders(headers: Headers, opts: { embed?: boolean; csp?: string }): void {
  headers.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  headers.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  if (!opts.embed) headers.set('X-Frame-Options', 'SAMEORIGIN'); // the admin console previews the site in a frame
  if (opts.csp) headers.set('Content-Security-Policy', opts.csp);
}

async function sha1Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Base64(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s);
}

export interface PageResponseOptions {
  status?: number;
  embed?: boolean;
  csp?: string;
  /** Cache-Control value; defaults to a short public cache. */
  cache?: string;
  contentType?: string;
  extraHeaders?: Record<string, string>;
}

/**
 * Build a response with a strong ETag and honour If-None-Match (304). HTML is cached briefly
 * (60 s, then revalidated in the background), so edits in the admin console show up quickly.
 */
export async function pageResponse(req: Request, body: string, opts: PageResponseOptions = {}): Promise<Response> {
  const status = opts.status ?? 200;
  const headers = new Headers({
    'Content-Type': opts.contentType ?? 'text/html; charset=utf-8',
    'Cache-Control': opts.cache ?? (status === 200 ? 'public, max-age=60, stale-while-revalidate=300' : 'public, max-age=30'),
    Vary: 'Accept-Encoding',
  });
  securityHeaders(headers, { embed: opts.embed, csp: opts.csp });
  for (const [k, v] of Object.entries(opts.extraHeaders ?? {})) headers.set(k, v);
  if (status === 200) {
    const etag = `"${await sha1Hex(body)}"`;
    headers.set('ETag', etag);
    const inm = req.headers.get('If-None-Match');
    if (inm && inm.split(',').some((t) => t.trim().replace(/^W\//, '') === etag)) {
      return new Response(null, { status: 304, headers });
    }
  }
  return new Response(req.method === 'HEAD' ? null : body, { status, headers });
}
