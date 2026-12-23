/**
 * Download figures for the public website (theme option `show_downloads`, off by default): the
 * counter on each episode in the list and the stats page it opens. Built from the same queries as
 * the admin console, so the numbers match, but only aggregates leave this file: no listener IDs,
 * cities, networks, referrers or individual requests.
 */
import {
  addDays, breakdownQuery, granularityFor, launchComparison, launchTableQuery, loadLabels, makeFilters, measurable, median,
  runQueries, timeseriesQuery, totalsQuery, type BreakdownRow, type Granularity, type LaunchComparison,
} from './queries';
import { loadClassifier } from './agent-lists';

/** Counted downloads per episode id (all time, YouTube views included, as the admin console's Total). */
export async function publicEpisodeCounts(db: D1Database): Promise<Record<string, number>> {
  const { results } = await db
    .prepare('SELECT episode_id AS id, SUM(views) AS n FROM downloads WHERE is_unique = 1 AND episode_id IS NOT NULL GROUP BY episode_id')
    .all<{ id: number; n: number }>();
  return Object.fromEntries(results.map((r) => [String(r.id), Number(r.n) || 0]));
}

export interface ShareRow {
  label: string;
  downloads: number;
  /** Percentage of the list's total. */
  share: number;
}

export interface PublicEpisodeStats {
  total: number;
  youtube: number;
  /** Null when the window isn't over yet, or the release predates the show's download records. */
  day_1: number | null;
  day_7: number | null;
  day_30: number | null;
  last_7_days: number;
  series: { granularity: Granularity; points: { t: string; downloads: number }[] };
  launch: LaunchComparison | null;
  sources: ShareRow[];
  /** Named apps, YouTube included; browsers and unidentified requests are only in `sources`. */
  apps: ShareRow[];
  devices: ShareRow[];
  /** Audio downloads only: YouTube reports no country for most views. */
  countries: ShareRow[];
  show: {
    episodes: number;
    total: number;
    youtube: number;
    last_30_days: number;
    /** Median first-30-day downloads of the latest 20 releases that are at least 30 days old. */
    typical_30_days: number | null;
    data_start: string | null;
  };
}

const UNIDENTIFIED = new Set(['', 'other', 'unknown']);

/** Largest first, cut to `limit` rows with the remainder folded into one row. */
export function shareRows(rows: { label: string; downloads: number }[], limit: number, restLabel: string): ShareRow[] {
  const sorted = rows.filter((r) => r.downloads > 0).sort((a, b) => b.downloads - a.downloads);
  const total = sorted.reduce((a, r) => a + r.downloads, 0);
  const top = sorted.slice(0, limit);
  const rest = sorted.slice(limit).reduce((a, r) => a + r.downloads, 0);
  if (rest) top.push({ label: restLabel, downloads: rest });
  return top.map((r) => ({ label: r.label, downloads: r.downloads, share: (r.downloads / total) * 100 }));
}

/** Platform rows grouped by where people listen. */
export function listenSources(platforms: Pick<BreakdownRow, 'key' | 'downloads'>[]): ShareRow[] {
  const by = { apps: 0, web: 0, youtube: 0, other: 0 };
  for (const r of platforms) {
    const k = String(r.key);
    by[k === 'web' || k === 'youtube' ? k : UNIDENTIFIED.has(k) ? 'other' : 'apps'] += r.downloads;
  }
  return shareRows(
    [
      { label: 'Podcast apps', downloads: by.apps },
      { label: 'Web browsers', downloads: by.web },
      { label: 'YouTube', downloads: by.youtube },
      { label: 'Unidentified', downloads: by.other },
    ],
    4,
    '',
  );
}

export async function publicEpisodeStats(db: D1Database, episodeId: number, now = new Date()): Promise<PublicEpisodeStats | null> {
  const [labels] = await Promise.all([loadLabels(db, now), loadClassifier(db)]);
  const ep = labels.live.find((e) => e.id === episodeId);
  if (!ep?.published_date) return null;
  const recorded = measurable(labels, ep);
  const start = recorded ? ep.published_date : labels.dataStart!;
  const f = makeFilters(start > labels.today ? labels.today : start, labels.today, { episodes: [episodeId] });
  // Breakdowns cover everything counted, so they add up to the total.
  const all = { ...f, start: labels.dataStart && labels.dataStart < f.start ? labels.dataStart : f.start };
  const auto = granularityFor(f);
  const granularity = auto === 'hour' ? 'day' : auto;
  const everything = makeFilters(all.start, labels.today);

  const [table, series, platforms, devices, countries, month] = await runQueries(db, [
    launchTableQuery(db, labels, everything),
    timeseriesQuery(db, f, granularity),
    breakdownQuery(db, all, 'platform', labels, 200),
    breakdownQuery(db, all, 'device_type', labels, 20),
    breakdownQuery(db, { ...all, source: 'podcast' }, 'country', labels, 250),
    totalsQuery(db, makeFilters(addDays(labels.today, -29), labels.today)),
  ] as const);
  const row = table.find((r) => r.id === episodeId);
  if (!row) return null;

  const ageHours = (now.getTime() - Date.parse(ep.published_at!)) / 3600_000;
  const launch = recorded
    ? await launchComparison(db, labels, everything, episodeId, ageHours <= 168 ? 'hour' : 'day', ageHours <= 168 ? 168 : 90)
    : null;

  const infoById = new Map(labels.live.map((e) => [e.id, e]));
  // The table is newest first.
  const recent = table.filter((r) => r.day_30 !== null && measurable(labels, infoById.get(r.id)!)).slice(0, 20).map((r) => r.day_30!);

  return {
    total: row.total,
    youtube: row.youtube,
    day_1: recorded ? row.day_1 : null,
    day_7: recorded ? row.day_7 : null,
    day_30: recorded ? row.day_30 : null,
    last_7_days: row.last_7_days,
    series: { granularity, points: series.map((p) => ({ t: p.t, downloads: p.downloads })) },
    launch,
    sources: listenSources(platforms.rows),
    apps: shareRows(platforms.rows.filter((r) => r.key !== 'web' && !UNIDENTIFIED.has(String(r.key))), 8, 'Other apps'),
    devices: shareRows(devices.rows, 6, 'Other'),
    countries: shareRows(countries.rows.filter((r) => r.key !== '??'), 8, 'Other countries'),
    show: {
      episodes: table.length,
      total: table.reduce((a, r) => a + r.total, 0),
      youtube: table.reduce((a, r) => a + r.youtube, 0),
      last_30_days: month.downloads,
      typical_30_days: recent.length >= 3 ? Math.round(median(recent)) : null,
      data_start: labels.dataStart,
    },
  };
}
