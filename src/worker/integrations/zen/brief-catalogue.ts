/**
 * Catalogue brief for Zen's episode recommendations (port of Docker PodKit's episode_brief).
 *
 * Gives the model what it needs to argue from comparables rather than general popularity: every
 * live episode with its launch windows, total, current (last 90 days) demand and YouTube views;
 * per-artist aggregates; launch benchmarks and the recent trend; and the planned episodes and
 * next numbers so it never recommends something already in the pipeline. Episodes released
 * before stats tracking was representative have unknown launch windows ("–"), not zero.
 */
import { zonedParts } from '../../lib/time';
import { getPodcast } from '../../lib/podcast';
import { dataBounds, fmt, isLive, launchTable, loadEpisodes, mdTable, median, representativeSince, type LaunchRow } from './stats';

const TITLE_RE = /^\s*([A-Za-z]+)(\d+)\s*[-–—]\s*(.+?)\s*[-–—]\s*(.+?)\s*$/;

/** 'RIFF072 - Tool - Lateralus' -> ['RIFF', 72, 'Tool', 'Lateralus']; null if it doesn't fit. */
export function parseTitle(title: string): [string, number, string, string] | null {
  const m = TITLE_RE.exec(title || '');
  return m ? [m[1].toUpperCase(), Number(m[2]), m[3], m[4]] : null;
}

/** Next codes in the show's numbering, e.g. ['RIFF097', 'RIFF098', 'RIFF099']. */
export function nextCodes(titles: string[], count = 3): string[] {
  const parsed = titles.map(parseTitle).filter((p): p is [string, number, string, string] => !!p);
  if (!parsed.length) return [];
  const counts = new Map<string, number>();
  for (const p of parsed) counts.set(p[0], (counts.get(p[0]) ?? 0) + 1);
  const prefix = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const mine = parsed.filter((p) => p[0] === prefix);
  const width = Math.max(3, ...mine.map((p) => String(p[1]).length));
  const top = Math.max(...mine.map((p) => p[1]));
  return Array.from({ length: count }, (_, i) => `${prefix}${String(top + i + 1).padStart(width, '0')}`);
}

export interface CatalogueBrief {
  brief: string;
  next_codes: string;
  top_performers: string;
  all_titles: string;
  total_episodes: number;
}

type Row = LaunchRow & {
  code: string;
  artist: string;
  album: string;
  known: boolean;
  d1: number | null;
  d7: number | null;
  d30: number | null;
  d90: number | null;
};

export async function buildCatalogueBrief(env: Env, now = new Date()): Promise<CatalogueBrief> {
  const db = env.DB;
  const podcast = await getPodcast(db);
  const tz = podcast.timezone || 'Europe/London';
  const today = zonedParts(now, tz).date;
  const nowIso = now.toISOString();
  const episodes = await loadEpisodes(db, tz);
  const live = episodes.filter((e) => isLive(e, nowIso));
  const [table, bounds, representative] = await Promise.all([launchTable(db, live, today), dataBounds(db), representativeSince(db, today)]);
  const trackingStart = bounds?.start ?? today;
  const reliableFrom = representative && representative > trackingStart ? representative : trackingStart;

  const rows: Row[] = table.map((r) => {
    const known = r.pub >= reliableFrom;
    const p = parseTitle(r.title);
    return {
      ...r,
      code: p ? `${p[0]}${String(p[1]).padStart(3, '0')}` : '',
      artist: p ? p[2] : '',
      album: p ? p[3] : r.title,
      known,
      d1: known ? r.day_1 : null,
      d7: known ? r.day_7 : null,
      d30: known ? r.day_30 : null,
      d90: known ? r.day_90 : null,
    };
  });

  const tracked = rows.filter((r) => r.known);
  const recent10 = tracked.slice(0, 10);
  const earlier = tracked.slice(10);
  const med = (xs: Row[], k: 'd1' | 'd7' | 'd30' | 'd90') => {
    const m = median(xs.map((r) => r[k]));
    return m === null ? null : Math.round(m);
  };
  const bench = { d1: med(tracked, 'd1'), d7: med(tracked, 'd7'), d30: med(tracked, 'd30'), d90: med(tracked, 'd90') };
  const benchRecent = { d1: med(recent10, 'd1'), d7: med(recent10, 'd7'), d30: med(recent10, 'd30') };
  const benchEarlier = { d1: med(earlier, 'd1'), d7: med(earlier, 'd7'), d30: med(earlier, 'd30') };
  const growth = benchRecent.d7 && benchEarlier.d7 ? Math.round((benchRecent.d7 / benchEarlier.d7) * 10) / 10 : null;

  const artists = new Map<string, Row[]>();
  for (const r of rows) if (r.artist) (artists.get(r.artist) ?? artists.set(r.artist, []).get(r.artist)!).push(r);
  const artistRows = [...artists.entries()]
    .map(([name, eps]) => ({
      name,
      n: eps.length,
      avg: Math.round(eps.reduce((s, e) => s + e.total, 0) / eps.length),
      d7: med(eps, 'd7'),
      d30: med(eps, 'd30'),
      last90: eps.reduce((s, e) => s + e.last90, 0),
      albums: [...eps].sort((a, b) => (a.pub < b.pub ? -1 : 1)).map((e) => e.album).join('; '),
    }))
    .sort((a, b) => b.avg - a.avg);

  const planned = episodes
    .filter((e) => e.status === 'draft' || (e.status === 'scheduled' && !isLive(e, nowIso)))
    .sort((a, b) => ((a.published_at ?? '9') < (b.published_at ?? '9') ? -1 : 1));
  const codes = nextCodes(episodes.map((e) => e.title));
  const last90Total = rows.reduce((s, r) => s + r.last90, 0);
  const longTail = [...rows].sort((a, b) => b.last90 - a.last90).slice(0, 12);
  const monthYear = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

  const lines: string[] = [];
  const add = (s = '') => lines.push(s);
  add(`Generated ${today}. ${rows.length} live episodes. Downloads include YouTube views of mapped videos.`);
  add(
    `PodKit's counts are representative from ${monthYear(reliableFrom)} (records start ${trackingStart}, but earlier months may hold only a fraction of the audience, ` +
      `presumably counted by a previous host). Episodes released before ${monthYear(reliableFrom)} have no launch-window data (shown as '–'), never treat that as a slow start. ` +
      `Their totals also miss that earlier listening, so for older episodes the last-90-days column is the fairest measure of demand.`,
  );
  add();
  add('## Launch benchmarks (median downloads after release)');
  add(
    mdTable(['Window', 'All tracked episodes', 'Latest 10 releases', 'Releases before those'], [
      ['Day 1', fmt(bench.d1), fmt(benchRecent.d1), fmt(benchEarlier.d1)],
      ['Day 7', fmt(bench.d7), fmt(benchRecent.d7), fmt(benchEarlier.d7)],
      ['Day 30', fmt(bench.d30), fmt(benchRecent.d30), fmt(benchEarlier.d30)],
      ['Day 90', fmt(bench.d90), '', ''],
    ]),
  );
  if (growth) add(`Recent launches reach ${growth}× the day-7 downloads of earlier ones: ${growth >= 1 ? 'the audience at launch has grown' : 'launches have softened'}.`);
  add(
    'Latest launches, newest first (day 1 / day 7 / day 30): ' +
      tracked
        .slice(0, 8)
        .map((r) => `${r.code || r.title} ${r.artist} ${fmt(r.d1)}/${fmt(r.d7)}/${fmt(r.d30)}`.replace(/\s+/g, ' '))
        .join('; '),
  );
  add();
  add('## Artists (average total per episode, median launch windows, current demand)');
  add(mdTable(['Artist', 'Episodes', 'Avg total', 'Median day 7', 'Median day 30', 'Last 90 days', 'Albums covered'], artistRows.map((a) => [a.name, a.n, fmt(a.avg), fmt(a.d7), fmt(a.d30), a.last90, a.albums])));
  add();
  add(`## Current demand: most-downloaded episodes in the last 90 days (${fmt(last90Total)} downloads in total)`);
  add(mdTable(['Episode', 'Released', 'Last 90 days', 'Share'], longTail.map((r) => [r.title, r.pub, r.last90, `${Math.round((r.last90 / (last90Total || 1)) * 100)}%`])));
  add();
  add('## Every live episode (newest first)');
  add(
    mdTable(
      ['Code', 'Artist', 'Album', 'Released', 'Day 1', 'Day 7', 'Day 30', 'Day 90', 'Total', 'Last 90 days', 'YouTube'],
      rows.map((r) => [r.code, r.artist, r.album, r.pub, fmt(r.d1), fmt(r.d7), fmt(r.d30), fmt(r.d90), fmt(r.total), r.last90, r.youtube]),
    ),
  );
  add();
  add('## Already planned (do not recommend these)');
  add(planned.map((e) => `- ${e.title} (${e.status}${e.pub ? ', ' + e.pub : ''})`).join('\n') || '- (nothing in drafts or scheduled)');
  if (codes.length) add(`\nNext episode codes: ${codes.join(', ')}. Titles follow the format "${codes[0]} - Artist - Album".`);

  const top = [...rows].sort((a, b) => b.total - a.total).slice(0, 15);
  return {
    brief: lines.join('\n'),
    next_codes: codes.join(', '),
    // Placeholders used by older custom prompts.
    top_performers: top.map((r) => `- "${r.title}": total ${fmt(r.total)}, day 7 ${fmt(r.d7)}`).join('\n'),
    all_titles: rows.map((r) => `- ${r.title}`).join('\n'),
    total_episodes: rows.length,
  };
}

