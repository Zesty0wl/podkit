/** Time helpers. Everything is stored in UTC; the show's timezone is used for display and day buckets. */

export function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function toIso(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Parse a stored timestamp (ISO, with or without Z) as UTC. */
export function parseUtc(s: string | null | undefined): Date | null {
  if (!s) return null;
  const norm = /[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z';
  const d = new Date(norm);
  return Number.isNaN(d.getTime()) ? null : d;
}

const partsCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = partsCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
    });
    partsCache.set(tz, f);
  }
  return f;
}

/** Wall-clock parts of `d` in time zone `tz`. */
export function zonedParts(d: Date, tz: string) {
  const p: Record<string, string> = {};
  for (const part of fmt(tz).formatToParts(d)) p[part.type] = part.value;
  return {
    year: Number(p.year), month: Number(p.month), day: Number(p.day),
    hour: Number(p.hour), minute: Number(p.minute), second: Number(p.second),
    date: `${p.year}-${p.month}-${p.day}`,
  };
}

/** UTC instant for a wall-clock time in `tz` (e.g. "2026-03-29T14:00" London -> 13:00Z). */
export function zonedToUtc(local: string, tz: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(local);
  if (!m) throw new Error(`Bad local time: ${local}`);
  const [, y, mo, d, h, mi, s] = m;
  const guess = Date.UTC(+y, +mo - 1, +d, +h, +mi, +(s ?? 0));
  // Two passes handle DST transitions.
  let ts = guess;
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(new Date(ts), tz);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    ts = ts - (asUtc - guess);
  }
  return new Date(ts);
}

/** RFC 2822 date for RSS. */
export function rfc2822(d: Date): string {
  return d.toUTCString().replace('GMT', '+0000');
}
