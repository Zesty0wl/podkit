/** Small text and formatting helpers for the public site. */
import { parseUtc, zonedParts } from '../lib/time';

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©', reg: '®', trade: '™', middot: '·', bull: '•',
  eacute: 'é', egrave: 'è', uuml: 'ü', ouml: 'ö', auml: 'ä', pound: '£', euro: '€', times: '×',
};

/** Decode HTML entities in text taken out of HTML. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

/** HTML -> plain text (tags removed, entities decoded, whitespace collapsed). */
export function htmlToText(html: string | null | undefined): string {
  if (!html) return '';
  const noBlocks = html.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  // Block-level tags separate words; inline tags (<em>, <a>, ...) do not.
  const text = noBlocks
    .replace(/<\/?(?:p|div|br|hr|li|ul|ol|h[1-6]|blockquote|tr|td|th|table|section|article|figure|figcaption|dt|dd|pre)\b[^>]*>/gi, ' ')
    .replace(/<[^>]*>/g, '');
  return decodeEntities(text).replace(/\s+/g, ' ').trim();
}

/** Clip text on a word boundary with an ellipsis. */
export function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const sp = cut.lastIndexOf(' ');
  return (sp > limit * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,.;:—–-]+$/, '') + '…';
}

/** "4:12" or "1:04:12". */
export function clock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

/** "1 hr 34 min" / "42 min". */
export function humanDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return '';
  const mins = Math.max(1, Math.round(seconds / 60));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} hr ${m} min` : `${h} hr`;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "27 November 2026" (or "27 Nov 2026" when short) in the show's time zone. */
export function showDate(iso: string | null | undefined, tz: string, short = false): string {
  const d = parseUtc(iso);
  if (!d) return '';
  let p;
  try {
    p = zonedParts(d, tz || 'Europe/London');
  } catch {
    p = zonedParts(d, 'UTC');
  }
  const month = MONTHS[p.month - 1];
  return `${p.day} ${short ? month.slice(0, 3) : month} ${p.year}`;
}

export function showYear(iso: string | null | undefined, tz: string): string {
  const d = parseUtc(iso);
  if (!d) return '';
  try {
    return String(zonedParts(d, tz || 'Europe/London').year);
  } catch {
    return String(d.getUTCFullYear());
  }
}

/** Safe JSON for a <script type="application/ld+json"> or JSON data block. */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** Only http(s) URLs (or site-relative paths) are allowed into href/src attributes. */
export function safeUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const u = url.trim();
  if (/^https?:\/\//i.test(u)) return u;
  if (/^\/(?!\/)/.test(u)) return u;
  return null;
}

export function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
