/**
 * Stats query layer: every number the dashboard, explorer, episode stats, MCP tools and AI
 * insights show comes from here, so they all count the same slice the same way.
 *
 * Counting rules (same as Docker PodKit's analytics.py):
 *  - A download is a row with is_unique = 1 (see counting.ts). Counts are SUM(views): media rows
 *    weigh 1, YouTube rows (source = 'youtube') carry their view count.
 *  - "Listeners" is COUNT(DISTINCT ip) over counted rows.
 *  - Dates are YYYY-MM-DD in the show's timezone (podcast.timezone); ranges are inclusive.
 *  - Launch windows ("day 1", "day 7", ...) are measured in hours from the episode's published_at:
 *    day 1 = the first 24 hours.
 *
 * D1 notes: every query filters on an indexed column (date, episode_id, ts), aggregates in SQL
 * and is built as a `Query` (statement + row mapper) so callers can send several in one
 * db.batch() round trip with runQueries().
 *
 * Functions that only build queries are synchronous and take a `Labels` object (episodes and
 * show details, from loadLabels()) when they need titles. Composite helpers (explore, overview,
 * explainDay, launchCurves, ...) are async and do their own batching.
 */
import { LIVE_EPISODES_WHERE } from '../lib/podcast';
import { parseUtc, toIso, zonedParts, zonedToUtc } from '../lib/time';
import { getSetting } from '../lib/settings';
import { CATEGORY_SQL } from './counting';
import { OTHER_PLATFORMS, PLATFORM_SLOTS, isBot, platformLabel, platformSlot } from './classify';
import { countryFlag, countryName } from './countries';
import { ipHash } from './privacy';

// ---------------------------------------------------------------------------
// Plumbing
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Param = string | number | null;

/** A prepared statement plus the function that turns its rows into a result. */
export interface Query<T> {
  stmt: D1PreparedStatement;
  map: (rows: Row[]) => T;
}

function q<T>(db: D1Database, sql: string, params: Param[], map: (rows: Row[]) => T): Query<T> {
  return { stmt: db.prepare(sql).bind(...params), map };
}

/** Run queries in one db.batch() round trip and map each result. */
export async function runQueries<T extends readonly Query<unknown>[]>(
  db: D1Database,
  queries: T,
): Promise<{ [K in keyof T]: T[K] extends Query<infer R> ? R : never }> {
  if (!queries.length) return [] as never;
  const results = await db.batch(queries.map((x) => x.stmt));
  return queries.map((x, i) => x.map((results[i].results ?? []) as Row[])) as never;
}

const num = (v: unknown) => (typeof v === 'number' ? v : Number(v ?? 0) || 0);

/** Percentage change, rounded to 0.1; null when there is no base to compare with. */
export function pctChange(now: number, before: number | null | undefined): number | null {
  if (!before) return null;
  return Math.round(((now - before) / before) * 1000) / 10;
}

export function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function quantile(sorted: number[], qv: number): number | null {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * qv;
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

const round1 = (n: number) => Math.round(n * 10) / 10;

// ---------------------------------------------------------------------------
// Dates (YYYY-MM-DD strings in the show's timezone)
// ---------------------------------------------------------------------------

export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400_000);
}

/** 0 = Monday ... 6 = Sunday. */
export function weekday(day: string): number {
  return (new Date(day + 'T00:00:00Z').getUTCDay() + 6) % 7;
}

export const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function isDay(s: unknown): s is string {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
}

// ---------------------------------------------------------------------------
// Labels: episodes and show details used to label rows
// ---------------------------------------------------------------------------

export interface EpisodeInfo {
  id: number;
  guid: string;
  slug: string;
  title: string;
  status: string;
  published_at: string | null;
  artwork_key: string | null;
  episode_number: number | null;
  live: boolean;
  /** published_at's date in the show's timezone. */
  published_date: string | null;
}

export interface Labels {
  tz: string;
  /** Today in the show's timezone. */
  today: string;
  now: Date;
  title: string;
  artwork_key: string | null;
  ownHosts: string[];
  episodes: Map<number, EpisodeInfo>;
  /** Live episodes, newest first. */
  live: EpisodeInfo[];
  /** First day with a counted download (show timezone), or null. */
  dataStart: string | null;
}

/**
 * Episodes whose launch was recorded: released on or after the first counted download.
 * Older releases would add zero-filled curves to benchmarks and medians.
 */
export function measurable(labels: Labels, e: EpisodeInfo): boolean {
  return !labels.dataStart || (!!e.published_date && e.published_date >= labels.dataStart);
}

function hostOf(url: string): string {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h.startsWith('www.') ? h.slice(4) : h;
  } catch {
    return '';
  }
}

/** Show timezone, own hostnames and every episode (one batch, two small queries). */
export async function loadLabels(db: D1Database, now = new Date()): Promise<Labels> {
  const nowIso = toIso(now);
  const [podcast, eps, bounds] = await runQueries(db, [
    q(db, 'SELECT title, timezone, base_url, website_url, artwork_key FROM podcast WHERE id = 1', [], (r) => r[0] ?? {}),
    q(
      db,
      `SELECT id, guid, slug, title, status, published_at, artwork_key, episode_number,
              CASE WHEN ${LIVE_EPISODES_WHERE} AND published_at IS NOT NULL THEN 1 ELSE 0 END AS live
         FROM episodes ORDER BY published_at DESC, id DESC`,
      [nowIso],
      (r) => r,
    ),
    boundsQuery(db),
  ] as const);
  const tz = (podcast.timezone as string) || 'Europe/London';
  const episodes = new Map<number, EpisodeInfo>();
  const live: EpisodeInfo[] = [];
  for (const r of eps) {
    const pub = parseUtc(r.published_at as string | null);
    const e: EpisodeInfo = {
      id: num(r.id),
      guid: String(r.guid ?? ''),
      slug: String(r.slug ?? ''),
      title: String(r.title ?? ''),
      status: String(r.status ?? ''),
      published_at: pub ? toIso(pub) : null,
      artwork_key: (r.artwork_key as string) ?? null,
      episode_number: r.episode_number == null ? null : num(r.episode_number),
      live: num(r.live) === 1,
      published_date: pub ? zonedParts(pub, tz).date : null,
    };
    episodes.set(e.id, e);
    if (e.live) live.push(e);
  }
  const ownHosts = [podcast.base_url, podcast.website_url].map((u) => hostOf(String(u ?? ''))).filter(Boolean);
  return {
    tz,
    today: zonedParts(now, tz).date,
    now,
    title: String(podcast.title ?? ''),
    artwork_key: (podcast.artwork_key as string) ?? null,
    ownHosts,
    episodes,
    live,
    dataStart: bounds.first,
  };
}

/** Resolve an episode reference (id, GUID or slug) to its id. */
export function resolveEpisode(labels: Labels, ref: string): number | null {
  const r = ref.trim();
  if (!r) return null;
  if (/^\d+$/.test(r) && labels.episodes.has(Number(r))) return Number(r);
  for (const e of labels.episodes.values()) if (e.guid === r || e.slug === r) return e.id;
  return null;
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

export type Source = 'all' | 'podcast' | 'youtube';
export type Granularity = 'hour' | 'day' | 'week' | 'month';

export interface StatsFilters {
  /** Inclusive, YYYY-MM-DD in the show's timezone. */
  start: string;
  end: string;
  episodes: number[];
  platforms: string[];
  countries: string[];
  deviceTypes: string[];
  source: Source;
}

export function filterDays(f: StatsFilters): number {
  return daysBetween(f.start, f.end) + 1;
}

/** The same-length period immediately before `f`. */
export function previousPeriod(f: StatsFilters): StatsFilters {
  const end = addDays(f.start, -1);
  return { ...f, start: addDays(end, -(filterDays(f) - 1)), end };
}

export function makeFilters(start: string, end: string, extra: Partial<StatsFilters> = {}): StatsFilters {
  return { episodes: [], platforms: [], countries: [], deviceTypes: [], source: 'all', ...extra, start, end };
}

const split = (v: string | null | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/**
 * Filters from query parameters: start, end (YYYY-MM-DD), range (7d, 30d, 90d, 365d, all),
 * episode (ids, GUIDs or slugs, comma-separated), platform, country, device, source.
 */
export function filtersFromParams(
  labels: Labels,
  params: URLSearchParams,
  opts: { defaultDays?: number; firstDate?: string | null; episodeId?: number } = {},
): StatsFilters {
  const end0 = params.get('end');
  let end = isDay(end0) ? end0 : labels.today;
  const start0 = params.get('start');
  let start: string | null = isDay(start0) ? start0 : null;
  const range = params.get('range');
  if (range === 'all') start = opts.firstDate ?? addDays(end, -29);
  else if (range && /^\d+d$/.test(range)) start = addDays(end, -(Number(range.slice(0, -1)) - 1));
  if (!start) start = addDays(end, -((opts.defaultDays ?? 30) - 1));
  if (start > end) [start, end] = [end, start];
  const episodes = opts.episodeId
    ? [opts.episodeId]
    : split(params.get('episode')).map((r) => resolveEpisode(labels, r)).filter((x): x is number => x !== null);
  const source = params.get('source');
  return {
    start,
    end,
    episodes,
    platforms: split(params.get('platform')),
    countries: split(params.get('country')).map((c) => c.toUpperCase()),
    deviceTypes: split(params.get('device')),
    source: source === 'podcast' || source === 'youtube' ? source : 'all',
  };
}

export function filtersToJson(f: StatsFilters) {
  return {
    start: f.start,
    end: f.end,
    episodes: f.episodes,
    platforms: f.platforms,
    countries: f.countries,
    device_types: f.deviceTypes,
    source: f.source,
    days: filterDays(f),
  };
}

const DEVICE_TYPE_SQL = (a = '') => `COALESCE(NULLIF(${a}device_type, ''), 'unknown')`;

/** WHERE clause (counted rows only) for a slice. */
export function whereSql(f: StatsFilters, opts: { dates?: boolean; alias?: string } = {}): { sql: string; params: Param[] } {
  const a = opts.alias ? `${opts.alias}.` : '';
  const sql = [`${a}is_unique = 1`];
  const params: Param[] = [];
  if (opts.dates !== false) {
    sql.push(`${a}date >= ? AND ${a}date <= ?`);
    params.push(f.start, f.end);
  }
  const inList = (col: string, values: Param[]) => {
    if (!values.length) return;
    sql.push(`${col} IN (${values.map(() => '?').join(', ')})`);
    params.push(...values);
  };
  inList(`${a}episode_id`, f.episodes);
  inList(`${a}platform`, f.platforms);
  inList(`${a}country_code`, f.countries);
  inList(DEVICE_TYPE_SQL(a), f.deviceTypes);
  if (f.source === 'podcast') sql.push(`${a}source <> 'youtube'`);
  else if (f.source === 'youtube') sql.push(`${a}source = 'youtube'`);
  return { sql: sql.join(' AND '), params };
}

// ---------------------------------------------------------------------------
// SQL expressions
// ---------------------------------------------------------------------------

/** Lower-case host of a referrer ("https://www.google.com/x" -> "google.com"). */
export function referrerHostSql(col = 'referrer'): string {
  const s = `CASE WHEN instr(lower(trim(${col})), '://') > 0 THEN substr(lower(trim(${col})), instr(lower(trim(${col})), '://') + 3) ELSE lower(trim(${col})) END`;
  const h = `(replace(replace(replace(${s}, ':', '/'), '?', '/'), '#', '/') || '/')`;
  const host = `substr(${h}, 1, instr(${h}, '/') - 1)`;
  return `(CASE WHEN ${host} LIKE 'www.%' THEN substr(${host}, 5) ELSE ${host} END)`;
}

/** /16 for IPv4 ("86.25"), first three hextets for IPv6. */
export function networkSql(col = 'ip'): string {
  const v4 = `substr(${col}, 1, instr(${col}, '.') + instr(substr(${col}, instr(${col}, '.') + 1), '.') - 1)`;
  const s1 = `substr(${col}, instr(${col}, ':') + 1)`;
  const s2 = `substr(${s1}, instr(${s1}, ':') + 1)`;
  const v6 = `substr(${col}, 1, instr(${col}, ':') + instr(${s1}, ':') + instr(${s2}, ':') - 1)`;
  return `(CASE WHEN instr(${col}, ':') > 0 THEN ${v6} ELSE ${v4} END)`;
}

const DOW_SQL = `((CAST(strftime('%w', date) AS INTEGER) + 6) % 7)`;

export type Dimension = 'platform' | 'country' | 'city' | 'device_type' | 'device_name' | 'episode' | 'referrer' | 'hour' | 'dow';
export const DIMENSIONS: Dimension[] = ['platform', 'country', 'city', 'device_type', 'device_name', 'episode', 'referrer', 'hour', 'dow'];

const DIM_SQL: Record<Dimension, string> = {
  platform: `COALESCE(NULLIF(platform, ''), 'unknown')`,
  country: `COALESCE(NULLIF(country_code, ''), '??')`,
  city: `city`,
  device_type: DEVICE_TYPE_SQL(),
  device_name: `COALESCE(NULLIF(device_name, ''), 'Unknown')`,
  episode: `episode_id`,
  referrer: referrerHostSql(),
  hour: `hour`,
  dow: DOW_SQL,
};

const DIM_EXTRA: Partial<Record<Dimension, string>> = {
  referrer: `AND referrer IS NOT NULL AND trim(referrer) NOT IN ('', '-')`,
  city: `AND city IS NOT NULL AND city <> ''`,
  episode: `AND episode_id IS NOT NULL`,
};

// ---------------------------------------------------------------------------
// Core queries
// ---------------------------------------------------------------------------

export interface Totals {
  downloads: number;
  unique_ips: number;
  episodes: number;
  youtube: number;
  complete: number;
  per_day: number;
}

export function totalsQuery(db: D1Database, f: StatsFilters): Query<Totals> {
  const w = whereSql(f);
  const days = filterDays(f);
  return q(
    db,
    `SELECT COALESCE(SUM(views), 0) AS downloads, COUNT(DISTINCT ip) AS ips, COUNT(DISTINCT episode_id) AS eps,
            COALESCE(SUM(CASE WHEN source = 'youtube' THEN views END), 0) AS yt,
            COALESCE(SUM(CASE WHEN is_complete = 1 THEN views END), 0) AS complete
       FROM downloads WHERE ${w.sql}`,
    w.params,
    (rows) => {
      const r = rows[0] ?? {};
      const downloads = num(r.downloads);
      return { downloads, unique_ips: num(r.ips), episodes: num(r.eps), youtube: num(r.yt), complete: num(r.complete), per_day: round1(downloads / days) };
    },
  );
}

export function granularityFor(f: StatsFilters, requested?: string | null): Granularity {
  if (requested === 'hour' || requested === 'day' || requested === 'week' || requested === 'month') return requested;
  const d = filterDays(f);
  if (d <= 3) return 'hour';
  if (d <= 120) return 'day';
  if (d <= 730) return 'week';
  return 'month';
}

function bucketSql(g: Granularity): string {
  if (g === 'hour') return `date || 'T' || printf('%02d', hour) || ':00'`;
  if (g === 'day') return 'date';
  if (g === 'week') return `date(date, '-6 days', 'weekday 1')`;
  return `substr(date, 1, 7) || '-01'`;
}

/** Every bucket key in the range, so empty buckets plot as zero. */
export function bucketKeys(f: StatsFilters, g: Granularity): string[] {
  const out: string[] = [];
  if (g === 'hour') {
    for (let d = f.start; d <= f.end; d = addDays(d, 1)) for (let h = 0; h < 24; h++) out.push(`${d}T${String(h).padStart(2, '0')}:00`);
  } else if (g === 'day') {
    for (let d = f.start; d <= f.end; d = addDays(d, 1)) out.push(d);
  } else if (g === 'week') {
    for (let d = addDays(f.start, -weekday(f.start)); d <= f.end; d = addDays(d, 7)) out.push(d);
  } else {
    let d = f.start.slice(0, 7) + '-01';
    while (d <= f.end) {
      out.push(d);
      const [y, m] = d.split('-').map(Number);
      d = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
    }
  }
  return out;
}

export interface SeriesPoint {
  t: string;
  downloads: number;
  /** Per platform slot key (PLATFORM_SLOTS or 'other_apps'). */
  platforms: Record<string, number>;
}

export function timeseriesQuery(db: D1Database, f: StatsFilters, g: Granularity): Query<SeriesPoint[]> {
  const w = whereSql(f);
  return q(
    db,
    `SELECT ${bucketSql(g)} AS bucket, platform, SUM(views) AS n FROM downloads WHERE ${w.sql} GROUP BY bucket, platform`,
    w.params,
    (rows) => {
      const per = new Map<string, Record<string, number>>();
      for (const r of rows) {
        const k = String(r.bucket);
        const p = String(r.platform ?? '');
        const slot = (PLATFORM_SLOTS as readonly string[]).includes(p) ? p : OTHER_PLATFORMS;
        const by = per.get(k) ?? {};
        by[slot] = (by[slot] ?? 0) + num(r.n);
        per.set(k, by);
      }
      return bucketKeys(f, g).map((t) => {
        const by = per.get(t) ?? {};
        return { t, downloads: Object.values(by).reduce((a, b) => a + b, 0), platforms: by };
      });
    },
  );
}

export interface BreakdownRow {
  key: string | number;
  label: string;
  downloads: number;
  unique_ips: number;
  share: number;
  slot?: number;
  flag?: string;
  country?: string;
  slug?: string | null;
  guid?: string;
  published_at?: string | null;
  own_site?: boolean;
}

export interface Breakdown {
  dimension: Dimension;
  total: number;
  rows: BreakdownRow[];
  /** For referrer and city: how many downloads have a value at all. */
  with_value?: number;
}

function labelRow(dim: Dimension, key: unknown, labels: Labels): Partial<BreakdownRow> & { label: string } {
  const k = key == null ? '' : key;
  switch (dim) {
    case 'platform':
      return { label: platformLabel(String(k)), slot: platformSlot(String(k)) };
    case 'country':
      return k === '??' || !k ? { label: 'Unknown', flag: '' } : { label: countryName(String(k)) || String(k), flag: countryFlag(String(k)) };
    case 'episode': {
      const e = labels.episodes.get(num(k));
      return { label: e?.title || `Unknown episode ${k}`, slug: e?.slug ?? null, guid: e?.guid, published_at: e?.published_at ?? null };
    }
    case 'referrer': {
      const host = String(k);
      return { label: host, own_site: labels.ownHosts.some((h) => host === h || host.endsWith('.' + h) || h.endsWith('.' + host)) };
    }
    case 'dow':
      return { label: DAYS[num(k)] ?? String(k) };
    case 'hour':
      return { label: `${String(num(k)).padStart(2, '0')}:00` };
    case 'device_type':
      return { label: k === 'unknown' ? 'Unknown' : String(k) };
    default:
      return { label: String(k) };
  }
}

/**
 * Downloads by one dimension, largest first. `total` is the slice total (pass the value from
 * totalsQuery to avoid a second scan); hour and dow always return every bucket.
 */
export function breakdownQuery(db: D1Database, f: StatsFilters, dim: Dimension, labels: Labels, limit = 15): Query<Breakdown> {
  const w = whereSql(f);
  const cond = (DIM_EXTRA[dim] ?? '').replace(/^AND /, '') || '1';
  const all = dim === 'hour' || dim === 'dow';
  // One scan: rows without a value (k IS NULL) only feed the window totals and sort last.
  const sql = `SELECT k, SUM(views) AS n, COUNT(DISTINCT ip) AS ips, MAX(country_code) AS cc,
           SUM(SUM(views)) OVER () AS total,
           SUM(CASE WHEN k IS NOT NULL THEN SUM(views) END) OVER () AS covered
      FROM (SELECT CASE WHEN ${cond} THEN ${DIM_SQL[dim]} END AS k, views, ip, country_code FROM downloads WHERE ${w.sql})
     GROUP BY k ORDER BY (k IS NULL), n DESC LIMIT ?`;
  return q(db, sql, [...w.params, (all ? 24 : limit) + 1], (rows) => {
    const total = num(rows[0]?.total);
    const covered = num(rows[0]?.covered);
    let out: BreakdownRow[] = rows.filter((r) => r.k !== null && r.k !== undefined).slice(0, all ? 24 : limit).map((r) => {
      const n = num(r.n);
      const row: BreakdownRow = {
        key: (r.k as string | number) ?? '',
        downloads: n,
        unique_ips: num(r.ips),
        share: total ? round1((n / total) * 100) : 0,
        ...labelRow(dim, r.k, labels),
      };
      if (dim === 'city') row.country = String(r.cc ?? '');
      return row;
    });
    if (all) {
      const size = dim === 'hour' ? 24 : 7;
      const by = new Map(out.map((r) => [num(r.key), r]));
      out = Array.from({ length: size }, (_, i) => by.get(i) ?? { key: i, downloads: 0, unique_ips: 0, share: 0, ...labelRow(dim, i, labels) });
    }
    const result: Breakdown = { dimension: dim, total, rows: out };
    if (dim === 'referrer' || dim === 'city') result.with_value = covered;
    return result;
  });
}

export interface Heatmap {
  days: string[];
  grid: number[][];
  max: number;
}

/** Downloads by day of week (rows, Monday first) x hour of day. */
export function heatmapQuery(db: D1Database, f: StatsFilters): Query<Heatmap> {
  const w = whereSql(f);
  return q(db, `SELECT ${DOW_SQL} AS d, hour AS h, SUM(views) AS n FROM downloads WHERE ${w.sql} GROUP BY d, h`, w.params, (rows) => {
    const grid = Array.from({ length: 7 }, () => Array(24).fill(0) as number[]);
    for (const r of rows) {
      const d = num(r.d);
      const h = num(r.h);
      if (d >= 0 && d < 7 && h >= 0 && h < 24) grid[d][h] = num(r.n);
    }
    return { days: DAYS, grid, max: Math.max(0, ...grid.flat()) };
  });
}

export interface Release {
  id: number;
  title: string;
  slug: string;
  published_at: string;
  date: string;
}

/** Live episodes released inside the range (for chart markers). */
export function releases(labels: Labels, f: Pick<StatsFilters, 'start' | 'end'>): Release[] {
  return labels.live
    .filter((e) => e.published_date && e.published_date >= f.start && e.published_date <= f.end)
    .map((e) => ({ id: e.id, title: e.title, slug: e.slug, published_at: e.published_at!, date: e.published_date! }))
    .reverse();
}

/** First and last day with counted downloads. */
export function boundsQuery(db: D1Database): Query<{ first: string | null; last: string | null }> {
  return q(db, `SELECT MIN(date) AS lo, MAX(date) AS hi FROM downloads WHERE is_unique = 1`, [], (rows) => ({
    first: (rows[0]?.lo as string) ?? null,
    last: (rows[0]?.hi as string) ?? null,
  }));
}

export interface RawEvent {
  id: number;
  time: string;
  date: string;
  hour: number;
  episode_id: number | null;
  episode: string;
  slug: string | null;
  platform: string;
  platform_key: string;
  device: string;
  device_name: string;
  country: string;
  country_name: string;
  flag: string;
  region: string;
  city: string;
  as_org: string;
  referrer: string;
  /** Raw IP: mask with maskListeners() before sending to anyone below admin. */
  ip: string;
  user_agent: string;
  range: string;
  complete: boolean;
  source: string;
  views: number;
  category: string;
  bot_name: string;
  /** YouTube views have no real time of day. */
  synthetic_time: boolean;
}

const EVENT_COLUMNS = `id, ts, date, hour, episode_id, platform, device_type, device_name, country_code, country_name, region, city, as_org,
  referrer, ip, user_agent, bytes_start, bytes_end, bytes_total, is_complete, source, views, bot_name, ${CATEGORY_SQL} AS category`;

function mapEvent(r: Row, labels: Labels): RawEvent {
  const ep = r.episode_id == null ? undefined : labels.episodes.get(num(r.episode_id));
  const yt = r.source === 'youtube';
  const cc = String(r.country_code ?? '');
  return {
    id: num(r.id),
    time: String(r.ts ?? ''),
    date: String(r.date ?? ''),
    hour: num(r.hour),
    episode_id: r.episode_id == null ? null : num(r.episode_id),
    episode: ep?.title ?? '',
    slug: ep?.slug ?? null,
    platform: platformLabel(String(r.platform ?? '')),
    platform_key: String(r.platform ?? ''),
    device: String(r.device_type ?? ''),
    device_name: String(r.device_name ?? ''),
    country: cc,
    country_name: String(r.country_name ?? '') || countryName(cc),
    flag: countryFlag(cc),
    region: String(r.region ?? ''),
    city: String(r.city ?? ''),
    as_org: String(r.as_org ?? ''),
    referrer: String(r.referrer ?? ''),
    ip: yt ? '' : String(r.ip ?? ''),
    user_agent: String(r.user_agent ?? ''),
    range: yt || !num(r.bytes_total) ? '' : `${num(r.bytes_start)}-${num(r.bytes_end)}/${num(r.bytes_total)}`,
    complete: num(r.is_complete) === 1,
    source: String(r.source ?? 'media'),
    views: num(r.views) || 1,
    category: String(r.category ?? ''),
    bot_name: String(r.bot_name ?? ''),
    synthetic_time: yt,
  };
}

/** Individual counted downloads in the slice, newest first. */
export function rawEventsQuery(db: D1Database, f: StatsFilters, labels: Labels, limit = 500): Query<RawEvent[]> {
  const w = whereSql(f);
  return q(db, `SELECT ${EVENT_COLUMNS} FROM downloads WHERE ${w.sql} ORDER BY ts DESC, id DESC LIMIT ?`, [...w.params, limit], (rows) =>
    rows.map((r) => mapEvent(r, labels)),
  );
}

// ---------------------------------------------------------------------------
// Explorer
// ---------------------------------------------------------------------------

export interface ExploreResult {
  filters: ReturnType<typeof filtersToJson>;
  granularity: Granularity;
  totals: Totals;
  previous: Totals & { start: string; end: string };
  change: Record<'downloads' | 'unique_ips' | 'per_day' | 'youtube', number | null>;
  peak: { t: string; downloads: number } | null;
  series: SeriesPoint[];
  previous_series: number[];
  releases: Release[];
  breakdowns: Record<Dimension, Breakdown>;
  heatmap: Heatmap;
  events: RawEvent[] | null;
  data_start: string | null;
  timezone: string;
}

/** Everything the explorer shows for one slice, in one D1 round trip (plus labels). */
export async function explore(db: D1Database, labels: Labels, f: StatsFilters, requestedGranularity?: string | null): Promise<ExploreResult> {
  const g = granularityFor(f, requestedGranularity);
  const prev = previousPeriod(f);
  const limits: Partial<Record<Dimension, number>> = { episode: 25, country: 250 };
  const dimQueries = DIMENSIONS.map((d) => breakdownQuery(db, f, d, labels, limits[d] ?? 15));
  const showEvents = filterDays(f) <= 3;
  const [now, before, series, prevSeries, heat, bounds, events, ...dims] = await runQueries(db, [
    totalsQuery(db, f),
    totalsQuery(db, prev),
    timeseriesQuery(db, f, g),
    timeseriesQuery(db, prev, g === 'hour' ? 'day' : g),
    heatmapQuery(db, f),
    boundsQuery(db),
    showEvents ? rawEventsQuery(db, f, labels) : q(db, 'SELECT 1 WHERE 0', [], () => null),
    ...dimQueries,
  ] as const);
  const breakdowns = Object.fromEntries(DIMENSIONS.map((d, i) => [d, dims[i] as Breakdown])) as Record<Dimension, Breakdown>;
  const peak = series.length ? series.reduce((a, b) => (b.downloads > a.downloads ? b : a)) : null;
  return {
    filters: filtersToJson(f),
    granularity: g,
    totals: now,
    previous: { ...before, start: prev.start, end: prev.end },
    change: {
      downloads: pctChange(now.downloads, before.downloads),
      unique_ips: pctChange(now.unique_ips, before.unique_ips),
      per_day: pctChange(now.per_day, before.per_day),
      youtube: pctChange(now.youtube, before.youtube),
    },
    peak: peak && { t: peak.t, downloads: peak.downloads },
    series,
    previous_series: g === 'hour' ? [] : prevSeries.map((p) => p.downloads),
    releases: releases(labels, f),
    breakdowns,
    heatmap: heat,
    events: events as RawEvent[] | null,
    data_start: bounds.first,
    timezone: labels.tz,
  };
}

// ---------------------------------------------------------------------------
// Explain a day
// ---------------------------------------------------------------------------

export interface ExplainRow {
  key: string | number;
  label: string;
  downloads: number;
  typical: number;
  excess: number;
  slug?: string | null;
  slot?: number;
  flag?: string;
  published_at?: string | null;
}

export interface ExplainResult {
  date: string;
  baseline_days: number;
  downloads: number;
  typical: number;
  excess: number;
  ratio: number | null;
  dimensions: Record<string, ExplainRow[]>;
  hourly: { hour: number; downloads: number; typical: number }[];
  releases: Release[];
}

/** Why a day differed: each value's count against its median over the previous `baselineDays`. */
export async function explainDay(db: D1Database, labels: Labels, day: string, f: StatsFilters, baselineDays = 14): Promise<ExplainResult> {
  const dayF = { ...f, start: day, end: day };
  const baseF = { ...f, start: addDays(day, -baselineDays), end: addDays(day, -1) };
  const wd = whereSql(dayF);
  const wb = whereSql(baseF);
  const dims = ['episode', 'platform', 'country', 'device_type', 'referrer'] as const;
  const queries = [
    q(db, `SELECT COALESCE(SUM(views), 0) AS n FROM downloads WHERE ${wd.sql}`, wd.params, (r) => num(r[0]?.n)),
    q(db, `SELECT date, SUM(views) AS n FROM downloads WHERE ${wb.sql} GROUP BY date`, wb.params, (r) => new Map(r.map((x) => [String(x.date), num(x.n)]))),
    q(db, `SELECT hour, SUM(views) AS n FROM downloads WHERE ${wd.sql} GROUP BY hour`, wd.params, (r) => new Map(r.map((x) => [num(x.hour), num(x.n)]))),
    q(db, `SELECT hour, SUM(views) AS n FROM downloads WHERE ${wb.sql} GROUP BY hour`, wb.params, (r) => new Map(r.map((x) => [num(x.hour), num(x.n)]))),
    ...dims.flatMap((dim) => {
      const extra = DIM_EXTRA[dim] ?? '';
      return [
        q(db, `SELECT ${DIM_SQL[dim]} AS k, SUM(views) AS n FROM downloads WHERE ${wd.sql} ${extra} GROUP BY k`, wd.params, (r) => r),
        q(db, `SELECT ${DIM_SQL[dim]} AS k, date, SUM(views) AS n FROM downloads WHERE ${wb.sql} ${extra} GROUP BY k, date`, wb.params, (r) => r),
      ];
    }),
  ];
  const res = (await runQueries(db, queries)) as unknown[];
  const dayTotal = res[0] as number;
  const baseDaily = res[1] as Map<string, number>;
  const hourlyDay = res[2] as Map<number, number>;
  const hourlyBase = res[3] as Map<number, number>;
  const history = (get: (d: string) => number) => Array.from({ length: baselineDays }, (_, i) => get(addDays(day, -(i + 1))));
  const typical = median(history((d) => baseDaily.get(d) ?? 0));
  const dimensions: Record<string, ExplainRow[]> = {};
  dims.forEach((dim, i) => {
    const todayRows = res[4 + i * 2] as Row[];
    const baseRows = res[5 + i * 2] as Row[];
    const today = new Map(todayRows.map((r) => [String(r.k), { key: r.k as string | number, n: num(r.n) }]));
    const per = new Map<string, { key: string | number; byDate: Map<string, number> }>();
    for (const r of baseRows) {
      const k = String(r.k);
      const e = per.get(k) ?? { key: r.k as string | number, byDate: new Map() };
      e.byDate.set(String(r.date), num(r.n));
      per.set(k, e);
    }
    const rows: ExplainRow[] = [];
    for (const k of new Set([...today.keys(), ...per.keys()])) {
      const typ = median(history((d) => per.get(k)?.byDate.get(d) ?? 0));
      const n = today.get(k)?.n ?? 0;
      if (n === 0 && typ === 0) continue;
      const key = today.get(k)?.key ?? per.get(k)!.key;
      const lab = labelRow(dim, key, labels);
      rows.push({ key, downloads: n, typical: typ, excess: round1(n - typ), ...lab } as ExplainRow);
    }
    rows.sort((a, b) => b.excess - a.excess);
    dimensions[dim] = rows.length > 8 ? [...rows.slice(0, 8), ...rows.slice(8).filter((r) => r.excess < 0).slice(-3)] : rows;
  });
  return {
    date: day,
    baseline_days: baselineDays,
    downloads: dayTotal,
    typical,
    excess: Math.round(dayTotal - typical),
    ratio: typical ? Math.round((dayTotal / typical) * 100) / 100 : null,
    dimensions,
    hourly: Array.from({ length: 24 }, (_, h) => ({ hour: h, downloads: hourlyDay.get(h) ?? 0, typical: round1((hourlyBase.get(h) ?? 0) / baselineDays) })),
    releases: releases(labels, { start: addDays(day, -2), end: day }),
  };
}

// ---------------------------------------------------------------------------
// Launch performance
// ---------------------------------------------------------------------------

export const LAUNCH_WINDOWS = { day_1: 24, day_3: 72, day_7: 168, day_30: 720, day_90: 2160 } as const;
type WindowName = keyof typeof LAUNCH_WINDOWS;

export interface LaunchRow {
  id: number;
  guid: string;
  slug: string;
  title: string;
  published_at: string;
  age_days: number;
  total: number;
  youtube: number;
  last_7_days: number;
  day_1: number | null;
  day_3: number | null;
  day_7: number | null;
  day_30: number | null;
  day_90: number | null;
  [rank: `rank_${string}`]: number | null;
  [of: `of_${string}`]: number;
}

const PUB_SQL = `strftime('%Y-%m-%dT%H:%M:%SZ', e.published_at)`;

/**
 * Downloads per live episode in the first N hours after release, all-time total and ranks.
 * Respects source/platform/country/device filters, not the date range. Windows an episode has
 * not reached yet are null.
 */
export function launchTableQuery(db: D1Database, labels: Labels, f: StatsFilters): Query<LaunchRow[]> {
  const w = whereSql(f, { dates: false, alias: 'd' });
  const windows = (Object.entries(LAUNCH_WINDOWS) as [WindowName, number][])
    .map(([name, h]) => `COALESCE(SUM(CASE WHEN d.ts >= ${PUB_SQL} AND d.ts < strftime('%Y-%m-%dT%H:%M:%SZ', e.published_at, '+${h} hours') THEN d.views END), 0) AS ${name}`)
    .join(',\n           ');
  const nowIso = toIso(labels.now);
  const sql = `SELECT e.id, COALESCE(SUM(d.views), 0) AS total,
           ${windows},
           COALESCE(SUM(CASE WHEN d.source = 'youtube' THEN d.views END), 0) AS youtube,
           COALESCE(SUM(CASE WHEN d.date >= ? THEN d.views END), 0) AS last_7_days
      FROM episodes e LEFT JOIN downloads d ON d.episode_id = e.id AND ${w.sql}
     WHERE ${LIVE_EPISODES_WHERE.replace(/status|published_at/g, (m) => `e.${m}`)} AND e.published_at IS NOT NULL
     GROUP BY e.id`;
  const params: Param[] = [addDays(labels.today, -6), ...w.params, nowIso];
  return q(db, sql, params, (rows) => {
    const by = new Map(rows.map((r) => [num(r.id), r]));
    const out: LaunchRow[] = [];
    for (const e of labels.live) {
      const r = by.get(e.id);
      if (!r || !e.published_at) continue;
      const ageH = (labels.now.getTime() - Date.parse(e.published_at)) / 3600_000;
      const item = {
        id: e.id, guid: e.guid, slug: e.slug, title: e.title, published_at: e.published_at,
        age_days: round1(ageH / 24), total: num(r.total), youtube: num(r.youtube), last_7_days: num(r.last_7_days),
      } as LaunchRow;
      for (const [name, h] of Object.entries(LAUNCH_WINDOWS) as [WindowName, number][]) item[name] = ageH >= h ? num(r[name]) : null;
      out.push(item);
    }
    for (const metric of ['day_1', 'day_7', 'day_30', 'total'] as const) {
      const ranked = out.filter((x) => x[metric] !== null).sort((a, b) => (b[metric] as number) - (a[metric] as number));
      ranked.forEach((x, i) => (x[`rank_${metric}`] = i + 1));
      for (const x of out) {
        x[`rank_${metric}`] ??= null;
        x[`of_${metric}`] = ranked.length;
      }
    }
    return out;
  });
}

export type LaunchUnit = 'hour' | 'day';

/**
 * Cumulative downloads by hours (or days) since release for each episode:
 * {episodeId: [cumulative at 0..horizon]}, null past the episode's current age.
 */
export async function launchCurves(
  db: D1Database,
  labels: Labels,
  f: StatsFilters,
  episodeIds: number[],
  unit: LaunchUnit = 'hour',
  horizon = 168,
): Promise<Map<number, (number | null)[]>> {
  const out = new Map<number, (number | null)[]>();
  const ids = [...new Set(episodeIds)].filter((id) => labels.episodes.get(id)?.published_at);
  if (!ids.length) return out;
  const step = unit === 'hour' ? 1 : 24;
  const w = whereSql(f, { dates: false, alias: 'd' });
  const [rows] = await runQueries(db, [
    q(
      db,
      `SELECT d.episode_id AS id, (CAST(strftime('%s', d.ts) AS INTEGER) - CAST(strftime('%s', e.published_at) AS INTEGER)) / ${3600 * step} AS k, SUM(d.views) AS n
         FROM downloads d JOIN episodes e ON e.id = d.episode_id
        WHERE d.episode_id IN (${ids.map(() => '?').join(', ')}) AND ${w.sql}
          AND d.ts >= ${PUB_SQL} AND d.ts < strftime('%Y-%m-%dT%H:%M:%SZ', e.published_at, '+${horizon * step} hours')
        GROUP BY d.episode_id, k`,
      [...ids, ...w.params],
      (r) => r,
    ),
  ] as const);
  const per = new Map<number, Map<number, number>>();
  for (const r of rows) {
    const m = per.get(num(r.id)) ?? new Map<number, number>();
    m.set(num(r.k), num(r.n));
    per.set(num(r.id), m);
  }
  for (const id of ids) {
    const pub = Date.parse(labels.episodes.get(id)!.published_at!);
    const age = Math.floor((labels.now.getTime() - pub) / (3600_000 * step));
    const counts = per.get(id) ?? new Map();
    let running = 0;
    const curve: (number | null)[] = [0];
    for (let k = 0; k < horizon; k++) {
      running += counts.get(k) ?? 0;
      curve.push(k < age ? running : null);
    }
    out.set(id, curve);
  }
  return out;
}

export interface Benchmark {
  median: (number | null)[];
  p25: (number | null)[];
  p75: (number | null)[];
  episodes: number[];
}

/** Median and interquartile band across episodes at each point since release. */
export function benchmark(curves: (number | null)[][], minEpisodes = 3): Benchmark | null {
  if (!curves.length) return null;
  const n = curves[0].length;
  const out: Benchmark = { median: [], p25: [], p75: [], episodes: [] };
  for (let i = 0; i < n; i++) {
    const vals = curves.map((c) => c[i]).filter((v): v is number => v !== null && v !== undefined).sort((a, b) => a - b);
    out.episodes.push(vals.length);
    if (vals.length < minEpisodes) {
      out.median.push(null);
      out.p25.push(null);
      out.p75.push(null);
      continue;
    }
    out.median.push(round1(quantile(vals, 0.5)!));
    out.p25.push(round1(quantile(vals, 0.25)!));
    out.p75.push(round1(quantile(vals, 0.75)!));
  }
  return out;
}

export interface LaunchStatus {
  at: number;
  value: number;
  typical: number;
  vs_typical_percent: number | null;
  above_p75: boolean;
  below_p25: boolean;
}

export interface LaunchComparison {
  unit: LaunchUnit;
  horizon: number;
  episode: (number | null)[];
  benchmark: Benchmark | null;
  benchmark_size: number;
  status: LaunchStatus | null;
}

/** An episode's launch curve against the `benchmarkSize` releases before it. */
export async function launchComparison(
  db: D1Database,
  labels: Labels,
  f: StatsFilters,
  focusId: number,
  unit: LaunchUnit = 'hour',
  horizon = 168,
  benchmarkSize = 20,
): Promise<LaunchComparison> {
  const focus = labels.episodes.get(focusId);
  const pool = labels.live.filter((e) => e.id !== focusId && focus?.published_at && e.published_at! < focus.published_at && measurable(labels, e)).slice(0, benchmarkSize);
  const curves = await launchCurves(db, labels, f, [...pool.map((e) => e.id), focusId], unit, horizon);
  const bench = benchmark(pool.map((e) => curves.get(e.id)!).filter(Boolean));
  const mine = curves.get(focusId) ?? [];
  let latest = 0;
  mine.forEach((v, i) => v !== null && (latest = i));
  let status: LaunchStatus | null = null;
  const typical = bench?.median[latest];
  if (bench && latest && typical) {
    const value = mine[latest] as number;
    status = {
      at: latest,
      value,
      typical,
      vs_typical_percent: pctChange(value, typical),
      above_p75: bench.p75[latest] !== null && value > (bench.p75[latest] as number),
      below_p25: bench.p25[latest] !== null && value < (bench.p25[latest] as number),
    };
  }
  return { unit, horizon, episode: mine, benchmark: bench, benchmark_size: pool.length, status };
}

/**
 * Launch curves for up to four episodes against the median of recent releases (the old
 * /api/launch). With compare='previous' and one episode, the benchmark is the releases before it.
 */
export async function launchCompare(
  db: D1Database,
  labels: Labels,
  f: StatsFilters,
  opts: { episodeIds: number[]; unit?: LaunchUnit; horizon?: number; benchmarkSize?: number; compare?: 'previous' | 'recent' },
) {
  const unit = opts.unit ?? 'hour';
  const limit = unit === 'hour' ? 336 : 365;
  const horizon = Math.max(2, Math.min(limit, opts.horizon ?? (unit === 'hour' ? 168 : 30)));
  const size = Math.max(3, Math.min(100, opts.benchmarkSize ?? 20));
  const focus = opts.episodeIds.slice(0, 4).map((id) => labels.live.find((e) => e.id === id)).filter((e): e is EpisodeInfo => !!e);
  const chosen = new Set(focus.map((e) => e.id));
  const pool =
    opts.compare === 'previous' && focus.length === 1
      ? labels.live.filter((e) => e.id !== focus[0].id && e.published_at! < focus[0].published_at! && measurable(labels, e)).slice(0, size)
      : labels.live.filter((e) => !chosen.has(e.id) && measurable(labels, e)).slice(0, size);
  const curves = await launchCurves(db, labels, f, [...pool, ...focus].map((e) => e.id), unit, horizon);
  return {
    unit,
    horizon,
    benchmark: benchmark(pool.map((e) => curves.get(e.id)!).filter(Boolean)),
    benchmark_size: pool.length,
    benchmark_from: pool.length ? pool[pool.length - 1].published_at : null,
    episodes: focus.map((e) => ({ id: e.id, guid: e.guid, slug: e.slug, title: e.title, published_at: e.published_at, curve: curves.get(e.id) ?? null })),
  };
}

// ---------------------------------------------------------------------------
// Anomalies and the dashboard overview
// ---------------------------------------------------------------------------

export interface Anomaly {
  date: string;
  kind: 'spike' | 'dip';
  downloads: number;
  typical: number;
}

/** Daily counted downloads for [start, end] as a Map (dates without downloads are absent). */
export function dailyQuery(db: D1Database, f: StatsFilters): Query<Map<string, number>> {
  const w = whereSql(f);
  return q(db, `SELECT date, SUM(views) AS n FROM downloads WHERE ${w.sql} GROUP BY date`, w.params, (r) => new Map(r.map((x) => [String(x.date), num(x.n)])));
}

/** Spikes and dips in the last `days` full days against the trailing 14-day median. */
export function findAnomalies(daily: Map<string, number>, today: string, days = 30): Anomaly[] {
  const out: Anomaly[] = [];
  for (let i = days; i >= 1; i--) {
    const d = addDays(today, -i);
    const hist = Array.from({ length: 14 }, (_, k) => daily.get(addDays(d, -(k + 1))) ?? 0);
    if (hist.filter((v) => v).length < 7) continue;
    const typ = median(hist);
    const n = daily.get(d) ?? 0;
    if (typ >= 10 && n >= typ * 1.75) out.push({ date: d, kind: 'spike', downloads: n, typical: typ });
    else if (typ >= 10 && n <= typ * 0.5) out.push({ date: d, kind: 'dip', downloads: n, typical: typ });
  }
  return out;
}

export async function anomalies(db: D1Database, labels: Labels, base: StatsFilters, days = 30): Promise<Anomaly[]> {
  const f = { ...base, start: addDays(labels.today, -(days + 14)), end: addDays(labels.today, -1) };
  const [daily] = await runQueries(db, [dailyQuery(db, f)] as const);
  return findAnomalies(daily, labels.today, days);
}

export interface PlatformSlice {
  key: string;
  label: string;
  slot: number;
  downloads: number;
  change?: number | null;
}

/** Breakdown rows folded into the six named platform slots plus one "Other". */
export function foldPlatforms(rows: BreakdownRow[]): PlatformSlice[] {
  const named = new Map<string, number>(PLATFORM_SLOTS.map((k) => [k, 0]));
  let other = 0;
  for (const r of rows) {
    const k = String(r.key);
    if (named.has(k)) named.set(k, named.get(k)! + r.downloads);
    else other += r.downloads;
  }
  return [
    ...[...named].map(([key, downloads], i) => ({ key, label: platformLabel(key), slot: i + 1, downloads })),
    { key: OTHER_PLATFORMS, label: 'Other', slot: 0, downloads: other },
  ];
}

function rolling(values: number[], window = 7): (number | null)[] {
  return values.map((_, i) => {
    if (i + 1 < window) return null;
    const chunk = values.slice(i - window + 1, i + 1);
    return round1(chunk.reduce((a, b) => a + b, 0) / window);
  });
}

interface Mover {
  key: string | number;
  label: string;
  flag?: string;
  downloads: number;
  previous: number;
  change: number | null;
}

function movers(now: Breakdown, prev: Breakdown, minCount = 30, limit = 3): Mover[] {
  const before = new Map(prev.rows.map((r) => [String(r.key), r.downloads]));
  const out: Mover[] = [];
  for (const r of now.rows) {
    const b = before.get(String(r.key)) ?? 0;
    if (r.downloads < minCount || b < 15 || r.key === 'unknown' || r.key === '??') continue;
    out.push({ key: r.key, label: r.label, flag: r.flag, downloads: r.downloads, previous: b, change: pctChange(r.downloads, b) });
  }
  out.sort((a, b) => (b.change ?? 1000) - (a.change ?? 1000));
  return out.slice(0, limit);
}

export interface Insight {
  level: 'critical' | 'serious' | 'warning' | 'good' | 'info';
  icon: string;
  text: string;
  meta: string;
  link?: string;
  link_text?: string;
}

const fmtN = (n: number) => Math.round(n).toLocaleString('en-GB');
const fmtDay = (d: string) =>
  new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

/** Everything the main dashboard shows, in three D1 round trips. */
export async function overview(db: D1Database, labels: Labels) {
  const today = labels.today;
  const f30 = makeFilters(addDays(today, -29), today);
  const f7 = makeFilters(addDays(today, -6), today);
  const f90 = makeFilters(addDays(today, -95), today);
  const p30 = previousPeriod(f30);
  const p7 = previousPeriod(f7);
  const fAnom = makeFilters(addDays(today, -44), addDays(today, -1));
  const nowIso = toIso(labels.now);
  const f30StartUtc = toIso(zonedToUtc(`${f30.start}T00:00`, labels.tz));

  const [bounds, extras] = await runQueries(db, [
    boundsQuery(db),
    q(
      db,
      `SELECT (SELECT COUNT(*) FROM episodes WHERE status = 'draft') AS drafts,
              (SELECT json_object('id', id, 'title', title, 'published_at', published_at) FROM episodes
                WHERE status = 'scheduled' AND published_at > ? ORDER BY published_at LIMIT 1) AS scheduled`,
      [nowIso],
      (r) => r[0] ?? {},
    ),
  ] as const);
  const fAll = makeFilters(bounds.first ?? today, today);

  const [t30, tp30, t7, tp7, tAll, series, table, topWeek, plat30, platPrev, countries, cat, daily, platMove, platMovePrev, cMove, cMovePrev] =
    await runQueries(db, [
      totalsQuery(db, f30),
      totalsQuery(db, p30),
      totalsQuery(db, f7),
      totalsQuery(db, p7),
      totalsQuery(db, fAll),
      timeseriesQuery(db, f90, 'day'),
      launchTableQuery(db, labels, fAll),
      breakdownQuery(db, f7, 'episode', labels, 8),
      breakdownQuery(db, f30, 'platform', labels, 50),
      breakdownQuery(db, p30, 'platform', labels, 50),
      breakdownQuery(db, f30, 'country', labels, 250),
      q(
        db,
        `SELECT COALESCE(SUM(d.views), 0) AS n FROM downloads d JOIN episodes e ON e.id = d.episode_id
          WHERE d.is_unique = 1 AND d.date >= ? AND d.date <= ? AND e.published_at < ?`,
        [f30.start, f30.end, f30StartUtc],
        (r) => num(r[0]?.n),
      ),
      dailyQuery(db, fAnom),
      breakdownQuery(db, f30, 'platform', labels, 40),
      breakdownQuery(db, p30, 'platform', labels, 80),
      breakdownQuery(db, f30, 'country', labels, 40),
      breakdownQuery(db, p30, 'country', labels, 80),
    ] as const);

  // 90-day trend with a 7-day average; the extra leading days seed the average.
  const dailyValues = series.map((p) => p.downloads);
  const avg = rolling(dailyValues).slice(6);
  const trendPoints = series.slice(6);
  const rel = releases(labels, { start: addDays(today, -89), end: today });

  const byId = new Map(table.map((r) => [r.id, r]));
  // Typical release: median of the 20 releases before the newest whose launch was recorded.
  const recentPool = table.filter((r) => measurable(labels, labels.episodes.get(r.id)!)).slice(0, 21);
  const medians: Record<'day_1' | 'day_7' | 'day_30', number | null> = { day_1: null, day_7: null, day_30: null };
  for (const w of ['day_1', 'day_7', 'day_30'] as const) {
    const vals = recentPool.slice(1).map((r) => r[w]).filter((v): v is number => v !== null);
    medians[w] = vals.length ? median(vals) : null;
  }
  const recent = table.slice(0, 6).map((r) => {
    const row: Record<string, unknown> = { ...r };
    for (const w of ['day_1', 'day_7', 'day_30'] as const) {
      row[`${w}_vs_median`] = r[w] !== null && medians[w] ? pctChange(r[w] as number, medians[w]) : null;
    }
    return row;
  });

  let latest: Record<string, unknown> | null = null;
  const newest = labels.live[0];
  if (newest?.published_at) {
    const ageH = (labels.now.getTime() - Date.parse(newest.published_at)) / 3600_000;
    const [unit, horizon]: [LaunchUnit, number] = ageH <= 168 ? ['hour', 168] : ['day', 30];
    const cmp = await launchComparison(db, labels, fAll, newest.id, unit, horizon);
    latest = {
      id: newest.id, title: newest.title, slug: newest.slug, published_at: newest.published_at,
      artwork_key: newest.artwork_key, age_hours: round1(ageH), stats: byId.get(newest.id) ?? null, ...cmp,
    };
  }

  const cutoff = toIso(new Date(labels.now.getTime() - 30 * 86400_000));
  const topRows = topWeek.rows.map((r) => ({ ...r, back_catalogue: !!(r.published_at && r.published_at < cutoff) }));
  const backShare = topRows.filter((r) => r.back_catalogue).reduce((a, r) => a + r.downloads, 0);

  const platforms = foldPlatforms(plat30.rows);
  const prevPlat = new Map(foldPlatforms(platPrev.rows).map((p) => [p.key, p.downloads]));
  for (const p of platforms) p.change = pctChange(p.downloads, prevPlat.get(p.key) ?? 0);

  // Insights
  const insights: Insight[] = [];
  const status = latest?.status as LaunchStatus | null | undefined;
  if (latest && status && status.vs_typical_percent !== null) {
    const unitWord = latest.unit === 'hour' ? 'hours' : 'days';
    const better = status.vs_typical_percent >= 0;
    insights.push({
      level: status.above_p75 ? 'good' : status.below_p25 ? 'warning' : 'info',
      icon: better ? '▲' : '▼',
      text: `${latest.title} is ${Math.abs(status.vs_typical_percent).toFixed(0)}% ${better ? 'ahead of' : 'behind'} a typical launch`,
      meta:
        `${fmtN(status.value)} downloads after ${status.at} ${unitWord}, typical is ${fmtN(status.typical)}` +
        (status.above_p75 ? ' (top quarter of recent releases)' : status.below_p25 ? ' (bottom quarter of recent releases)' : ''),
      link: `/admin/stats/episodes/${encodeURIComponent(String(latest.slug))}`,
      link_text: 'Episode stats',
    });
  }
  const scheduled = extras.scheduled ? (JSON.parse(String(extras.scheduled)) as { id: number; title: string; published_at: string }) : null;
  if (labels.live.length >= 4) {
    const gaps: number[] = [];
    for (let i = 0; i < Math.min(10, labels.live.length - 1); i++) {
      gaps.push(Math.floor((Date.parse(labels.live[i].published_at!) - Date.parse(labels.live[i + 1].published_at!)) / 86400_000));
    }
    const usual = median(gaps);
    const since = Math.floor((labels.now.getTime() - Date.parse(labels.live[0].published_at!)) / 86400_000);
    if (scheduled) {
      const when = parseUtc(scheduled.published_at)!;
      insights.push({
        level: 'info',
        icon: '◷',
        text: `Next release: ${scheduled.title}`,
        meta: when.toLocaleString('en-GB', { timeZone: labels.tz, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }),
        link: `/admin/episodes/${scheduled.id}`,
        link_text: 'Edit',
      });
    } else if (usual && since > usual * 1.5 && since >= 7) {
      insights.push({
        level: 'warning',
        icon: '!',
        text: `${since} days since the last release`,
        meta: `You usually release every ${usual.toFixed(0)} days. Nothing is scheduled.`,
        link: '/admin/episodes/new',
        link_text: 'New episode',
      });
    }
  }
  const flagged = new Set<string>();
  for (const a of findAnomalies(daily, today, 14).slice(-3).reverse()) {
    flagged.add(a.date);
    const ratio = a.typical ? a.downloads / a.typical : 0;
    const rels = releases(labels, { start: addDays(a.date, -1), end: a.date });
    insights.push({
      level: a.kind === 'spike' ? 'good' : 'serious',
      icon: a.kind === 'spike' ? '↑' : '↓',
      text: `${a.kind === 'spike' ? 'Spike' : 'Dip'} on ${fmtDay(a.date)}: ${fmtN(a.downloads)} downloads, ${ratio.toFixed(1)}× a typical day${rels.length ? ` (${rels[0].title} released)` : ''}`,
      meta: `Typical day is ${fmtN(a.typical)}`,
      link: `/admin/stats?start=${a.date}&end=${a.date}`,
      link_text: 'Explain',
    });
  }
  if (trendPoints.length) {
    const best = trendPoints.reduce((a, b) => (b.downloads > a.downloads ? b : a));
    if (best.t >= addDays(today, -7) && best.downloads > 0 && !flagged.has(best.t)) {
      insights.push({
        level: 'good',
        icon: '★',
        text: `Best day in 90 days: ${fmtDay(best.t)}`,
        meta: `${fmtN(best.downloads)} downloads`,
        link: `/admin/stats?start=${best.t}&end=${best.t}`,
        link_text: 'Explain',
      });
    }
  }
  for (const m of movers(platMove, platMovePrev, 40, 2)) {
    if (m.change !== null && Math.abs(m.change) >= 25) {
      insights.push({
        level: 'info',
        icon: m.change > 0 ? '▲' : '▼',
        text: `${m.label} ${m.change > 0 ? 'up' : 'down'} ${Math.abs(m.change).toFixed(0)}% this month`,
        meta: `${fmtN(m.downloads)} downloads in 30 days, ${fmtN(m.previous)} the 30 before`,
        link: `/admin/stats?range=60d&platform=${encodeURIComponent(String(m.key))}`,
        link_text: 'Explore',
      });
    }
  }
  for (const m of movers(cMove, cMovePrev, 40, 1)) {
    if (m.change !== null && m.change >= 40) {
      insights.push({
        level: 'info',
        icon: '▲',
        text: `${m.label} up ${m.change.toFixed(0)}% this month`,
        meta: `${fmtN(m.downloads)} downloads in 30 days, ${fmtN(m.previous)} the 30 before`,
        link: `/admin/stats?range=60d&country=${encodeURIComponent(String(m.key))}`,
        link_text: 'Explore',
      });
    }
  }
  try {
    const yt = await getSetting<Record<string, unknown>>(db, 'youtube', {});
    if (yt.enabled && yt.last_error) {
      insights.push({ level: 'critical', icon: '!', text: 'YouTube views are not syncing', meta: String(yt.last_error).slice(0, 160), link: '/admin/youtube', link_text: 'YouTube settings' });
    }
  } catch {
    /* settings unreadable: skip */
  }
  const order = { critical: 0, serious: 1, warning: 2, good: 3, info: 4 };
  insights.sort((a, b) => order[a.level] - order[b.level]);

  return {
    today,
    timezone: labels.tz,
    podcast_title: labels.title,
    artwork_key: labels.artwork_key,
    kpis: {
      last_30: t30.downloads,
      last_30_change: pctChange(t30.downloads, tp30.downloads),
      last_7: t7.downloads,
      last_7_change: pctChange(t7.downloads, tp7.downloads),
      per_day_30: t30.per_day,
      all_time: tAll.downloads,
      since: bounds.first ?? today,
      listeners_30: t30.unique_ips,
      listeners_30_change: pctChange(t30.unique_ips, tp30.unique_ips),
      youtube_share_30: t30.downloads ? round1((t30.youtube / t30.downloads) * 100) : 0,
      back_catalogue_share_30: t30.downloads ? round1((cat / t30.downloads) * 100) : 0,
      complete_share_30: t30.downloads ? round1((t30.complete / t30.downloads) * 100) : 0,
      episodes_live: labels.live.length,
    },
    trend: { labels: trendPoints.map((p) => p.t), downloads: trendPoints.map((p) => p.downloads), average: avg, releases: rel },
    latest,
    recent,
    medians,
    top_week: topRows,
    top_week_back_share: topWeek.total ? round1((backShare / topWeek.total) * 100) : 0,
    platforms,
    countries: countries.rows,
    countries_total: countries.total,
    insights: insights.slice(0, 7),
    scheduled,
    drafts: num(extras.drafts),
  };
}

// ---------------------------------------------------------------------------
// Episode stats page
// ---------------------------------------------------------------------------

/** Launch row, neighbouring releases and YouTube videos for one episode. */
export async function episodeSummary(db: D1Database, labels: Labels, episodeId: number) {
  const ep = labels.episodes.get(episodeId);
  if (!ep) return null;
  const [bounds, youtube] = await runQueries(db, [
    boundsQuery(db),
    q(db, 'SELECT video_id, title, total_views FROM youtube_videos WHERE episode_id = ? ORDER BY total_views DESC', [episodeId], (r) =>
      r.map((x) => ({ video_id: String(x.video_id), title: String(x.title ?? ''), views: num(x.total_views) })),
    ),
  ] as const);
  const fAll = makeFilters(bounds.first ?? labels.today, labels.today);
  const [table] = await runQueries(db, [launchTableQuery(db, labels, fAll)] as const);
  const idx = labels.live.findIndex((e) => e.id === episodeId);
  const row = table.find((r) => r.id === episodeId) ?? null;
  let comparison: LaunchComparison | null = null;
  if (ep.live && ep.published_at) {
    const ageH = (labels.now.getTime() - Date.parse(ep.published_at)) / 3600_000;
    comparison = await launchComparison(db, labels, fAll, episodeId, ageH <= 168 ? 'hour' : 'day', ageH <= 168 ? 168 : 90);
  }
  return {
    episode: { id: ep.id, guid: ep.guid, slug: ep.slug, title: ep.title, status: ep.status, published_at: ep.published_at, artwork_key: ep.artwork_key, live: ep.live },
    launch_row: row,
    neighbours: idx >= 0 ? table.slice(Math.max(0, idx - 3), idx + 4) : [],
    youtube_videos: youtube,
    episodes_count: labels.live.length,
    data_start: bounds.first,
    comparison,
  };
}

// ---------------------------------------------------------------------------
// Smaller endpoints
// ---------------------------------------------------------------------------

/** Today's counted downloads and listeners. */
export function quickStatsQuery(db: D1Database, labels: Labels): Query<{ today_downloads: number; today_unique_ips: number }> {
  return q(db, `SELECT COALESCE(SUM(views), 0) AS n, COUNT(DISTINCT ip) AS ips FROM downloads WHERE date = ? AND is_unique = 1`, [labels.today], (r) => ({
    today_downloads: num(r[0]?.n),
    today_unique_ips: num(r[0]?.ips),
  }));
}

/** Old /api/download-trend: daily (weekly past a year) downloads with release markers. */
export async function downloadTrend(db: D1Database, labels: Labels, days: number | 'all') {
  let start: string;
  if (days === 'all') {
    const [b] = await runQueries(db, [boundsQuery(db)] as const);
    start = b.first ?? addDays(labels.today, -90);
  } else start = addDays(labels.today, -days);
  const f = makeFilters(start, labels.today);
  const totalDays = daysBetween(start, labels.today);
  const weekly = totalDays > 365;
  const [series] = await runQueries(db, [timeseriesQuery(db, f, weekly ? 'week' : 'day')] as const);
  return {
    data: series.map((p) => ({ date: p.t, downloads: p.downloads })),
    episodes: releases(labels, f).map((r) => ({ date: r.date, title: r.title, slug: r.slug })),
    granularity: weekly ? 'weekly' : 'daily',
    start_date: start,
    end_date: labels.today,
    total_days: totalDays,
  };
}

/** Row counts and date range of the downloads table, plus the database size. */
export async function databaseStats(db: D1Database) {
  const res = await db
    .prepare(
      `SELECT COUNT(*) AS total, MIN(date) AS first, MAX(date) AS last,
              SUM(is_unique) AS counted, SUM(CASE WHEN source = 'youtube' THEN 1 ELSE 0 END) AS youtube_rows,
              SUM(CASE WHEN is_bot = 1 OR is_metadata = 1 OR is_filtered = 1 THEN 1 ELSE 0 END) AS noise_rows
         FROM downloads`,
    )
    .all<Row>();
  const r = res.results[0] ?? {};
  const size = num((res.meta as { size_after?: number }).size_after);
  return {
    total_records: num(r.total),
    counted_records: num(r.counted),
    youtube_records: num(r.youtube_rows),
    noise_records: num(r.noise_rows),
    first_date: (r.first as string) ?? null,
    last_date: (r.last as string) ?? null,
    database_size_mb: Math.round((size / 1048576) * 100) / 100,
  };
}

/** Keyed (HMAC, like maskIp) so the short id can't be brute-forced back to an IP. */
async function listenerId(ip: string, ua: string, secret: string): Promise<string> {
  return (await ipHash(`${ip}:${ua}`, secret)).slice(0, 6);
}

const mb = (n: number) => (n / 1048576).toFixed(1);

/**
 * Most recent audio requests (all categories, YouTube excluded), as the old "recent listens"
 * panels showed them: download_type is bot, duplicate or listen; listener_id is a 6-character
 * keyed hash of IP + user agent (`secret` is the deployment's SECRET_KEY).
 */
export async function recentDownloads(db: D1Database, labels: Labels, opts: { secret: string; episodeId?: number; limit?: number; showBots?: boolean }) {
  const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
  const where = [`source = 'media'`, `is_metadata = 0`, `is_filtered = 0`];
  const params: Param[] = [];
  if (opts.episodeId) {
    where.push('episode_id = ?');
    params.push(opts.episodeId);
  }
  if (!opts.showBots) where.push('is_bot = 0');
  const rows = (
    await db
      .prepare(`SELECT ${EVENT_COLUMNS}, is_unique FROM downloads WHERE ${where.join(' AND ')} ORDER BY ts DESC, id DESC LIMIT ?`)
      .bind(...params, limit)
      .all<Row>()
  ).results;
  let botsHidden = 0;
  if (!opts.showBots) {
    const r = await db
      .prepare(`SELECT COUNT(*) AS n FROM downloads WHERE source = 'media' AND is_bot = 1 AND ts >= ?${opts.episodeId ? ' AND episode_id = ?' : ''}`)
      .bind(rows.length ? String(rows[rows.length - 1].ts) : toIso(labels.now), ...(opts.episodeId ? [opts.episodeId] : []))
      .first<{ n: number }>();
    botsHidden = num(r?.n);
  }
  const listens = await Promise.all(
    rows.map(async (r) => {
      const e = mapEvent(r, labels);
      const total = num(r.bytes_total);
      return {
        timestamp: e.time,
        episode: e.episode,
        episode_slug: e.slug,
        country: e.country_name || 'Unknown',
        country_code: e.country,
        country_flag: e.flag || '🌍',
        city: e.city,
        platform: e.platform,
        platform_key: e.platform_key,
        device: e.device,
        device_name: e.device_name,
        referrer: e.referrer,
        user_agent: e.user_agent,
        download_type: num(r.is_bot) || isBot(e.user_agent) ? 'bot' : num(r.is_unique) ? 'listen' : 'duplicate',
        listener_id: e.ip ? await listenerId(e.ip, e.user_agent, opts.secret) : '',
        byte_range: total ? `${mb(num(r.bytes_start))}-${mb(num(r.bytes_end))}/${mb(total)}MB` : '',
        complete: e.complete,
      };
    }),
  );
  return { listens, bots_hidden: botsHidden };
}

/** How requests were classified over the last `days` days (the old "data pipeline" panel). */
export async function pipeline(db: D1Database, labels: Labels, days = 7) {
  const start = addDays(labels.today, -(days - 1));
  const [perDay, bots, recent] = await runQueries(db, [
    q(db, `SELECT date, ${CATEGORY_SQL} AS category, COUNT(*) AS n FROM downloads WHERE date >= ? AND source = 'media' GROUP BY date, category ORDER BY date`, [start], (r) => r),
    q(db, `SELECT bot_name, COUNT(*) AS n FROM downloads WHERE date >= ? AND is_bot = 1 GROUP BY bot_name ORDER BY n DESC LIMIT 8`, [start], (r) =>
      r.map((x) => ({ label: String(x.bot_name || 'Unknown Bot'), count: num(x.n) })),
    ),
    q(db, `SELECT ${EVENT_COLUMNS} FROM downloads WHERE source = 'media' ORDER BY ts DESC, id DESC LIMIT 60`, [], (r) => r.map((x) => mapEvent(x, labels))),
  ] as const);
  const byDay = new Map<string, Record<string, number>>();
  const totals: Record<string, number> = {};
  for (const r of perDay) {
    const d = String(r.date);
    const c = String(r.category);
    const rec = byDay.get(d) ?? {};
    rec[c] = num(r.n);
    byDay.set(d, rec);
    totals[c] = (totals[c] ?? 0) + num(r.n);
  }
  const daysOut = [];
  for (let d = start; d <= labels.today; d = addDays(d, 1)) daysOut.push({ date: d, ...(byDay.get(d) ?? {}) });
  return { days: daysOut, totals, top_bots: bots, recent };
}

// ---------------------------------------------------------------------------
// Download log (raw rows of every category, filterable)
// ---------------------------------------------------------------------------

export interface DownloadLogOptions {
  /** Inclusive local dates. */
  start?: string;
  end?: string;
  category?: string;
  /** Free text: matched against user agent, file, referrer, network owner, city (and IP when searchIp). */
  search?: string;
  /** Also match `search` against raw IPs. Admins only: anyone else could recover an address digit by digit. */
  searchIp?: boolean;
  episodeId?: number;
  platform?: string;
  country?: string;
  /** Exact IP (callers resolve masked listener tokens first, see resolveListener). */
  ip?: string;
  source?: 'media' | 'youtube' | 'all';
  /** Cursor from the previous page ("ts|id"). */
  before?: string;
  limit?: number;
}

export async function downloadLog(db: D1Database, labels: Labels, o: DownloadLogOptions = {}) {
  const limit = Math.max(1, Math.min(500, o.limit ?? 100));
  const where: string[] = [];
  const params: Param[] = [];
  if (o.start && isDay(o.start)) {
    where.push('ts >= ?');
    params.push(toIso(zonedToUtc(`${o.start}T00:00`, labels.tz)));
  }
  if (o.end && isDay(o.end)) {
    where.push('ts < ?');
    params.push(toIso(zonedToUtc(`${addDays(o.end, 1)}T00:00`, labels.tz)));
  }
  const cat = o.category;
  if (cat === 'listen') where.push('is_unique = 1');
  else if (cat === 'filtered') where.push('is_filtered = 1');
  else if (cat === 'bot') where.push('is_bot = 1 AND is_filtered = 0');
  else if (cat === 'metadata') where.push('is_metadata = 1 AND is_bot = 0 AND is_filtered = 0');
  else if (cat === 'duplicate') where.push('is_unique = 0 AND is_bot = 0 AND is_metadata = 0 AND is_filtered = 0');
  else if (cat === 'not_bot') where.push('is_bot = 0');
  if (o.source && o.source !== 'all') {
    where.push('source = ?');
    params.push(o.source);
  }
  if (o.episodeId) {
    where.push('episode_id = ?');
    params.push(o.episodeId);
  }
  if (o.platform) {
    where.push('platform = ?');
    params.push(o.platform);
  }
  if (o.country) {
    where.push('country_code = ?');
    params.push(o.country.toUpperCase());
  }
  if (o.ip) {
    where.push('ip = ?');
    params.push(o.ip);
  }
  if (o.search) {
    const like = `%${o.search.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
    const cols = ['user_agent', 'filename', 'referrer', 'as_org', 'city', ...(o.searchIp ? ['ip'] : [])];
    where.push(`(${cols.map((col) => `${col} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    params.push(...cols.map(() => like));
  }
  if (o.before) {
    const [ts, id] = o.before.split('|');
    if (ts && id && /^\d+$/.test(id)) {
      where.push('(ts < ? OR (ts = ? AND id < ?))');
      params.push(ts, ts, Number(id));
    }
  }
  const rows = (
    await db
      .prepare(`SELECT ${EVENT_COLUMNS}, filename, asn FROM downloads ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC, id DESC LIMIT ?`)
      .bind(...params, limit + 1)
      .all<Row>()
  ).results;
  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  const entries = page.map((r) => ({ ...mapEvent(r, labels), file: String(r.filename ?? ''), asn: r.asn == null ? null : num(r.asn) }));
  const last = page[page.length - 1];
  return { entries, next: more && last ? `${last.ts}|${last.id}` : null };
}

/** Find the IP behind a masked listener token ("86.25.116.x#3f9a2c1e"). */
export async function resolveListener(db: D1Database, token: string, hash: (ip: string) => Promise<string>): Promise<string | null> {
  const m = /^(.+?)(?:\.x|::x)#([0-9a-f]{8})$/.exec(token.trim());
  if (!m) return null;
  const [, prefix, h] = m;
  const like = prefix.includes(':') ? `${prefix}:%` : `${prefix}.%`;
  const rows = (await db.prepare('SELECT DISTINCT ip FROM downloads WHERE ip LIKE ? LIMIT 5000').bind(like).all<{ ip: string }>()).results;
  for (const r of rows) if ((await hash(r.ip)) === h) return r.ip;
  return null;
}

// ---------------------------------------------------------------------------
// Forensics: who is behind the numbers (bots that slipped through, scrapers, sweeps)
// ---------------------------------------------------------------------------

const REAL_IP = `source <> 'youtube'`;
const FORENSIC_SCAN_DAYS = 60;
const FORENSIC_ANOMALY_DAYS = 45;

function topBy<T>(items: Map<string, number>): string {
  let best = '';
  let n = -1;
  for (const [k, v] of items) if (v > n) [best, n] = [k, v];
  return best;
}

/**
 * Evidence for "is this growth real?": per-anomaly fingerprints (concentration by IP, network,
 * hour, back-catalogue sweeps), IPs and networks that do not behave like listeners, a referrer
 * audit, outdated browsers and suspect volume. IPs are raw: mask with maskListeners() before
 * showing them to non-admins or sending them to an AI provider.
 */
export async function forensics(db: D1Database, labels: Labels) {
  const today = labels.today;
  const scanStart = addDays(today, -(FORENSIC_SCAN_DAYS - 1));
  const f30 = makeFilters(addDays(today, -29), today);
  const p30 = previousPeriod(f30);
  const f45 = makeFilters(addDays(today, -(FORENSIC_ANOMALY_DAYS - 1)), today);
  const fAnom = makeFilters(addDays(today, -(FORENSIC_ANOMALY_DAYS + 14)), addDays(today, -1));
  const w45 = whereSql(f45);
  const net = networkSql('ip');
  const suspect = (f: StatsFilters) =>
    q(
      db,
      `SELECT COALESCE(SUM(n), 0) AS n, COUNT(DISTINCT ip) AS ips FROM (
         SELECT ip, date, SUM(views) AS n, COUNT(DISTINCT episode_id) AS e FROM downloads
          WHERE is_unique = 1 AND date >= ? AND date <= ? AND ${REAL_IP} GROUP BY ip, date)
        WHERE e >= 10 OR n >= 15`,
      [f.start, f.end],
      (r) => ({ downloads: num(r[0]?.n), ips: num(r[0]?.ips) }),
    );

  const [t30, tp30, daily, topIpDay, anomalyDaily, ipScan, netScan, netPeaks, refs, outdated, baseline, sus30, susPrev, unknownCountry] = await runQueries(db, [
    totalsQuery(db, f30),
    totalsQuery(db, p30),
    q(
      db,
      `SELECT date, SUM(views) AS n, COUNT(DISTINCT CASE WHEN ${REAL_IP} THEN ip END) AS ips,
              COALESCE(SUM(CASE WHEN source = 'youtube' THEN views END), 0) AS yt
         FROM downloads WHERE ${w45.sql} GROUP BY date ORDER BY date`,
      w45.params,
      (r) => r.map((x) => ({ date: String(x.date), downloads: num(x.n), ips: num(x.ips), youtube: num(x.yt) })),
    ),
    q(db, `SELECT date, MAX(n) AS top FROM (SELECT date, ip, COUNT(*) AS n FROM downloads WHERE ${w45.sql} AND ${REAL_IP} GROUP BY date, ip) GROUP BY date`, w45.params, (r) =>
      new Map(r.map((x) => [String(x.date), num(x.top)])),
    ),
    dailyQuery(db, fAnom),
    q(
      db,
      `WITH per AS (SELECT ip, date, COUNT(*) AS n, COUNT(DISTINCT episode_id) AS e FROM downloads
                     WHERE is_unique = 1 AND date >= ? AND date <= ? AND ${REAL_IP} GROUP BY ip, date)
       SELECT ip, SUM(n) AS total, MAX(n) AS peak, MAX(e) AS peak_eps, COUNT(*) AS days FROM per
        GROUP BY ip HAVING MAX(e) >= 10 OR MAX(n) >= 15 ORDER BY total DESC LIMIT 15`,
      [scanStart, today],
      (r) => r,
    ),
    q(
      db,
      `SELECT ${net} AS net, COUNT(*) AS n, COUNT(DISTINCT ip) AS ips, COUNT(DISTINCT user_agent) AS uas,
              COUNT(DISTINCT episode_id) AS eps, COUNT(DISTINCT date) AS days, group_concat(DISTINCT country_code) AS countries,
              COUNT(DISTINCT ip || '|' || user_agent) AS pairs
         FROM downloads WHERE is_unique = 1 AND date >= ? AND date <= ? AND ${REAL_IP}
        GROUP BY net HAVING COUNT(*) >= 25 ORDER BY n DESC LIMIT 40`,
      [scanStart, today],
      (r) => r,
    ),
    q(
      db,
      `SELECT net, date, n FROM (
         SELECT net, date, n, ROW_NUMBER() OVER (PARTITION BY net ORDER BY n DESC) AS rn FROM (
           SELECT ${net} AS net, date, COUNT(*) AS n FROM downloads
            WHERE is_unique = 1 AND date >= ? AND date <= ? AND ${REAL_IP} GROUP BY net, date))
        WHERE rn = 1`,
      [scanStart, today],
      (r) => new Map(r.map((x) => [String(x.net), { date: String(x.date), n: num(x.n) }])),
    ),
    q(
      db,
      `SELECT referrer, COUNT(*) AS n, COUNT(DISTINCT ip) AS ips, COUNT(DISTINCT user_agent) AS uas, COUNT(DISTINCT date) AS days,
              group_concat(DISTINCT country_code) AS countries, COUNT(DISTINCT episode_id) AS eps
         FROM downloads WHERE is_unique = 1 AND date >= ? AND date <= ? AND referrer IS NOT NULL AND trim(referrer) NOT IN ('', '-')
        GROUP BY referrer ORDER BY n DESC LIMIT 15`,
      [scanStart, today],
      (r) => r,
    ),
    q(
      db,
      `SELECT COUNT(*) AS n, COUNT(DISTINCT ip) AS ips,
              (SELECT user_agent FROM downloads WHERE is_unique = 1 AND date >= ?1 AND date <= ?2 AND ${REAL_IP} AND (
                 (instr(user_agent, 'Firefox/') > 0 AND CAST(substr(user_agent, instr(user_agent, 'Firefox/') + 8, 4) AS INTEGER) < 100)
                 OR (instr(user_agent, 'Chrome/') > 0 AND CAST(substr(user_agent, instr(user_agent, 'Chrome/') + 7, 4) AS INTEGER) < 100))
               GROUP BY user_agent ORDER BY COUNT(*) DESC LIMIT 1) AS example
         FROM downloads WHERE is_unique = 1 AND date >= ?1 AND date <= ?2 AND ${REAL_IP} AND (
               (instr(user_agent, 'Firefox/') > 0 AND CAST(substr(user_agent, instr(user_agent, 'Firefox/') + 8, 4) AS INTEGER) < 100)
            OR (instr(user_agent, 'Chrome/') > 0 AND CAST(substr(user_agent, instr(user_agent, 'Chrome/') + 7, 4) AS INTEGER) < 100))`,
      [scanStart, today],
      (r) => ({ downloads: num(r[0]?.n), ips: num(r[0]?.ips), example: String(r[0]?.example ?? '') }),
    ),
    q(db, `SELECT COUNT(*) AS n FROM downloads WHERE is_unique = 1 AND date >= ? AND date <= ? AND ${REAL_IP} GROUP BY ip, date`, [scanStart, today], (r) => {
      const vals = r.map((x) => num(x.n)).sort((a, b) => a - b);
      if (!vals.length) return null;
      return { median: median(vals), p95: vals[Math.floor(vals.length * 0.95)], p99: vals[Math.floor(vals.length * 0.99)], ip_days: vals.length };
    }),
    suspect(f30),
    suspect(p30),
    q(db, `SELECT COUNT(*) AS n FROM downloads WHERE ${whereSql(f30).sql} AND country_code = '' AND ${REAL_IP}`, whereSql(f30).params, (r) => num(r[0]?.n)),
  ] as const);

  // Fingerprint each spike or dip.
  const anomalyRows = findAnomalies(anomalyDaily, today, FORENSIC_ANOMALY_DAYS);
  const fpQueries = anomalyRows.flatMap((a) => {
    const w = whereSql(makeFilters(a.date, a.date));
    return [
      q(db, `SELECT ip, COUNT(*) AS n, COUNT(DISTINCT episode_id) AS eps, COUNT(DISTINCT user_agent) AS uas, MAX(country_code) AS cc,
                    MIN(ts) AS first, MAX(ts) AS last, MAX(user_agent) AS ua, MAX(referrer) AS ref
               FROM downloads WHERE ${w.sql} AND ${REAL_IP} GROUP BY ip ORDER BY n DESC LIMIT 3`, w.params, (r) => r),
      q(db, `SELECT ${net} AS net, COUNT(*) AS n, COUNT(DISTINCT ip) AS ips, COUNT(DISTINCT user_agent) AS uas,
                    COUNT(DISTINCT episode_id) AS eps, group_concat(DISTINCT country_code) AS countries
               FROM downloads WHERE ${w.sql} AND ${REAL_IP} GROUP BY net ORDER BY n DESC LIMIT 3`, w.params, (r) => r),
      q(db, `SELECT COUNT(*) AS n, COUNT(DISTINCT ip) AS ips,
                    (SELECT hour || ':' || COUNT(*) FROM downloads WHERE ${w.sql} AND ${REAL_IP} GROUP BY hour ORDER BY COUNT(*) DESC LIMIT 1) AS peak
               FROM downloads WHERE ${w.sql} AND ${REAL_IP}`, [...w.params, ...w.params], (r) => r[0] ?? {}),
      q(db, `SELECT COUNT(*) AS ips, COALESCE(SUM(n), 0) AS n FROM (
               SELECT ip, COUNT(*) AS n, COUNT(DISTINCT episode_id) AS e FROM downloads WHERE ${w.sql} AND ${REAL_IP} GROUP BY ip) WHERE e >= 10`, w.params, (r) => r[0] ?? {}),
      q(db, `SELECT episode_id, SUM(views) AS n FROM downloads WHERE ${w.sql} AND episode_id IS NOT NULL GROUP BY episode_id`, w.params, (r) => r),
    ];
  });
  // Per-IP detail for the IP scan.
  const scanIps = ipScan.map((r) => String(r.ip));
  const detailQueries = scanIps.length
    ? [
        q(db, `SELECT ip, user_agent, referrer, platform, country_code, is_complete, COUNT(*) AS n FROM downloads
                WHERE is_unique = 1 AND date >= ? AND date <= ? AND ip IN (${scanIps.map(() => '?').join(', ')})
                GROUP BY ip, user_agent, referrer, platform, country_code, is_complete`, [scanStart, today, ...scanIps], (r) => r),
        q(db, `SELECT ip, date, COUNT(*) AS n, MIN(ts) AS first, MAX(ts) AS last FROM downloads
                WHERE is_unique = 1 AND date >= ? AND date <= ? AND ip IN (${scanIps.map(() => '?').join(', ')})
                GROUP BY ip, date`, [scanStart, today, ...scanIps], (r) => r),
      ]
    : [];
  const more = (await runQueries(db, [...fpQueries, ...detailQueries])) as Row[][];

  const hhmm = (ts: unknown) => {
    const d = parseUtc(String(ts ?? ''));
    if (!d) return '';
    const p = zonedParts(d, labels.tz);
    return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
  };
  const netLabel = (n: string) => (n.includes(':') ? `${n}::/48` : `${n}.x.x`);
  const fingerprints = anomalyRows.map((a, i) => {
    const [topIps, topNets, sumRows, sweep, eps] = more.slice(i * 5, i * 5 + 5) as unknown as [Row[], Row[], Row, Row, Row[]];
    const real = num(sumRows.n);
    const ips = num(sumRows.ips);
    const [ph, pn] = String(sumRows.peak ?? '').split(':');
    const dayTotal = (eps as Row[]).reduce((s, r) => s + num(r.n), 0);
    const cutoff = toIso(new Date(Date.parse(a.date + 'T00:00:00Z') - 30 * 86400_000));
    const back = (eps as Row[]).reduce((s, r) => {
      const pub = labels.episodes.get(num(r.episode_id))?.published_at;
      return pub && pub < cutoff ? s + num(r.n) : s;
    }, 0);
    return {
      ...a,
      releases: releases(labels, { start: a.date, end: a.date }).map((r) => r.title),
      real_ip_downloads: real,
      ips,
      per_ip: ips ? Math.round((real / ips) * 100) / 100 : 0,
      top_ips: topIps.map((r) => ({
        ip: String(r.ip), downloads: num(r.n), episodes: num(r.eps), user_agents: num(r.uas), country: String(r.cc ?? ''),
        first: hhmm(r.first), last: hhmm(r.last), user_agent: String(r.ua ?? ''), referrer: String(r.ref ?? ''),
      })),
      top_networks: topNets.map((r) => ({
        net: netLabel(String(r.net ?? '')), downloads: num(r.n), ips: num(r.ips), user_agents: num(r.uas), episodes: num(r.eps), countries: String(r.countries ?? ''),
      })),
      peak_hour: ph !== undefined && ph !== '' ? { hour: Number(ph), downloads: Number(pn) } : null,
      sweeper_ips: num(sweep.ips),
      sweeper_downloads: num(sweep.n),
      distinct_episodes: eps.length,
      back_catalogue_share: dayTotal ? Math.round((back / dayTotal) * 100) : 0,
    };
  });

  const [ipDetail, ipDays] = (detailQueries.length ? more.slice(fpQueries.length) : [[], []]) as [Row[], Row[]];
  const ipScanOut = ipScan.map((r) => {
    const ip = String(r.ip);
    const det = ipDetail.filter((x) => x.ip === ip);
    const tally = (field: string) => {
      const m = new Map<string, number>();
      for (const x of det) m.set(String(x[field] ?? ''), (m.get(String(x[field] ?? '')) ?? 0) + num(x.n));
      return m;
    };
    const uas = tally('user_agent');
    const complete = det.filter((x) => num(x.is_complete) === 1).reduce((s, x) => s + num(x.n), 0);
    const days = ipDays.filter((x) => x.ip === ip).sort((a, b) => num(b.n) - num(a.n));
    const peak = days[0];
    const total = num(r.total);
    return {
      ip,
      country: topBy(tally('country_code')) || '??',
      total,
      peak_day_downloads: num(r.peak),
      peak_day_episodes: num(r.peak_eps),
      active_days: num(r.days),
      user_agents: uas.size,
      main_user_agent: topBy(uas),
      main_referrer: topBy(tally('referrer')) || '-',
      platform: platformLabel(topBy(tally('platform'))),
      whole_file_share: total ? Math.round((complete / total) * 100) : 0,
      peak_window: peak ? { date: String(peak.date), first: hhmm(peak.first), last: hhmm(peak.last), minutes: Math.round((Date.parse(String(peak.last)) - Date.parse(String(peak.first))) / 60000) } : null,
    };
  });

  const networks = netScan
    .map((r) => {
      const n = num(r.n);
      const ips = num(r.ips) || 1;
      const peak = netPeaks.get(String(r.net)) ?? { date: '', n: 0 };
      const reasons: string[] = [];
      if (peak.n / n >= 0.5 && peak.n >= 25 && n / ips >= 2) reasons.push(`${Math.round((peak.n / n) * 100)}% on ${peak.date}`);
      if (n / ips >= 5) reasons.push(`${Math.round(n / ips)} downloads per IP`);
      if (num(r.pairs) / ips >= 2) reasons.push(`each IP used ${(num(r.pairs) / ips).toFixed(1)} user agents on average (${num(r.uas)} distinct)`);
      if (num(r.eps) >= 15 && num(r.days) <= 3) reasons.push(`${num(r.eps)} episodes in ${num(r.days)} day(s)`);
      return { net: netLabel(String(r.net ?? '')), countries: String(r.countries ?? ''), downloads: n, ips: num(r.ips), user_agents: num(r.uas), episodes: num(r.eps), days: num(r.days), reasons };
    })
    .filter((x) => x.reasons.length)
    .slice(0, 12);

  const referrers = refs.map((r) => {
    const ref = String(r.referrer);
    const notes: string[] = [];
    if (!ref.includes('://')) notes.push('no scheme (browsers send full URLs like https://www.google.com/)');
    if (num(r.ips) === 1 && num(r.n) >= 10) notes.push('single IP');
    if (num(r.eps) >= 10 && num(r.days) === 1) notes.push(`${num(r.eps)} episodes in one day`);
    return { referrer: ref.slice(0, 120), downloads: num(r.n), ips: num(r.ips), user_agents: num(r.uas), days: num(r.days), countries: String(r.countries ?? ''), notes };
  });

  return {
    generated_at: toIso(labels.now),
    timezone: labels.tz,
    summary: {
      downloads_30: t30.downloads,
      downloads_prev_30: tp30.downloads,
      listeners_30: t30.unique_ips,
      suspect_30: sus30.downloads,
      suspect_ips_30: sus30.ips,
      suspect_prev_30: susPrev.downloads,
      unknown_country_30: unknownCountry,
      anomalies: fingerprints.length,
      flagged_ips: ipScanOut.length,
      flagged_networks: networks.length,
    },
    daily: daily.map((d) => ({ ...d, top_ip_downloads: topIpDay.get(d.date) ?? 0 })),
    anomalies: fingerprints,
    ip_scan: ipScanOut,
    networks,
    referrers,
    outdated_browsers: outdated,
    listener_baseline: baseline,
  };
}

export type Forensics = Awaited<ReturnType<typeof forensics>>;

/** Masks every listener IP in a forensics result (for non-admins and AI providers). */
export async function maskForensics(data: Forensics, mask: (ip: string) => Promise<string>): Promise<Forensics> {
  const out = structuredClone(data);
  for (const a of out.anomalies) for (const t of a.top_ips) t.ip = await mask(t.ip);
  for (const r of out.ip_scan) r.ip = await mask(r.ip);
  return out;
}

/** Markdown evidence brief from forensics() (for AI analysis or a download). */
export function forensicsMarkdown(d: Forensics, podcastTitle = ''): string {
  const L: string[] = [];
  const table = (headers: string[], rows: (string | number)[][]) =>
    rows.length
      ? ['| ' + headers.join(' | ') + ' |', '|' + headers.map(() => '---').join('|') + '|', ...rows.map((r) => '| ' + r.map((c) => String(c).replace(/\|/g, '/')).join(' | ') + ' |')].join('\n')
      : '(none)';
  const s = d.summary;
  L.push(`# Download evidence brief${podcastTitle ? `: ${podcastTitle}` : ''}`, '', `Generated ${d.generated_at}. Times are ${d.timezone}.`, '');
  L.push('## Summary');
  L.push(`- Last 30 days: ${s.downloads_30} downloads (previous 30: ${s.downloads_prev_30}), ${s.listeners_30} listener IPs.`);
  L.push(`- Suspect volume (IP-days with ≥10 episodes or ≥15 files): ${s.suspect_30} downloads from ${s.suspect_ips_30} IPs (previous 30: ${s.suspect_prev_30}).`);
  L.push(`- Downloads without a country: ${s.unknown_country_30}.`, '');
  L.push('## Daily downloads (last 45 days)');
  L.push(table(['Date', 'Downloads', 'Listener IPs', 'YouTube', 'Top IP'], d.daily.map((x) => [x.date, x.downloads, x.ips, x.youtube, x.top_ip_downloads])), '');
  L.push('## Spikes and dips');
  if (!d.anomalies.length) L.push('(none detected)');
  for (const a of d.anomalies) {
    L.push(`### ${a.date}: ${a.kind.toUpperCase()}, ${a.downloads} downloads vs a typical ${a.typical}`);
    if (a.releases.length) L.push(`- Released that day: ${a.releases.join('; ')}`);
    L.push(`- Concentration: ${a.ips} IPs, ${a.per_ip} downloads per IP; ${a.distinct_episodes} episodes; back catalogue ${a.back_catalogue_share}% of the day.`);
    if (a.peak_hour) L.push(`- Busiest hour ${String(a.peak_hour.hour).padStart(2, '0')}:00 with ${a.peak_hour.downloads} downloads.`);
    if (a.sweeper_ips) L.push(`- ${a.sweeper_ips} IP(s) fetched ≥10 different episodes, ${a.sweeper_downloads} downloads.`);
    for (const t of a.top_ips.slice(0, 2)) L.push(`- Top IP ${t.ip} (${t.country}): ${t.downloads} files, ${t.episodes} episodes, ${t.user_agents} user agent(s), ${t.first}–${t.last}, UA "${t.user_agent.slice(0, 70)}"`);
    for (const t of a.top_networks.slice(0, 2)) L.push(`- Top network ${t.net} (${t.countries}): ${t.downloads} files from ${t.ips} IPs, ${t.user_agents} user agents, ${t.episodes} episodes`);
  }
  L.push('', '## IPs that do not behave like listeners (last 60 days)');
  L.push(table(['IP', 'Country', 'Total', 'Peak day', 'Peak-day episodes', 'Days', 'UAs', 'Main UA', 'Referrer', 'Platform', 'Whole file'],
    d.ip_scan.map((r) => [r.ip, r.country, r.total, r.peak_day_downloads, r.peak_day_episodes, r.active_days, r.user_agents, r.main_user_agent.slice(0, 55), r.main_referrer, r.platform, `${r.whole_file_share}%`])));
  L.push('', '## Networks with automated-looking traffic');
  L.push(table(['Network', 'Countries', 'Downloads', 'IPs', 'UAs', 'Episodes', 'Days', 'Why'], d.networks.map((n) => [n.net, n.countries, n.downloads, n.ips, n.user_agents, n.episodes, n.days, n.reasons.join('; ')])));
  L.push('', '## Referrers');
  L.push(table(['Referrer', 'Downloads', 'IPs', 'UAs', 'Days', 'Countries', 'Notes'], d.referrers.map((r) => [r.referrer.slice(0, 60), r.downloads, r.ips, r.user_agents, r.days, r.countries, r.notes.join('; ') || '-'])));
  L.push('', `## Outdated browsers\n${d.outdated_browsers.downloads} downloads from ${d.outdated_browsers.ips} IPs${d.outdated_browsers.example ? `, most commonly "${d.outdated_browsers.example.slice(0, 80)}"` : ''}.`);
  if (d.listener_baseline) L.push('', `Typical listener: median ${d.listener_baseline.median} downloads per IP per day (95th percentile ${d.listener_baseline.p95}, 99th ${d.listener_baseline.p99}).`);
  L.push('', '## Caveats', '- Downloads count once per episode + IP + user agent per day, so one machine rotating user agents is counted several times.', '- YouTube views carry no IP, time of day or city.', '- Country and city come from Cloudflare (request.cf).');
  return L.join('\n');
}
