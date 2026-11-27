/** Number and date formatting for stats (British English). */

export const n = (v: number | null | undefined): string => (v === null || v === undefined ? '–' : Math.round(v).toLocaleString('en-GB'));

/** 1,234 / 12.3k / 1.2M */
export function compact(v: number | null | undefined): string {
  if (v === null || v === undefined) return '–';
  return new Intl.NumberFormat('en-GB', { notation: 'compact', maximumFractionDigits: 1 }).format(v);
}

export function pct(v: number | null | undefined, digits = 0): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '–';
  return `${v.toFixed(digits)}%`;
}

const parseDay = (d: string) => new Date(`${d.slice(0, 10)}T12:00:00Z`);

/** "27 Nov" (or "27 Nov 2025" when withYear). */
export function day(d: string | null | undefined, withYear = false): string {
  if (!d) return '–';
  return parseDay(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: withYear ? 'numeric' : undefined, timeZone: 'UTC' });
}

/** "Fri 27 Nov 2026" */
export function dayLong(d: string | null | undefined): string {
  if (!d) return '–';
  return parseDay(d).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/** "27 Nov, 14:05" (year added when not this year) for a UTC ISO timestamp, in the show's timezone. */
export function dateTime(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return '–';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '–';
  const thisYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString('en-GB', { timeZone, day: 'numeric', month: 'short', year: thisYear ? undefined : 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** "14:05:09" in the show's timezone. */
export function timeOfDay(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return '–';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '–';
  return d.toLocaleTimeString('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

const rtf = new Intl.RelativeTimeFormat('en-GB', { numeric: 'auto' });

/** "just now", "24 minutes ago", "3 hours ago", "5 days ago"; an absolute date beyond two weeks. */
export function ago(iso: string | null | undefined): string {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '';
  const s = (t - Date.now()) / 1000;
  const abs = Math.abs(s);
  if (abs < 60) return 'just now';
  if (abs < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(s / 3600), 'hour');
  if (abs < 86400 * 14) return rtf.format(Math.round(s / 86400), 'day');
  return day(iso, new Date(iso).getFullYear() !== new Date().getFullYear());
}

/** Bucket key ("2026-11-27", "2026-11-27T14:00") to a short axis label. */
export function bucketLabel(t: string, granularity: string): string {
  if (granularity === 'hour') return `${day(t)} ${t.slice(11, 16)}`;
  if (granularity === 'month') return parseDay(t).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
  if (granularity === 'week') return `w/c ${day(t)}`;
  return day(t);
}
