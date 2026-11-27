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

export function ago(iso: string | null | undefined): string {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** Bucket key ("2026-11-27", "2026-11-27T14:00") to a short axis label. */
export function bucketLabel(t: string, granularity: string): string {
  if (granularity === 'hour') return `${day(t)} ${t.slice(11, 16)}`;
  if (granularity === 'month') return parseDay(t).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
  if (granularity === 'week') return `w/c ${day(t)}`;
  return day(t);
}
