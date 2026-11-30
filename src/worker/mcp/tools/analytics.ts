/**
 * Analytics tools. Every count is unique downloads (`is_unique = 1`) weighted by `views`, so
 * imported YouTube view buckets count once per view. Day buckets (`date`, `hour`) are in the
 * show's timezone; results say which zone.
 */
import { all, stmt, type SqlValue } from '../../lib/db';
import { LIVE_EPISODES_WHERE, mapEpisode } from '../../lib/podcast';
import { nowIso, zonedParts } from '../../lib/time';
import {
  addDays,
  clampInt,
  dateRange,
  episodeFilter,
  episodeSummary,
  limitArg,
  platformName,
  resolveEpisode,
  type ToolContext,
} from '../context';
import { ToolError, type JsonSchema, type ToolDef } from '../registry';
import { EPISODE_REF } from './episodes';

const ANALYTICS_NOTE =
  'Downloads are unique downloads (one per listener per episode per day, bots removed; a listener is one IP address + app). ' +
  'Listener counts never include IP addresses. ' +
  'YouTube views of videos mapped to episodes are included as the "YouTube" platform. ' +
  "Dates are days in the show's timezone.";

const START_DATE: JsonSchema = { type: 'string', format: 'date', description: 'First day, YYYY-MM-DD (default: 30 days before end_date)' };
const END_DATE: JsonSchema = { type: 'string', format: 'date', description: 'Last day, YYYY-MM-DD (default: today)' };
const EPISODE_OPT: JsonSchema = { ...EPISODE_REF, description: 'Limit to one episode (id, slug or GUID)' };

const DL = 'COALESCE(SUM(views), 0)';
/** Distinct listeners (listener ID = keyed hash of IP + user agent), YouTube views excluded. */
const LISTENERS = `COUNT(DISTINCT CASE WHEN source = 'media' AND listener != '' THEN listener END)`;

async function batchRows<T = Record<string, unknown>>(db: D1Database, stmts: D1PreparedStatement[]): Promise<T[][]> {
  const res = await db.batch(stmts);
  return res.map((r) => (r.results ?? []) as T[]);
}

async function periodTotals(db: D1Database, start: string, end: string) {
  const rows = await all<{ downloads: number; listeners: number; unique_episodes: number }>(
    db,
    `SELECT ${DL} AS downloads, ${LISTENERS} AS listeners, COUNT(DISTINCT episode_id) AS unique_episodes
       FROM downloads WHERE date >= ? AND date <= ? AND is_unique = 1`,
    start,
    end,
  );
  const r = rows[0];
  return { downloads: Number(r?.downloads ?? 0), listeners: Number(r?.listeners ?? 0), unique_episodes: Number(r?.unique_episodes ?? 0) };
}

function referrerHost(ref: string): string {
  let s = ref.trim();
  if (!s) return '';
  if (!s.includes('://')) s = `http://${s}`;
  try {
    const host = new URL(s).hostname.toLowerCase();
    return host.startsWith('www.') ? host.slice(4) : host;
  } catch {
    return '';
  }
}

async function ownHosts(ctx: ToolContext): Promise<Set<string>> {
  const p = await ctx.podcast();
  const hosts = new Set<string>();
  for (const u of [p.base_url, p.website_url, ctx.requestUrl]) {
    const h = referrerHost(u || '');
    if (h) hosts.add(h);
  }
  return hosts;
}

const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export const analyticsTools: ToolDef[] = [
  {
    name: 'stats_overview',
    description:
      'Download totals for a period compared with the previous period of the same length, plus today / 7-day / ' +
      '30-day / all-time totals. ' + ANALYTICS_NOTE,
    properties: { start_date: START_DATE, end_date: END_DATE },
    handler: async (args, ctx) => {
      const { start, end, days } = await dateRange(ctx, args);
      const prevEnd = addDays(start, -1);
      const prevStart = addDays(prevEnd, -(days - 1));
      const today = await ctx.today();
      const [current, previous, extra] = await Promise.all([
        periodTotals(ctx.db, start, end),
        periodTotals(ctx.db, prevStart, prevEnd),
        all<{ yt: number; today: number; d7: number; d30: number; total: number }>(
          ctx.db,
          `SELECT
             COALESCE(SUM(CASE WHEN date >= ? AND date <= ? AND source = 'youtube' THEN views END), 0) AS yt,
             COALESCE(SUM(CASE WHEN date = ? THEN views END), 0) AS today,
             COALESCE(SUM(CASE WHEN date >= ? THEN views END), 0) AS d7,
             COALESCE(SUM(CASE WHEN date >= ? THEN views END), 0) AS d30,
             ${DL} AS total
           FROM downloads WHERE is_unique = 1`,
          start,
          end,
          today,
          addDays(today, -6),
          addDays(today, -29),
        ),
      ]);
      const x = extra[0];
      return {
        period: { start_date: start, end_date: end, days, ...current, youtube_views: Number(x.yt), daily_average: Math.round((current.downloads / days) * 10) / 10 },
        previous_period: { start_date: prevStart, end_date: prevEnd, ...previous },
        change_percent: previous.downloads ? Math.round(((current.downloads - previous.downloads) / previous.downloads) * 1000) / 10 : null,
        today: Number(x.today),
        last_7_days: Number(x.d7),
        last_30_days: Number(x.d30),
        all_time: Number(x.total),
        timezone: await ctx.tz(),
        note: ANALYTICS_NOTE,
      };
    },
  },
  {
    name: 'downloads_timeseries',
    description: 'Downloads over time, by day, week (Monday start) or month. Optionally for one episode and/or one platform. ' + ANALYTICS_NOTE,
    properties: {
      start_date: START_DATE,
      end_date: END_DATE,
      interval: { type: 'string', enum: ['day', 'week', 'month'], description: 'Default day' },
      episode: EPISODE_OPT,
      platform: { type: 'string', description: 'Raw platform key, e.g. spotify, apple, youtube, web' },
    },
    handler: async (args, ctx) => {
      const { start, end } = await dateRange(ctx, args);
      const interval = (args.interval as string) || 'day';
      if (!['day', 'week', 'month'].includes(interval)) throw new ToolError('interval must be day, week or month');
      const f = await episodeFilter(ctx, args);
      let where = f.sql;
      const params: SqlValue[] = [...f.params];
      if (args.platform) {
        where += ' AND platform = ?';
        params.push(String(args.platform));
      }
      const bucket = interval === 'day' ? 'date' : interval === 'week' ? `date(date, '-6 days', 'weekday 1')` : `substr(date, 1, 7) || '-01'`;
      const rows = await all<{ bucket: string; downloads: number; listeners: number }>(
        ctx.db,
        `SELECT ${bucket} AS bucket, ${DL} AS downloads, ${LISTENERS} AS listeners
           FROM downloads WHERE date >= ? AND date <= ? AND is_unique = 1 ${where}
          GROUP BY bucket ORDER BY bucket`,
        start,
        end,
        ...params,
      );
      let series: { date: string; downloads: number; listeners: number }[];
      if (interval === 'day') {
        const by = new Map(rows.map((r) => [r.bucket, r]));
        series = [];
        for (let d = start; d <= end; d = addDays(d, 1)) {
          const r = by.get(d);
          series.push({ date: d, downloads: Number(r?.downloads ?? 0), listeners: Number(r?.listeners ?? 0) });
        }
      } else {
        series = rows.map((r) => ({ date: r.bucket, downloads: Number(r.downloads), listeners: Number(r.listeners) }));
      }
      return {
        start_date: start,
        end_date: end,
        interval,
        timezone: await ctx.tz(),
        episode: f.ep ? await episodeSummary(ctx, f.ep) : null,
        platform: (args.platform as string) ?? null,
        total: series.reduce((s, p) => s + p.downloads, 0),
        series,
      };
    },
  },
  {
    name: 'top_episodes',
    description: 'Episodes ranked by downloads within a period. ' + ANALYTICS_NOTE,
    properties: { start_date: START_DATE, end_date: END_DATE, limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 10' } },
    handler: async (args, ctx) => {
      const { start, end } = await dateRange(ctx, args);
      const rows = await all<{ episode_id: number; downloads: number; slug: string | null; title: string | null; published_at: string | null; ep_slug: string | null }>(
        ctx.db,
        `SELECT d.episode_id, SUM(d.views) AS downloads, MAX(d.episode_slug) AS ep_slug, e.slug, e.title, e.published_at
           FROM downloads d LEFT JOIN episodes e ON e.id = d.episode_id
          WHERE d.date >= ? AND d.date <= ? AND d.is_unique = 1 AND d.episode_id IS NOT NULL
          GROUP BY d.episode_id ORDER BY downloads DESC LIMIT ?`,
        start,
        end,
        limitArg(args, 10),
      );
      return {
        start_date: start,
        end_date: end,
        episodes: rows.map((r, i) => ({
          rank: i + 1,
          downloads: Number(r.downloads),
          id: r.title !== null ? r.episode_id : null,
          title: r.title,
          slug: r.slug ?? r.ep_slug,
          published_at: r.published_at,
        })),
      };
    },
  },
  {
    name: 'platform_breakdown',
    description: 'Downloads by listening app/platform (Spotify, Apple Podcasts, iHeartRadio, YouTube, web …) for a period, optionally for one episode. ' + ANALYTICS_NOTE,
    properties: { start_date: START_DATE, end_date: END_DATE, episode: EPISODE_OPT },
    handler: async (args, ctx) => {
      const { start, end } = await dateRange(ctx, args);
      const f = await episodeFilter(ctx, args);
      const rows = await all<{ platform: string; n: number }>(
        ctx.db,
        `SELECT platform, ${DL} AS n FROM downloads WHERE date >= ? AND date <= ? AND is_unique = 1 ${f.sql}
          GROUP BY platform ORDER BY n DESC`,
        start,
        end,
        ...f.params,
      );
      const total = rows.reduce((s, r) => s + Number(r.n), 0) || 1;
      return {
        start_date: start,
        end_date: end,
        episode: f.ep ? await episodeSummary(ctx, f.ep) : null,
        platforms: rows.map((r) => ({
          platform: platformName(r.platform),
          key: r.platform || 'unknown',
          downloads: Number(r.n),
          share_percent: Math.round((Number(r.n) / total) * 1000) / 10,
        })),
      };
    },
  },
  {
    name: 'geographic_breakdown',
    description: 'Downloads by country (and top cities) for a period, optionally for one episode. YouTube views have a country but no city. ' + ANALYTICS_NOTE,
    properties: {
      start_date: START_DATE,
      end_date: END_DATE,
      episode: EPISODE_OPT,
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 20' },
    },
    handler: async (args, ctx) => {
      const { start, end } = await dateRange(ctx, args);
      const f = await episodeFilter(ctx, args);
      const limit = limitArg(args, 20);
      const [countries, cities] = await batchRows<{ code?: string; name?: string; city?: string; n: number }>(ctx.db, [
        stmt(
          ctx.db,
          `SELECT country_code AS code, MAX(country_name) AS name, ${DL} AS n FROM downloads
            WHERE date >= ? AND date <= ? AND is_unique = 1 AND country_code != '' ${f.sql}
            GROUP BY country_code ORDER BY n DESC LIMIT ?`,
          start,
          end,
          ...f.params,
          limit,
        ),
        stmt(
          ctx.db,
          `SELECT city, country_code AS code, ${DL} AS n FROM downloads
            WHERE date >= ? AND date <= ? AND is_unique = 1 AND city != '' ${f.sql}
            GROUP BY city, country_code ORDER BY n DESC LIMIT ?`,
          start,
          end,
          ...f.params,
          limit,
        ),
      ]);
      return {
        start_date: start,
        end_date: end,
        episode: f.ep ? await episodeSummary(ctx, f.ep) : null,
        countries: countries.map((r) => ({ code: r.code, country: r.name || r.code, downloads: Number(r.n) })),
        cities: cities.map((r) => ({ city: r.city, country_code: r.code, downloads: Number(r.n) })),
      };
    },
  },
  {
    name: 'referrer_breakdown',
    description:
      'Where web plays came from: downloads grouped by referring website domain, with the most common full referrer ' +
      'URLs for each. Only web players and browsers send a referrer; podcast apps and YouTube views never do, so most ' +
      'downloads have none (reported as without_referrer). Domains belonging to this podcast are flagged own_site.',
    properties: {
      start_date: START_DATE,
      end_date: END_DATE,
      episode: EPISODE_OPT,
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Number of domains (default 20)' },
      exclude_own_site: { type: 'boolean', description: "Leave out this podcast's own websites, including plays from the PodKit admin" },
    },
    handler: async (args, ctx) => {
      const { start, end } = await dateRange(ctx, args);
      const f = await episodeFilter(ctx, args);
      const base = `FROM downloads WHERE date >= ? AND date <= ? AND is_unique = 1 AND source != 'youtube' ${f.sql}`;
      const [totals, rows] = await batchRows<{ n?: number; referrer?: string }>(ctx.db, [
        stmt(ctx.db, `SELECT ${DL} AS n ${base}`, start, end, ...f.params),
        stmt(ctx.db, `SELECT referrer, ${DL} AS n ${base} AND TRIM(referrer) NOT IN ('', '-') GROUP BY referrer`, start, end, ...f.params),
      ]);
      const total = Number(totals[0]?.n ?? 0);
      const own = await ownHosts(ctx);
      type Dom = { domain: string; downloads: number; own_site: boolean; urls: Map<string, number> };
      const domains = new Map<string, Dom>();
      for (const r of rows) {
        const host = referrerHost(r.referrer ?? '');
        if (!host) continue;
        const isOwn = [...own].some((h) => host === h || host.endsWith('.' + h) || h.endsWith('.' + host));
        let d = domains.get(host);
        if (!d) domains.set(host, (d = { domain: host, downloads: 0, own_site: isOwn, urls: new Map() }));
        d.downloads += Number(r.n);
        d.urls.set(r.referrer!, (d.urls.get(r.referrer!) ?? 0) + Number(r.n));
      }
      let list = [...domains.values()];
      if (args.exclude_own_site) list = list.filter((d) => !d.own_site);
      const referred = list.reduce((s, d) => s + d.downloads, 0);
      const ranked = list
        .sort((a, b) => b.downloads - a.downloads)
        .slice(0, limitArg(args, 20))
        .map((d) => ({
          domain: d.domain,
          downloads: d.downloads,
          own_site: d.own_site,
          share_of_referred_percent: referred ? Math.round((d.downloads / referred) * 1000) / 10 : 0,
          top_urls: [...d.urls.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([url, downloads]) => ({ url, downloads })),
        }));
      return {
        start_date: start,
        end_date: end,
        episode: f.ep ? await episodeSummary(ctx, f.ep) : null,
        downloads: total,
        with_referrer: referred,
        without_referrer: args.exclude_own_site ? null : total - referred,
        referrers: ranked,
        note: 'Excludes YouTube views. Counts are unique downloads.',
      };
    },
  },
  {
    name: 'episode_performance',
    description:
      'Launch performance for published episodes: downloads in the first 1, 3, 7 and 30 days after release, all-time ' +
      'total and rank. Use it to compare episodes fairly by age. Values are null when the episode is too new for that ' +
      'window. ' + ANALYTICS_NOTE,
    properties: { limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Most recent N published episodes (default 20)' } },
    handler: async (args, ctx) => {
      const win = (days: number) =>
        `COALESCE(SUM(CASE WHEN d.ts >= e.published_at AND d.ts < strftime('%Y-%m-%dT%H:%M:%SZ', e.published_at, '+${days} days') THEN d.views END), 0)`;
      const rows = await all<{ id: number; slug: string; title: string; published_at: string; total: number; d1: number; d3: number; d7: number; d30: number }>(
        ctx.db,
        `SELECT e.id, e.slug, e.title, e.published_at, COALESCE(SUM(d.views), 0) AS total,
                ${win(1)} AS d1, ${win(3)} AS d3, ${win(7)} AS d7, ${win(30)} AS d30
           FROM episodes e LEFT JOIN downloads d ON d.episode_id = e.id AND d.is_unique = 1
          WHERE (e.status = 'published' OR (e.status = 'scheduled' AND e.published_at <= ?)) AND e.published_at IS NOT NULL
          GROUP BY e.id`,
        nowIso(),
      );
      const now = Date.now();
      const ranked = [...rows].sort((a, b) => Number(b.total) - Number(a.total));
      const rank = new Map(ranked.map((r, i) => [r.id, i + 1]));
      const out = rows
        .sort((a, b) => (a.published_at < b.published_at ? 1 : -1))
        .slice(0, limitArg(args, 20))
        .map((r) => {
          const hours = (now - Date.parse(r.published_at)) / 3600_000;
          return {
            id: r.id,
            slug: r.slug,
            title: r.title,
            published_at: r.published_at,
            day_1: hours >= 24 ? Number(r.d1) : null,
            day_3: hours >= 72 ? Number(r.d3) : null,
            day_7: hours >= 168 ? Number(r.d7) : null,
            day_30: hours >= 720 ? Number(r.d30) : null,
            total: Number(r.total),
            rank: rank.get(r.id),
          };
        });
      return { episodes: out, ranked_among: rows.length, note: 'Windows are measured in hours from the release time (UTC).' };
    },
  },
  {
    name: 'episode_stats',
    description:
      'Detailed stats for one episode: totals, recent windows, launch curve (cumulative downloads for its first 30 ' +
      'days), platforms, countries and devices. ' + ANALYTICS_NOTE,
    properties: { episode: EPISODE_REF },
    required: ['episode'],
    handler: async (args, ctx) => {
      const ep = await resolveEpisode(ctx, args.episode);
      const today = await ctx.today();
      const tz = await ctx.tz();
      const base = 'FROM downloads WHERE episode_id = ? AND is_unique = 1';
      const pubDate = ep.published_at ? zonedParts(new Date(ep.published_at), tz).date : null;
      const stmts = [
        stmt(ctx.db, `SELECT ${DL} AS total, ${LISTENERS} AS ips, MIN(date) AS first, MAX(date) AS last,
                        COALESCE(SUM(CASE WHEN date >= ? THEN views END), 0) AS d7,
                        COALESCE(SUM(CASE WHEN date >= ? THEN views END), 0) AS d30 ${base}`, addDays(today, -6), addDays(today, -29), ep.id),
        stmt(ctx.db, `SELECT platform, ${DL} AS n ${base} GROUP BY platform ORDER BY n DESC`, ep.id),
        stmt(ctx.db, `SELECT country_code AS code, MAX(country_name) AS name, ${DL} AS n ${base} AND country_code != '' GROUP BY country_code ORDER BY n DESC LIMIT 15`, ep.id),
        stmt(ctx.db, `SELECT COALESCE(NULLIF(device_type, ''), 'unknown') AS device, ${DL} AS n ${base} GROUP BY 1 ORDER BY n DESC`, ep.id),
        stmt(ctx.db, `SELECT date, ${DL} AS n ${base} AND date >= ? AND date <= ? GROUP BY date`, ep.id, pubDate ?? '9999-12-31', pubDate ? addDays(pubDate, 29) : '9999-12-31'),
      ];
      const [totals, platforms, countries, devices, daily] = await batchRows<Record<string, unknown>>(ctx.db, stmts);
      const t = totals[0] ?? {};
      const byDay = new Map(daily.map((r) => [String(r.date), Number(r.n)]));
      const launch: { day: number; date: string; downloads: number; cumulative: number }[] = [];
      if (pubDate) {
        let running = 0;
        for (let i = 0; i < 30; i++) {
          const d = addDays(pubDate, i);
          if (d > today) break;
          const n = byDay.get(d) ?? 0;
          running += n;
          launch.push({ day: i + 1, date: d, downloads: n, cumulative: running });
        }
      }
      return {
        episode: await episodeSummary(ctx, ep, Number(t.total ?? 0)),
        listeners: Number(t.ips ?? 0),
        first_download_date: (t.first as string) ?? null,
        last_download_date: (t.last as string) ?? null,
        last_7_days: Number(t.d7 ?? 0),
        last_30_days: Number(t.d30 ?? 0),
        launch_curve: launch,
        platforms: platforms.map((p) => ({ platform: platformName(p.platform as string), key: (p.platform as string) || 'unknown', downloads: Number(p.n) })),
        countries: countries.map((c) => ({ code: c.code, country: c.name || c.code, downloads: Number(c.n) })),
        device_types: devices.map((d) => ({ device_type: d.device, downloads: Number(d.n) })),
        timezone: tz,
      };
    },
  },
  {
    name: 'listening_patterns',
    description:
      'When and how people listen in a period: downloads by hour of day and day of week (show timezone), device type, ' +
      'and app vs web. YouTube views are spread evenly over each day, so they flatten the hour-of-day pattern; pass ' +
      'exclude_youtube to see podcast-app timing only.',
    properties: { start_date: START_DATE, end_date: END_DATE, exclude_youtube: { type: 'boolean' } },
    handler: async (args, ctx) => {
      const { start, end } = await dateRange(ctx, args);
      const extra = args.exclude_youtube ? ` AND source != 'youtube'` : '';
      const q = `FROM downloads WHERE date >= ? AND date <= ? AND is_unique = 1${extra}`;
      const [hours, dows, devices, sources] = await batchRows<Record<string, unknown>>(ctx.db, [
        stmt(ctx.db, `SELECT hour AS k, ${DL} AS n ${q} GROUP BY hour`, start, end),
        stmt(ctx.db, `SELECT CAST(strftime('%w', date) AS INTEGER) AS k, ${DL} AS n ${q} GROUP BY k`, start, end),
        stmt(ctx.db, `SELECT COALESCE(NULLIF(device_type, ''), 'unknown') AS k, ${DL} AS n ${q} GROUP BY 1 ORDER BY n DESC`, start, end),
        stmt(
          ctx.db,
          `SELECT CASE
              WHEN source = 'youtube' OR platform = 'youtube' THEN 'YouTube'
              WHEN platform = 'web' OR platform LIKE 'web\\_%' ESCAPE '\\' THEN 'Web'
              WHEN platform IN ('', 'unknown') THEN 'Unknown'
              ELSE 'App' END AS k, ${DL} AS n ${q} GROUP BY k ORDER BY n DESC`,
          start,
          end,
        ),
      ]);
      const h = new Map(hours.map((r) => [Number(r.k), Number(r.n)]));
      // strftime('%w') is 0 = Sunday; report Monday first.
      const dw = new Map(dows.map((r) => [(Number(r.k) + 6) % 7, Number(r.n)]));
      return {
        start_date: start,
        end_date: end,
        excluding_youtube: !!args.exclude_youtube,
        by_hour: Array.from({ length: 24 }, (_, i) => ({ hour: i, downloads: h.get(i) ?? 0 })),
        by_day_of_week: DAY_NAMES.map((day, i) => ({ day, downloads: dw.get(i) ?? 0 })),
        device_types: devices.map((d) => ({ device_type: d.k, downloads: Number(d.n) })),
        source: sources.map((s) => ({ source: s.k, downloads: Number(s.n) })),
        timezone: await ctx.tz(),
        note: `Hours and days are in the show's timezone (${await ctx.tz()}).`,
      };
    },
  },
  {
    name: 'download_anomalies',
    description: 'Days whose downloads were unusually high (spike, 1.75x or more) or low (dip, half or less) compared with the median of the 14 days before them.',
    properties: { days: { type: 'integer', minimum: 7, maximum: 365, description: 'Look-back window (default 60)' } },
    handler: async (args, ctx) => {
      const days = clampInt(args.days, 60, 7, 365, 'days');
      const today = await ctx.today();
      const startD = addDays(today, -days);
      const rows = await all<{ date: string; n: number }>(
        ctx.db,
        `SELECT date, ${DL} AS n FROM downloads WHERE date >= ? AND date <= ? AND is_unique = 1 GROUP BY date`,
        addDays(startD, -14),
        today,
      );
      const by = new Map(rows.map((r) => [r.date, Number(r.n)]));
      const tz = await ctx.tz();
      const releases = new Map<string, string[]>();
      const eps = await all<Record<string, unknown>>(
        ctx.db,
        `SELECT * FROM episodes WHERE ${LIVE_EPISODES_WHERE} AND published_at >= ?`,
        nowIso(),
        `${addDays(startD, -1)}T00:00:00Z`,
      );
      for (const e of eps.map(mapEpisode)) {
        const d = zonedParts(new Date(e.published_at!), tz).date;
        releases.set(d, [...(releases.get(d) ?? []), e.title]);
      }
      const anomalies: Record<string, unknown>[] = [];
      for (let i = 0; i <= days; i++) {
        const d = addDays(startD, i);
        const downloads = by.get(d) ?? 0;
        const window = Array.from({ length: 14 }, (_, k) => by.get(addDays(d, -(k + 1))) ?? 0).filter((v) => v > 0).sort((a, b) => a - b);
        if (!window.length) continue;
        const mid = Math.floor(window.length / 2);
        const baseline = window.length % 2 ? window[mid] : (window[mid - 1] + window[mid]) / 2;
        if (baseline < 10) continue;
        const kind = downloads >= baseline * 1.75 ? 'spike' : downloads <= baseline * 0.5 ? 'dip' : null;
        if (kind) {
          anomalies.push({
            date: d,
            downloads,
            baseline: Math.round(baseline * 10) / 10,
            ratio: Math.round((downloads / baseline) * 100) / 100,
            kind,
            releases_that_day: releases.get(d) ?? [],
          });
        }
      }
      return { days, timezone: tz, anomalies };
    },
  },
];
