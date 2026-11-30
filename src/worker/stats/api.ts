/**
 * /api/stats: download analytics for the admin console, MCP and AI tools. Every route needs the
 * report role. Listeners appear as listener IDs ("L-3f9a2c1e04b7", a keyed hash of IP + user agent)
 * for everyone, admins included. The one way to see an IP address is POST /downloads/:id/ip: admins
 * signed in to the console, within 24 hours of the request, and every use is written to the
 * activity log (see privacy.ts).
 * Query parameters shared by the slice endpoints: start, end (YYYY-MM-DD, show timezone),
 * range (7d, 30d, 90d, 365d, all), episode (id, GUID or slug; comma-separated), platform,
 * country, device, source (all | podcast | youtube). See queries.ts for the response shapes.
 */
import { Hono, type Context } from 'hono';
import type { AppEnv } from '../types';
import { requireRole, requireSession, roleAtLeast } from '../lib/auth';
import { badRequest, notFound } from '../lib/http';
import { first } from '../lib/db';
import { logEvent } from '../lib/events';
import { HTTPException } from 'hono/http-exception';
import {
  anomalies,
  boundsQuery,
  breakdownQuery,
  databaseStats,
  downloadLog,
  downloadTrend,
  episodeSummary,
  explainDay,
  explore,
  filtersFromParams,
  filtersToJson,
  forensics,
  forensicsMarkdown,
  launchCompare,
  launchTableQuery,
  loadLabels,
  overview,
  pipeline,
  quickStatsQuery,
  recentDownloads,
  resolveEpisode,
  runQueries,
  totalsQuery,
  type Labels,
  type StatsFilters,
} from './queries';
import { IP_RETENTION_HOURS, ipCutoff, listenerLabel, parseListener } from './privacy';
import { listenerBacklog } from './scrub';
import { loadClassifier } from './agent-lists';
import { detectionApi } from './detection-api';

type C = Context<AppEnv>;

const isAdmin = (c: C) => !!c.var.user && roleAtLeast(c.var.user.role, 'admin');

async function sliceFilters(c: C, labels: Labels, opts: { defaultDays?: number; episodeId?: number } = {}): Promise<StatsFilters> {
  const params = new URL(c.req.url).searchParams;
  let firstDate: string | null = null;
  if (params.get('range') === 'all') [{ first: firstDate }] = await runQueries(c.env.DB, [boundsQuery(c.env.DB)] as const);
  return filtersFromParams(labels, params, { ...opts, firstDate });
}

/** Admins signed in to the console may reveal a held IP (API tokens use the MCP log tools instead). */
const canRevealIp = (c: C) => isAdmin(c) && c.var.authMethod === 'session';

const json = <T>(c: C, data: T) => {
  c.header('Cache-Control', 'private, no-store');
  return c.json(data as never);
};

export const statsApi = new Hono<AppEnv>()
  .use('*', requireRole('report'))
  // Platform names for apps from newly downloaded lists (cheap: re-checked every few minutes).
  .use('*', async (c, next) => {
    await loadClassifier(c.env.DB);
    await next();
  })

  /** The app and bot lists, and re-checking past downloads with them. */
  .route('/detection', detectionApi)

  /** Dashboard: KPIs, 90-day trend, latest launch vs typical, recent releases, top episodes, platforms, countries, insights. */
  .get('/overview', async (c) => {
    const labels = await loadLabels(c.env.DB);
    return json(c, await overview(c.env.DB, labels));
  })

  /** Explorer: totals vs previous period, series, breakdowns by every dimension, heatmap, releases, events (<= 3 days). */
  .get('/explore', async (c) => {
    const labels = await loadLabels(c.env.DB);
    const f = await sliceFilters(c, labels);
    const data = await explore(c.env.DB, labels, f, c.req.query('granularity'));
    return json(c, { ...data, can_reveal_ip: canRevealIp(c) });
  })

  /** Why a day differed from the 14 days before it, per dimension. */
  .get('/explain', async (c) => {
    const day = c.req.query('date') ?? '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) badRequest('date is required (YYYY-MM-DD)');
    const labels = await loadLabels(c.env.DB);
    const f = await sliceFilters(c, labels);
    return json(c, await explainDay(c.env.DB, labels, day, f, Math.max(7, Math.min(56, Number(c.req.query('baseline')) || 14))));
  })

  /** Live episodes for pickers, newest first. */
  .get('/episodes', async (c) => {
    const labels = await loadLabels(c.env.DB);
    const [bounds] = await runQueries(c.env.DB, [boundsQuery(c.env.DB)] as const);
    return json(c, {
      episodes: labels.live.map((e) => ({ id: e.id, guid: e.guid, slug: e.slug, title: e.title, published_at: e.published_at, episode_number: e.episode_number })),
      data_start: bounds.first,
      data_end: bounds.last,
      today: labels.today,
      timezone: labels.tz,
    });
  })

  /** Launch metrics for every live episode (ignores the date range, honours the other filters). */
  .get('/episodes-table', async (c) => {
    const labels = await loadLabels(c.env.DB);
    const f = await sliceFilters(c, labels);
    const [rows] = await runQueries(c.env.DB, [launchTableQuery(c.env.DB, labels, f)] as const);
    return json(c, { episodes: rows });
  })

  /** One episode: launch row, neighbouring releases, YouTube videos and launch vs typical. */
  .get('/episodes/:ref', async (c) => {
    const labels = await loadLabels(c.env.DB);
    const id = resolveEpisode(labels, c.req.param('ref'));
    if (!id) notFound('Episode not found');
    const data = await episodeSummary(c.env.DB, labels, id);
    if (!data) notFound('Episode not found');
    return json(c, data);
  })

  /**
   * Launch curves for up to four episodes against the median of recent releases.
   * episodes=ref,ref; unit=hour|day; horizon; benchmark=N; compare=previous.
   */
  .get('/launch', async (c) => {
    const labels = await loadLabels(c.env.DB);
    const f = await sliceFilters(c, labels);
    const refs = (c.req.query('episodes') ?? '').split(',').filter(Boolean);
    return json(
      c,
      await launchCompare(c.env.DB, labels, f, {
        episodeIds: refs.map((r) => resolveEpisode(labels, r)).filter((x): x is number => x !== null),
        unit: c.req.query('unit') === 'day' ? 'day' : 'hour',
        horizon: Number(c.req.query('horizon')) || undefined,
        benchmarkSize: Number(c.req.query('benchmark')) || undefined,
        compare: c.req.query('compare') === 'previous' ? 'previous' : 'recent',
      }),
    );
  })

  /** Recent spikes and dips (days=N, default 30). */
  .get('/anomalies', async (c) => {
    const labels = await loadLabels(c.env.DB);
    const f = await sliceFilters(c, labels);
    return json(c, { anomalies: await anomalies(c.env.DB, labels, f, Math.max(7, Math.min(120, Number(c.req.query('days')) || 30))) });
  })

  /** Platforms, device types, devices and app vs web for a slice (default 30 days). */
  .get('/platforms', async (c) => {
    const db = c.env.DB;
    const labels = await loadLabels(db);
    const f = await sliceFilters(c, labels);
    const [totals, platform, deviceType, deviceName] = await runQueries(db, [
      totalsQuery(db, f),
      breakdownQuery(db, f, 'platform', labels, 50),
      breakdownQuery(db, f, 'device_type', labels, 20),
      breakdownQuery(db, f, 'device_name', labels, 20),
    ] as const);
    const appVsWeb = { App: 0, Web: 0, Unknown: 0 };
    for (const r of platform.rows) {
      const k = String(r.key);
      if (k === 'web') appVsWeb.Web += r.downloads;
      else if (k === 'unknown' || k === '') appVsWeb.Unknown += r.downloads;
      else appVsWeb.App += r.downloads;
    }
    return json(c, { filters: filtersToJson(f), totals, platforms: platform.rows, device_types: deviceType.rows, devices: deviceName.rows, app_vs_web: appVsWeb });
  })

  /** Countries (all of them, for the map) and cities for a slice. */
  .get('/geographic', async (c) => {
    const db = c.env.DB;
    const labels = await loadLabels(db);
    const f = await sliceFilters(c, labels);
    const [country, city] = await runQueries(db, [breakdownQuery(db, f, 'country', labels, 250), breakdownQuery(db, f, 'city', labels, 50)] as const);
    return json(c, { filters: filtersToJson(f), total: country.total, countries: country.rows, cities: city.rows, cities_with_value: city.with_value ?? 0 });
  })

  /** Today's downloads and listeners. */
  .get('/quick', async (c) => {
    const labels = await loadLabels(c.env.DB);
    const [r] = await runQueries(c.env.DB, [quickStatsQuery(c.env.DB, labels)] as const);
    return json(c, r);
  })

  /** Daily (weekly past a year) downloads with release markers. days=30|90|180|365|all. */
  .get('/trend', async (c) => {
    const labels = await loadLabels(c.env.DB);
    const d = c.req.query('days') ?? '90';
    return json(c, await downloadTrend(c.env.DB, labels, d === 'all' ? 'all' : Math.max(7, Math.min(3650, Number(d) || 90))));
  })

  /** Most recent requests (listens, duplicates and optionally bots). episode, limit, show_bots. */
  .get('/recent', async (c) => {
    const labels = await loadLabels(c.env.DB);
    const ref = c.req.query('episode');
    const episodeId = ref ? resolveEpisode(labels, ref) : undefined;
    if (ref && !episodeId) notFound('Episode not found');
    return json(c, await recentDownloads(c.env.DB, labels, { episodeId: episodeId ?? undefined, limit: Number(c.req.query('limit')) || 100, showBots: c.req.query('show_bots') === 'true' }));
  })

  /** How requests were counted over the last 7 days (listen, duplicate, bot, metadata, filtered). */
  .get('/pipeline', async (c) => {
    const labels = await loadLabels(c.env.DB);
    return json(c, await pipeline(c.env.DB, labels, Math.max(1, Math.min(30, Number(c.req.query('days')) || 7))));
  })

  /** Size and date range of the downloads table. */
  .get('/database', async (c) => json(c, await databaseStats(c.env.DB)))

  /**
   * Raw download log, newest first, every category. Filters: start, end, category
   * (listen|duplicate|bot|metadata|filtered|not_bot), q, episode, platform, country,
   * listener (listener ID, "L-3f9a2c1e04b7"), source, before (cursor), limit. The search never
   * matches IP addresses.
   */
  .get('/downloads', async (c) => {
    const db = c.env.DB;
    const labels = await loadLabels(db);
    const p = new URL(c.req.url).searchParams;
    let listener: string | undefined;
    const rawListener = p.get('listener')?.trim();
    if (rawListener) listener = parseListener(rawListener) ?? badRequest('Use a listener ID such as L-3f9a2c1e04b7');
    // A listener ID typed into the search box means "this listener".
    let search = p.get('q')?.trim() || undefined;
    if (!listener && search && parseListener(search)) [listener, search] = [parseListener(search)!, undefined];
    const ref = p.get('episode');
    const episodeId = ref ? resolveEpisode(labels, ref) ?? -1 : undefined;
    const source = p.get('source');
    const data = await downloadLog(db, labels, {
      start: p.get('start') ?? undefined,
      end: p.get('end') ?? undefined,
      category: p.get('category') ?? undefined,
      search,
      episodeId,
      platform: p.get('platform') ?? undefined,
      country: p.get('country') ?? undefined,
      listener,
      source: source === 'media' || source === 'youtube' ? source : 'all',
      before: p.get('before') ?? undefined,
      limit: Number(p.get('limit')) || 100,
    });
    // Rows still waiting for a listener ID (only after an import or right after migration 0007).
    const backlog = isAdmin(c) ? await listenerBacklog(db, 1_000_000) : 0;
    return json(c, { ...data, can_reveal_ip: canRevealIp(c), ip_retention_hours: IP_RETENTION_HOURS, listener_backlog: backlog });
  })

  /**
   * Reveal the IP address of one download, for an admin looking into misuse. Only while it is
   * still held (IP_RETENTION_HOURS after the request); 410 once it has been deleted. Every reveal
   * is written to the activity log with the admin, the listener ID and the episode (not the IP).
   */
  .post('/downloads/:id/ip', requireRole('admin'), requireSession('Show IP addresses'), async (c) => {
    const db = c.env.DB;
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id < 1) notFound('Download not found');
    const row = await first<{ id: number; ts: string; ip: string; listener: string; source: string; episode_id: number | null; episode_slug: string | null; title: string | null }>(
      db,
      `SELECT d.id, d.ts, d.ip, d.listener, d.source, d.episode_id, d.episode_slug, e.title
         FROM downloads d LEFT JOIN episodes e ON e.id = d.episode_id WHERE d.id = ?`,
      id,
    );
    if (!row) notFound('Download not found');
    if (row.source !== 'media') badRequest('YouTube views have no IP address');
    if (!row.ip || row.ts < ipCutoff()) {
      throw new HTTPException(410, { message: `This IP address was deleted ${IP_RETENTION_HOURS} hours after the request. The listener ID stays.` });
    }
    const user = c.var.user!;
    const listener = listenerLabel(row.listener);
    const episode = row.title ?? row.episode_slug ?? null;
    await logEvent(db, 'privacy', `${user.username} revealed the IP address of listener ${listener || '(none)'}${episode ? ` (${episode})` : ''}`, {
      level: 'warn',
      data: { download_id: row.id, listener, episode_id: row.episode_id, episode, requested_at: row.ts },
      userId: user.id,
    });
    return json(c, { ip: row.ip, listener, requested_at: row.ts, expires_at: new Date(Date.parse(row.ts) + IP_RETENTION_HOURS * 3600_000).toISOString() });
  })

  /** Links to the show's public OP3 and PodStats pages when OP3 prefixing is on (looked up once a day). */
  .get('/external', async (c) => {
    const row = await c.env.DB.prepare('SELECT op3_enabled, guid FROM podcast WHERE id = 1').first<{ op3_enabled: number; guid: string | null }>();
    if (!row?.op3_enabled || !row.guid) return json(c, { op3_url: null, podstats_url: null });
    const lookup = `https://op3.dev/api/1/shows/${encodeURIComponent(row.guid)}?token=preview07ce`;
    const cache = (caches as unknown as { default: Cache }).default;
    let res = await cache.match(lookup);
    if (!res) {
      try {
        const live = await fetch(lookup, { signal: AbortSignal.timeout(5000) });
        if (!live.ok) return json(c, { op3_url: null, podstats_url: null });
        res = new Response(await live.text(), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' } });
        c.executionCtx.waitUntil(cache.put(lookup, res.clone()));
      } catch {
        return json(c, { op3_url: null, podstats_url: null });
      }
    }
    const data = (await res.json().catch(() => ({}))) as { statsPageUrl?: string; showUuid?: string };
    return json(c, { op3_url: data.statsPageUrl ?? null, podstats_url: data.showUuid ? `https://podstats.net/view_stats/${data.showUuid}` : null });
  })

  /** Bot and scraper evidence (JSON, or format=markdown for the evidence brief). Listener IDs only, no IPs. */
  .get('/forensics', async (c) => {
    const labels = await loadLabels(c.env.DB);
    const data = await forensics(c.env.DB, labels);
    if (c.req.query('format') === 'markdown') {
      c.header('Cache-Control', 'private, no-store');
      return c.text(forensicsMarkdown(data, labels.title), 200, { 'Content-Type': 'text/markdown; charset=utf-8' });
    }
    return json(c, data);
  });

