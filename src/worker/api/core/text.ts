/** Small text helpers shared by the core admin API. */

/** Remove control characters (keeps tab, LF, CR), as Docker PodKit's sanitize_text_input did. */
export function sanitizeText(v: unknown): string {
  if (typeof v !== 'string') return '';
  return v.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
}

/** Trimmed single-line string, capped in length. */
export function cleanLine(v: unknown, max = 500): string {
  return sanitizeText(v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
}

/** URL-friendly ASCII slug (port of utils.generate_slug). */
export function slugify(text: string): string {
  const ascii = text.normalize('NFKD').replace(/[^\x00-\x7F]/g, '');
  const s = ascii
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/[-\s]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s.slice(0, 120).replace(/-+$/, '');
}

/** https:// origin without a trailing slash (port of utils.normalize_base_url). Empty stays empty. */
export function normaliseBaseUrl(url: unknown): string {
  let u = typeof url === 'string' ? url.trim() : '';
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  else if (/^http:\/\//i.test(u) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(u)) u = 'https://' + u.slice(7);
  return u.replace(/\/+$/, '');
}

/** True for an absolute http(s) URL. */
export function isHttpUrl(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Optional URL field: '' or a valid http(s) URL. */
export function optionalUrl(v: unknown, field: string, fail: (msg: string) => never): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) return '';
  if (!isHttpUrl(s)) fail(`${field} must be a full http(s) URL`);
  return s;
}

/** Convert basic HTML to plain text (port of utils.html_to_text). */
export function htmlToText(html: string, maxLen?: number): string {
  if (!html) return '';
  let s = html.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '');
  s = s.replace(/<\s*br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h[1-6])>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeEntities(s).replace(/\s+/g, ' ').trim();
  if (maxLen && s.length > maxLen) s = s.slice(0, maxLen).replace(/\s+\S*$/, '') + '...';
  return s;
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

export function intOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

export function bool(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true' || v === 'on';
}

/** Random lower-case suffix for unique object keys. */
export function shortId(len = 6): string {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
