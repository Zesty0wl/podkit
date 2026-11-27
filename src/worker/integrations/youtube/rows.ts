/**
 * Turning YouTube's daily per-device view counts into `downloads` rows (port of
 * build_view_rows in youtube_service.py).
 *
 * The YouTube Analytics API reports views per video per day split by device type, but cannot
 * split a day by country; country comes from a separate per-video report over the same window,
 * and each day's views are shared across countries in those proportions. YouTube gives no time
 * of day, so a day's views are spread evenly over its 24 hours from a repeatable per-video-day
 * offset. Docker PodKit wrote one row per view; here views that land in the same
 * (hour, device, country) bucket share one row with a `views` weight, so SUM(views) equals the
 * old COUNT(*) for every day, hour, device and country.
 */
import { createHash } from 'node:crypto';

/** Split an integer total across weighted keys (largest remainder). Zero shares are dropped. */
export function allocate(total: number, weights: Record<string, number>): Record<string, number> {
  const keys = Object.keys(weights);
  const weightSum = keys.reduce((s, k) => s + weights[k], 0);
  if (total <= 0 || weightSum <= 0) return {};
  const exact: Record<string, number> = {};
  const out: Record<string, number> = {};
  for (const k of keys) {
    exact[k] = (total * weights[k]) / weightSum;
    out[k] = Math.floor(exact[k]);
  }
  const leftover = total - keys.reduce((s, k) => s + out[k], 0);
  const order = [...keys].sort((a, b) => {
    const da = exact[a] - out[a];
    const db = exact[b] - out[b];
    if (db !== da) return db - da;
    return weights[b] - weights[a];
  });
  for (const k of order.slice(0, leftover)) out[k] += 1;
  const res: Record<string, number> = {};
  for (const k of keys) if (out[k]) res[k] = out[k];
  return res;
}

const PHI = 0.6180339887498949;

/** Deterministic low-discrepancy reorder (golden-ratio sequence). */
export function scatter<T>(seq: T[]): T[] {
  const order = seq.map((_, i) => i).sort((a, b) => ((a * PHI) % 1) - ((b * PHI) % 1));
  return order.map((i) => seq[i]);
}

/** Repeatable offset in [0, step) seconds for one video-day. */
export function dayPhase(seed: string, date: string, step: number): number {
  const h = createHash('sha256').update(`${seed}:${date}`).digest();
  return h.readUInt32BE(0) % Math.max(1, step);
}

function byKey(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface ViewRow {
  date: string;
  /** Seconds after the start of the (YouTube) day. */
  seconds: number;
  hour: number;
  device_type: string;
  country_code: string | null;
}

/** One entry per view, spread over each day (same layout as Docker PodKit, ROW_FORMAT 2). */
export function buildViewRows(
  dailyDevices: Record<string, Record<string, number>>,
  countryWeights: Record<string, number>,
  seed = '',
): ViewRow[] {
  const rows: ViewRow[] = [];
  for (const d of Object.keys(dailyDevices).sort(byKey)) {
    const devices = dailyDevices[d];
    const entries = Object.entries(devices).sort((a, b) => byKey(a[0], b[0]));
    const total = entries.reduce((s, [, n]) => s + n, 0);
    if (total <= 0) continue;
    const deviceSeq = scatter(entries.flatMap(([dev, n]) => Array<string>(n).fill(dev)));
    const countrySeq = Object.entries(allocate(total, countryWeights))
      .sort((a, b) => byKey(a[0], b[0]))
      .flatMap(([c, n]) => Array<string>(n).fill(c));
    const phase = dayPhase(seed, d, Math.floor(86400 / total));
    for (let i = 0; i < total; i++) {
      const seconds = phase + Math.floor((i * 86400) / total);
      rows.push({
        date: d,
        seconds,
        hour: Math.floor(seconds / 3600),
        device_type: deviceSeq[i],
        country_code: i < countrySeq.length ? countrySeq[i] : null,
      });
    }
  }
  return rows;
}

export interface ViewBucket {
  date: string;
  hour: number;
  /** Seconds after midnight of the first view in the bucket (used for the row timestamp). */
  seconds: number;
  device_type: string;
  country_code: string | null;
  views: number;
}

/** Collapse per-view rows into (date, hour, device, country) buckets with a view count. */
export function bucketViewRows(rows: ViewRow[]): ViewBucket[] {
  const map = new Map<string, ViewBucket>();
  for (const r of rows) {
    const key = `${r.date}|${r.hour}|${r.device_type}|${r.country_code ?? ''}`;
    const b = map.get(key);
    if (b) {
      b.views++;
      if (r.seconds < b.seconds) b.seconds = r.seconds;
    } else {
      map.set(key, { date: r.date, hour: r.hour, seconds: r.seconds, device_type: r.device_type, country_code: r.country_code, views: 1 });
    }
  }
  return [...map.values()].sort((a, b) => byKey(a.date, b.date) || a.seconds - b.seconds);
}
