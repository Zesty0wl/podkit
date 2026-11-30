import { beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { Hono } from 'hono';
import fixture from './fixtures/stats/riffology-downloads.json';
import expected from './fixtures/stats/riffology-expected.json';
import type { AppEnv } from '../src/worker/types';
import { statsApi } from '../src/worker/stats/api';
import {
  benchmark,
  breakdownQuery,
  downloadLog,
  explainDay,
  explore,
  forensics,
  forensicsMarkdown,
  launchCurves,
  launchTableQuery,
  loadLabels,
  makeFilters,
  median,
  overview,
  runQueries,
  timeseriesQuery,
  totalsQuery,
  type Labels,
} from '../src/worker/stats/queries';
import { scrubAll } from '../src/worker/stats/scrub';

const NOW = new Date('2026-11-27T18:00:00Z');
const RANGE = makeFilters('2026-11-20', '2026-11-27');
let labels: Labels;
/** Distinct listeners in RANGE before the scrub: one per IP + user agent, and one for all YouTube rows. */
let rangeListeners = 0;

type Fx = { columns: string[]; user_agents: string[]; rows: unknown[][]; episodes: Record<string, unknown>[] };
const fx = fixture as unknown as Fx;

beforeAll(async () => {
  const db = env.DB;
  const stmts: D1PreparedStatement[] = [];
  for (const e of fx.episodes) {
    stmts.push(
      db.prepare('INSERT INTO episodes (id, title, slug, guid, audio_key, status, published_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(e.id as number, e.title as string, e.slug as string, e.guid as string, (e.audio_key as string) ?? null, e.status as string, e.published_at as string),
    );
  }
  // A synthetic launch: released 20 Nov 05:00 UTC, downloads at +1h, +30h and +100h, and 5 YouTube views on day 2.
  stmts.push(db.prepare(`INSERT INTO episodes (id, title, slug, guid, audio_key, status, published_at) VALUES (9001, 'Launch test', 'launch-test', 'guid-launch', 'launch.mp3', 'published', '2026-11-20T05:00:00Z')`));
  const col = (name: string) => fx.columns.indexOf(name);
  for (const r of fx.rows) {
    const ua = fx.user_agents[r[col('ua')] as number];
    stmts.push(
      db.prepare(
        `INSERT INTO downloads (ts, date, hour, episode_id, ip, country_code, user_agent, referrer, platform, device_type, device_name,
                                bytes_start, bytes_end, bytes_total, is_unique, is_complete, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(r[col('ts')] as string, r[col('date')] as string, r[col('hour')] as number, (r[col('episode_id')] as number) ?? null, r[col('ip')] as string,
        r[col('country_code')] as string, ua, r[col('referrer')] as string, r[col('platform')] as string, r[col('device_type')] as string,
        r[col('device_name')] as string, r[col('bytes_start')] as number, r[col('bytes_end')] as number, r[col('bytes_total')] as number,
        r[col('is_unique')] as number, r[col('is_complete')] as number, r[col('source')] as string),
    );
  }
  const launch = [
    ['2026-11-20T06:00:00Z', '2026-11-20', 6, '203.0.113.1', 'media', 1],
    ['2026-11-21T11:00:00Z', '2026-11-21', 11, '203.0.113.2', 'media', 1],
    ['2026-11-24T09:00:00Z', '2026-11-24', 9, '203.0.113.3', 'media', 1],
    ['2026-11-21T12:00:00Z', '2026-11-21', 12, 'youtube', 'youtube', 5],
  ] as const;
  for (const [ts, date, hour, ip, source, views] of launch) {
    stmts.push(
      db.prepare(`INSERT INTO downloads (ts, date, hour, episode_id, ip, user_agent, platform, is_unique, source, views) VALUES (?, ?, ?, 9001, ?, 'x', ?, 1, ?, ?)`)
        .bind(ts, date, hour, ip, source === 'youtube' ? 'youtube' : 'apple', source, views),
    );
  }
  for (let i = 0; i < stmts.length; i += 200) await db.batch(stmts.slice(i, i + 200));
  const pairs = await db
    .prepare(
      `SELECT COUNT(DISTINCT CASE WHEN source = 'youtube' THEN 'youtube' ELSE ip || char(10) || user_agent END) AS n
         FROM downloads WHERE is_unique = 1 AND date >= ? AND date <= ?`,
    )
    .bind(RANGE.start, RANGE.end)
    .first<{ n: number }>();
  rangeListeners = pairs?.n ?? 0;
  // Rows inserted directly have no listener ID yet: the scrub adds them (and blanks IPs older than a day).
  await scrubAll(db, env.SECRET_KEY, NOW);
  labels = await loadLabels(db, NOW);
});

/** The synthetic launch episode adds 3 media downloads and 5 YouTube views inside RANGE. */
const LAUNCH_EXTRA = { downloads: 8, youtube: 5 };

describe('stats queries match Docker PodKit on the Riffology sample', () => {
  it('loads labels in the show timezone', () => {
    expect(labels.today).toBe('2026-11-27');
    expect(labels.live.length).toBeGreaterThan(90);
    expect(labels.live[0].slug).toBe('launch-test');
  });

  it('totals', async () => {
    const [t] = await runQueries(env.DB, [totalsQuery(env.DB, RANGE)] as const);
    expect(t.downloads).toBe(expected.totals.downloads + LAUNCH_EXTRA.downloads);
    expect(t.youtube).toBe(expected.totals.youtube + LAUNCH_EXTRA.youtube);
    expect(t.complete).toBe(expected.totals.complete);
    // Listeners are distinct IP + user agent pairs, so there are at least as many as distinct IPs.
    expect(t.unique_ips).toBe(rangeListeners);
    expect(t.unique_ips).toBeGreaterThanOrEqual(expected.totals.unique_ips + 3); // three synthetic launch IPs
    expect(t.episodes).toBe(expected.totals.episodes + 1);
    const [podcastOnly] = await runQueries(env.DB, [totalsQuery(env.DB, { ...RANGE, source: 'podcast', episodes: [] })] as const);
    expect(podcastOnly.downloads).toBe(expected.totals.downloads - expected.totals.youtube + 3);
  });

  it('breakdowns by platform, country, device type, hour and day of week', async () => {
    const without = { ...RANGE, episodes: [] as number[] };
    const db = env.DB;
    // Exclude the synthetic episode by filtering to fixture episodes only is awkward; compare after removing its rows.
    const [platform, country, device, hour, dow] = await runQueries(db, [
      breakdownQuery(db, without, 'platform', labels, 50),
      breakdownQuery(db, without, 'country', labels, 250),
      breakdownQuery(db, without, 'device_type', labels, 20),
      breakdownQuery(db, without, 'hour', labels),
      breakdownQuery(db, without, 'dow', labels),
    ] as const);
    const toMap = (rows: { key: string | number; downloads: number }[]) => Object.fromEntries(rows.map((r) => [String(r.key), r.downloads]));
    const plat = toMap(platform.rows);
    plat.apple -= 3;
    plat.youtube -= 5;
    expect(Object.fromEntries(Object.entries(plat).filter(([, v]) => v))).toEqual(Object.fromEntries(expected.platforms));
    const cc = toMap(country.rows);
    cc['??'] -= LAUNCH_EXTRA.downloads;
    expect(Object.fromEntries(Object.entries(cc).filter(([, v]) => v))).toEqual(Object.fromEntries(expected.countries));
    const dev = toMap(device.rows);
    dev.unknown -= LAUNCH_EXTRA.downloads;
    expect(Object.fromEntries(Object.entries(dev).filter(([, v]) => v))).toEqual(Object.fromEntries(expected.device_types));
    expect(hour.rows).toHaveLength(24);
    const hrs = toMap(hour.rows);
    hrs['6'] -= 1;
    hrs['11'] -= 1;
    hrs['9'] -= 1;
    hrs['12'] -= 5;
    expect(Object.fromEntries(Object.entries(hrs).filter(([, v]) => v))).toEqual(Object.fromEntries(expected.hours.map(([k, v]) => [String(k), v])));
    expect(dow.rows.map((r) => r.label)).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    const days = toMap(dow.rows);
    days['4'] -= 1; // Fri 20th
    days['5'] -= 6; // Sat 21st
    days['1'] -= 1; // Tue 24th
    expect(Object.fromEntries(Object.entries(days).filter(([, v]) => v))).toEqual(Object.fromEntries(expected.dow.map(([k, v]) => [String(k), v])));
    expect(platform.total).toBe(expected.totals.downloads + LAUNCH_EXTRA.downloads);
    expect(platform.rows.find((r) => r.key === 'iheart')?.label).toBe('iHeartRadio');
  });

  it('daily series and top episodes', async () => {
    const db = env.DB;
    const [series, eps] = await runQueries(db, [timeseriesQuery(db, RANGE, 'day'), breakdownQuery(db, RANGE, 'episode', labels, 6)] as const);
    const extra: Record<string, number> = { '2026-11-20': 1, '2026-11-21': 6, '2026-11-24': 1 };
    expect(series.map((p) => [p.t, p.downloads - (extra[p.t] ?? 0)])).toEqual(expected.daily);
    const top = eps.rows.filter((r) => r.key !== 9001).slice(0, 5).map((r) => [r.key, r.downloads]);
    expect(top).toEqual(expected.episodes_top.slice(0, top.length));
    expect(eps.rows[0].label).toBeTruthy();
  });

  it('weekly and hourly buckets cover the whole range', async () => {
    const db = env.DB;
    const [weekly, hourly] = await runQueries(db, [timeseriesQuery(db, RANGE, 'week'), timeseriesQuery(db, makeFilters('2026-11-27', '2026-11-27'), 'hour')] as const);
    expect(weekly.map((p) => p.t)).toEqual(['2026-11-16', '2026-11-23']);
    expect(weekly.reduce((a, p) => a + p.downloads, 0)).toBe(expected.totals.downloads + LAUNCH_EXTRA.downloads);
    expect(hourly).toHaveLength(24);
    expect(hourly[0].t).toBe('2026-11-27T00:00');
  });

  it('explore returns every panel consistently', async () => {
    const data = await explore(env.DB, labels, RANGE);
    expect(data.granularity).toBe('day');
    expect(data.totals.downloads).toBe(expected.totals.downloads + LAUNCH_EXTRA.downloads);
    expect(data.series).toHaveLength(8);
    expect(data.breakdowns.platform.total).toBe(data.totals.downloads);
    expect(data.heatmap.grid.flat().reduce((a, b) => a + b, 0)).toBe(data.totals.downloads);
    expect(data.previous.start).toBe('2026-11-12');
    expect(data.previous.downloads).toBe(expected.spike_day.downloads);
    expect(data.events).toBeNull();
    expect(data.releases.map((r) => r.slug)).toContain('launch-test');
    const short = await explore(env.DB, labels, makeFilters('2026-11-26', '2026-11-27'));
    expect(short.granularity).toBe('hour');
    expect(short.events?.length).toBe(short.totals.downloads);
  });

  it('explains a day against its baseline', async () => {
    const ex = await explainDay(env.DB, labels, '2026-11-18', makeFilters('2026-11-18', '2026-11-18'));
    expect(ex.downloads).toBe(expected.spike_day.downloads);
    expect(ex.typical).toBe(0);
    expect(ex.dimensions.platform.length).toBeGreaterThan(0);
    expect(ex.hourly).toHaveLength(24);
  });

  it('launch table, curves and benchmark', async () => {
    const [table] = await runQueries(env.DB, [launchTableQuery(env.DB, labels, makeFilters('2020-01-01', '2026-11-27'))] as const);
    const row = table.find((r) => r.id === 9001)!;
    expect(row).toMatchObject({ total: 8, youtube: 5, day_1: 1, day_3: 7, day_7: 8, day_30: null, last_7_days: 7, rank_day_1: expect.any(Number) });
    const curves = await launchCurves(env.DB, labels, makeFilters('2020-01-01', '2026-11-27'), [9001], 'hour', 168);
    const c = curves.get(9001)!;
    expect(c).toHaveLength(169);
    expect(c[0]).toBe(0);
    expect(c[1]).toBe(0);
    expect(c[2]).toBe(1);
    expect(c[32]).toBe(7);
    expect(c[168]).toBe(8);
    const days = (await launchCurves(env.DB, labels, makeFilters('2020-01-01', '2026-11-27'), [9001], 'day', 30)).get(9001)!;
    expect(days.slice(0, 9)).toEqual([0, 1, 7, 7, 7, 8, 8, 8, null]);
    expect(benchmark([[0, 1, 2], [0, 2, 4], [0, 3, null]])).toEqual({ median: [0, 2, null], p25: [0, 1.5, null], p75: [0, 2.5, null], episodes: [3, 3, 2] });
    expect(median([1, 2, 3, 4])).toBe(2.5);
  });

  it('builds the dashboard overview', async () => {
    const o = await overview(env.DB, labels);
    expect(o.today).toBe('2026-11-27');
    expect(o.kpis.last_7).toBeGreaterThan(0);
    expect(o.trend.labels).toHaveLength(90);
    expect(o.trend.labels.at(-1)).toBe('2026-11-27');
    expect(o.platforms.map((p) => p.key)).toEqual(['iheart', 'youtube', 'spotify', 'web', 'apple', 'overcast', 'other_apps']);
    expect(o.latest?.slug).toBe('launch-test');
    expect(o.recent.length).toBeGreaterThan(0);
    expect(o.kpis.all_time).toBe(expected.all_unique + LAUNCH_EXTRA.downloads);
  });

  it('runs the forensics scan', async () => {
    const f = await forensics(env.DB, labels);
    expect(f.daily.length).toBeGreaterThan(0);
    expect(f.summary.downloads_30).toBeGreaterThan(0);
    expect(Array.isArray(f.listener_scan)).toBe(true);
    for (const r of f.listener_scan) expect(r.listener).toMatch(/^L-[0-9a-f]{12}$/);
    const md = forensicsMarkdown(f, 'Riffology');
    expect(md).toContain('# Download evidence brief: Riffology');
  });

  it('pages through the download log', async () => {
    const first = await downloadLog(env.DB, labels, { limit: 50, start: '2026-11-20', end: '2026-11-27' });
    expect(first.entries).toHaveLength(50);
    expect(first.next).toBeTruthy();
    const second = await downloadLog(env.DB, labels, { limit: 50, start: '2026-11-20', end: '2026-11-27', before: first.next! });
    expect(second.entries[0].time <= first.entries[49].time).toBe(true);
    expect(new Set([...first.entries, ...second.entries].map((e) => e.id)).size).toBe(100);
    const yt = await downloadLog(env.DB, labels, { source: 'youtube', limit: 5 });
    expect(yt.entries.every((e) => e.source === 'youtube' && e.listener === '' && !e.ip_held)).toBe(true);
    const search = await downloadLog(env.DB, labels, { search: 'Spotify', limit: 5 });
    expect(search.entries.every((e) => e.user_agent.includes('Spotify'))).toBe(true);
  });
});

describe('/api/stats', () => {
  const withUser = (role: 'admin' | 'report' | null) =>
    new Hono<AppEnv>()
      .use('*', async (c, next) => {
        c.set('user', role ? { id: 1, username: 'u', email: 'u@example.com', role } : null);
        c.set('readOnly', false);
        c.set('authMethod', role ? 'session' : null);
        await next();
      })
      .route('/api/stats', statsApi);

  it('requires a signed-in user', async () => {
    const res = await withUser(null).request('/api/stats/explore', {}, env);
    expect(res.status).toBe(401);
  });

  it('shows listener IDs, never IPs, to everyone', async () => {
    const res = await withUser('report').request('/api/stats/explore?start=2026-11-27&end=2026-11-27', {}, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { events: Record<string, unknown>[]; can_reveal_ip: boolean };
    expect(body.can_reveal_ip).toBe(false);
    const media = body.events.filter((e) => e.source === 'media');
    expect(media.length).toBeGreaterThan(0);
    expect(media.every((e) => !('ip' in e) && /^L-[0-9a-f]{12}$/.test(String(e.listener)))).toBe(true);
    const admin = (await (await withUser('admin').request('/api/stats/downloads?limit=5&source=media', {}, env)).json()) as {
      entries: Record<string, unknown>[];
      can_reveal_ip: boolean;
    };
    expect(admin.can_reveal_ip).toBe(true);
    expect(admin.entries[0]).not.toHaveProperty('ip');
    expect(admin.entries[0].listener).toMatch(/^L-[0-9a-f]{12}$/);
    // Following one listener uses the stored ID directly; a typed ID in the search box does the same.
    const id = String(admin.entries[0].listener);
    for (const q of [`listener=${id}`, `listener=${id.slice(2)}`, `q=${id}`]) {
      const one = (await (await withUser('report').request(`/api/stats/downloads?limit=50&${q}`, {}, env)).json()) as { entries: { listener: string }[] };
      expect(one.entries.length, q).toBeGreaterThan(0);
      expect(one.entries.every((e) => e.listener === id), q).toBe(true);
    }
    expect((await withUser('report').request('/api/stats/downloads?listener=30.1.2.3', {}, env)).status).toBe(400);
  });

  it('serves every endpoint', async () => {
    const app = withUser('report');
    for (const path of [
      '/api/stats/overview',
      '/api/stats/episodes',
      '/api/stats/episodes-table',
      '/api/stats/episodes/launch-test',
      '/api/stats/launch?episodes=launch-test&compare=previous',
      '/api/stats/explain?date=2026-11-18',
      '/api/stats/anomalies',
      '/api/stats/platforms?range=7d',
      '/api/stats/geographic?range=all',
      '/api/stats/quick',
      '/api/stats/trend?days=all',
      '/api/stats/recent?limit=10',
      '/api/stats/pipeline',
      '/api/stats/database',
      '/api/stats/downloads?category=listen&limit=10',
      '/api/stats/forensics',
      '/api/stats/forensics?format=markdown',
    ]) {
      const res = await app.request(path, {}, env);
      expect(res.status, path).toBe(200);
    }
    expect((await app.request('/api/stats/explain', {}, env)).status).toBe(400);
    expect((await app.request('/api/stats/episodes/nope', {}, env)).status).toBe(404);
  });
});
