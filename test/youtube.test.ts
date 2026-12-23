import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { all, first, run } from '../src/worker/lib/db';
import { sha256Hex } from '../src/worker/lib/crypto';
import { sealSecret, setSetting } from '../src/worker/lib/settings';
import { allocate, bucketViewRows, buildViewRows } from '../src/worker/integrations/youtube/rows';
import { bestEpisodeMatch, matchScore, parseIsoDuration, sequenceRatio } from '../src/worker/integrations/youtube/match';
import {
  cronDecision,
  finishSync,
  getYouTubeSettings,
  planSync,
  refreshChannel,
  setVideoEpisode,
  syncDue,
  syncVideos,
} from '../src/worker/integrations/youtube/service';
import { signState, verifyState } from '../src/worker/integrations/youtube/state';

const BASE = 'https://podkit.test';
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('YouTube row building', () => {
  it('allocates totals by largest remainder', () => {
    expect(allocate(7, { US: 60, GB: 30, DE: 10 })).toEqual({ US: 4, GB: 2, DE: 1 });
    expect(allocate(5, {})).toEqual({});
    expect(allocate(0, { US: 1 })).toEqual({});
    expect(allocate(1, { US: 99, GB: 1 })).toEqual({ US: 1 });
  });

  it('spreads one view per slot over the day', () => {
    const rows = buildViewRows({ '2026-10-01': { Mobile: 30, 'Smart TV': 18 } }, { US: 3, GB: 1 });
    expect(rows).toHaveLength(48);
    expect(new Set(rows.map((r) => r.hour))).toEqual(new Set(Array.from({ length: 24 }, (_, i) => i)));
    expect(rows.filter((r) => r.device_type === 'Mobile')).toHaveLength(30);
    expect(rows.filter((r) => r.country_code === 'US')).toHaveLength(36);
    expect(rows.filter((r) => r.country_code === 'GB')).toHaveLength(12);
  });

  it('does not cluster devices or pile sparse days up at midnight', () => {
    const rows = buildViewRows({ '2026-10-01': { A: 50, B: 50 } }, {});
    const morning = rows.filter((r) => r.hour < 12).map((r) => r.device_type);
    expect(morning.filter((d) => d === 'A').length).toBeGreaterThan(10);
    expect(morning.filter((d) => d === 'B').length).toBeGreaterThan(10);
    const hours: number[] = [];
    for (let i = 0; i < 200; i++) {
      const d = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
      hours.push(...buildViewRows({ [d]: { Mobile: 1 } }, {}, 'vid').map((r) => r.hour));
    }
    expect(hours.filter((h) => h === 0).length).toBeLessThan(30);
    expect(new Set(hours).size).toBe(24);
    expect(buildViewRows({ '2026-10-01': { Mobile: 3 } }, {}).every((r) => r.country_code === null)).toBe(true);
  });

  it('buckets keep every count', () => {
    const rows = buildViewRows({ '2026-10-01': { Mobile: 300, Computer: 20 }, '2026-10-02': { Mobile: 2 } }, { US: 5, GB: 3 }, 'x');
    const buckets = bucketViewRows(rows);
    expect(buckets.length).toBeLessThan(rows.length);
    expect(buckets.reduce((n, b) => n + b.views, 0)).toBe(322);
    for (const key of ['Mobile', 'Computer']) {
      expect(buckets.filter((b) => b.device_type === key).reduce((n, b) => n + b.views, 0)).toBe(rows.filter((r) => r.device_type === key).length);
    }
  });
});

describe('YouTube matching', () => {
  it('treats a brand code as decisive', () => {
    expect(matchScore('RIFF072 | Full episode', 'RIFF072 - Tool - Lateralus')).toBe(1);
    expect(matchScore('RIFF071 - Tool - Lateralus', 'RIFF072 - Tool - Lateralus')).toBe(0);
  });

  it('falls back to title similarity', () => {
    expect(matchScore('Tool: Lateralus', 'tool lateralus')).toBe(1);
    expect(matchScore('Behind the scenes', 'Tool Lateralus')).toBeLessThan(0.5);
    // difflib: SequenceMatcher(None, 'abcd', 'bcde').ratio() == 0.75
    expect(sequenceRatio('abcd', 'bcde')).toBe(0.75);
    expect(sequenceRatio('tool lateralus live', 'tool lateralus')).toBeCloseTo(0.8484848, 5);
    const eps = [
      { id: 1, title: 'RIFF001 - Band - Album' },
      { id: 2, title: 'RIFF002 - Other - Record' },
    ];
    expect(bestEpisodeMatch({ title: 'RIFF002 full' }, eps)?.id).toBe(2);
    expect(bestEpisodeMatch({ title: 'Channel trailer' }, eps)).toBeNull();
  });

  it('parses ISO durations', () => {
    expect(parseIsoDuration('PT1H2M3S')).toBe(3723);
    expect(parseIsoDuration('PT45S')).toBe(45);
    expect(parseIsoDuration('P1DT1S')).toBe(86401);
    expect(parseIsoDuration('')).toBe(0);
  });
});

describe('YouTube scheduling', () => {
  const now = new Date('2026-10-17T12:00:00Z');
  const connected = { client_id: 'c', client_secret_enc: 'x', refresh_token_enc: 'y' };
  it('syncs every 6 hours', () => {
    expect(syncDue({}, now)).toBe(true);
    expect(syncDue({ last_sync_at: '2026-10-17T11:00:00Z' }, now)).toBe(false);
    expect(syncDue({ last_sync_at: '2026-10-17T05:00:00Z' }, now)).toBe(true);
    // Docker-era naive timestamps are read as UTC.
    expect(syncDue({ last_sync_at: '2026-10-17T11:42:19' }, now)).toBe(false);
  });

  it('decides what the hourly tick does', () => {
    expect(cronDecision({}, now)).toMatchObject({ action: 'none' });
    expect(cronDecision({ ...connected, enabled: true }, now)).toEqual({ action: 'sync', importViews: true });
    expect(cronDecision({ ...connected, enabled: false, last_auth_check_at: '2026-10-16T11:00:00Z' }, now)).toEqual({ action: 'sync', importViews: false });
    expect(cronDecision({ ...connected, enabled: false, last_auth_check_at: '2026-10-17T11:00:00Z' }, now)).toMatchObject({ action: 'none' });
    expect(cronDecision({ ...connected, enabled: true, last_error: 'x', last_error_at: '2026-10-17T10:00:00Z' }, now)).toMatchObject({ action: 'none' });
    expect(cronDecision({ ...connected, enabled: true, auth_lost_at: '2026-09-20T10:00:00Z' }, now)).toEqual({ action: 'purge' });
    expect(cronDecision({ ...connected, enabled: true, auth_lost_at: '2026-10-01T10:00:00Z' }, now)).toEqual({ action: 'sync', importViews: true });
  });

  it('signs OAuth state for one admin and expires it', async () => {
    const t = Date.parse('2026-10-17T12:00:00Z');
    const state = await signState(env, 7, t);
    expect(await verifyState(env, state, 7, t + 60_000)).toBe(true);
    expect(await verifyState(env, state, 8, t + 60_000)).toBe(false);
    expect(await verifyState(env, state, 7, t + 16 * 60_000)).toBe(false);
    expect(await verifyState(env, state.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')), 7, t)).toBe(false);
    expect(await verifyState(env, 'nonsense', 7, t)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Sync against a fake Google API
// ---------------------------------------------------------------------------

function googleFetch(calls: string[]) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    calls.push(url.pathname);
    const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.href.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'at' });
    if (url.pathname === '/youtube/v3/channels') {
      return json({ items: [{ id: 'UC1', snippet: { title: 'Test Channel' }, contentDetails: { relatedPlaylists: { uploads: 'UU1' } } }] });
    }
    if (url.pathname === '/youtube/v3/playlistItems') {
      return json({
        items: [
          { snippet: { title: 'RIFF001 - Band - Album', publishedAt: '2026-11-01T10:00:00Z' }, contentDetails: { videoId: 'vid1', videoPublishedAt: '2026-11-01T10:00:00Z' } },
          { snippet: { title: 'RIFF001 short', publishedAt: '2026-11-02T10:00:00Z' }, contentDetails: { videoId: 'short1' } },
          { snippet: { title: 'Channel trailer', publishedAt: '2026-11-02T10:00:00Z' }, contentDetails: { videoId: 'trailer' } },
        ],
      });
    }
    if (url.pathname === '/youtube/v3/videos') {
      return json({
        items: [
          { id: 'vid1', contentDetails: { duration: 'PT55M' } },
          { id: 'short1', contentDetails: { duration: 'PT45S' } },
          { id: 'trailer', contentDetails: { duration: 'PT5M' } },
        ],
      });
    }
    if (url.pathname === '/v2/reports') {
      if (url.searchParams.get('dimensions') === 'day,deviceType') {
        return json({
          columnHeaders: [{ name: 'day' }, { name: 'deviceType' }, { name: 'views' }],
          rows: [
            ['2026-11-20', 'MOBILE', 30],
            ['2026-11-20', 'TV', 18],
            ['2026-11-21', 'DESKTOP', 5],
          ],
        });
      }
      return json({ columnHeaders: [{ name: 'country' }, { name: 'views' }], rows: [['US', 30], ['GB', 10]] });
    }
    return realFetch(input, init);
  }) as typeof fetch;
}

let adminToken = '';

beforeAll(async () => {
  await run(env.DB, `UPDATE podcast SET title = 'Test Show', base_url = 'https://show.example', email = 'host@show.example' WHERE id = 1`);
  await run(
    env.DB,
    `INSERT INTO episodes (id, title, slug, guid, status, published_at) VALUES
      (1, 'RIFF001 - Band - Album', 'riff001', 'guid-1', 'published', '2026-11-01T07:00:00Z'),
      (2, 'RIFF002 - Other - Record', 'riff002', 'guid-2', 'published', '2026-11-08T07:00:00Z')`,
  );
  await setSetting(env.DB, 'youtube', {
    client_id: 'client.apps.googleusercontent.com',
    client_secret_enc: await sealSecret(env, 'GOCSPX-secret'),
    refresh_token_enc: await sealSecret(env, 'refresh'),
    enabled: true,
  });
  const u = await run(env.DB, `INSERT INTO users (username, email, role) VALUES ('ad', 'ad@example.com', 'admin')`);
  adminToken = 'pk_youtubetest0123456789';
  await run(env.DB, 'INSERT INTO api_tokens (user_id, name, token_hash, token_prefix) VALUES (?, ?, ?, ?)', Number(u.meta.last_row_id), 't', await sha256Hex(adminToken), 'pk_youtu');
});

function api(path: string, init: RequestInit & { json?: unknown } = {}) {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${adminToken}`);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(init.json);
  }
  return exports.default.fetch(`${BASE}${path}`, { ...init, headers, body });
}

describe('YouTube sync', () => {
  it('lists videos, auto-matches only long ones and imports views as weighted rows', async () => {
    const calls: string[] = [];
    globalThis.fetch = googleFetch(calls);
    const listed = await refreshChannel(env);
    expect(listed).toMatchObject({ channel: { title: 'Test Channel' }, videos: 3, added: 3, auto_matched: 1 });
    const videos = await all<{ video_id: string; episode_id: number | null; match_source: string }>(env.DB, 'SELECT * FROM youtube_videos ORDER BY video_id');
    expect(videos.find((v) => v.video_id === 'vid1')).toMatchObject({ episode_id: 1, match_source: 'auto' });
    expect(videos.find((v) => v.video_id === 'short1')).toMatchObject({ episode_id: null, match_source: '' });
    expect(videos.find((v) => v.video_id === 'trailer')?.episode_id).toBeNull();

    const ids = await planSync(env.DB, false);
    expect(ids).toEqual(['vid1']);
    const r = await syncVideos(env, ids, '2026-11-27');
    expect(r).toEqual({ videos: 1, views: 53 });
    const done = await finishSync(env.DB, listed, r.videos, r.views, 'Test Channel');
    expect(done.message).toBe('Synced 1 video(s), 53 view(s) in the re-imported window');

    const rows = await all<Record<string, unknown>>(env.DB, `SELECT * FROM downloads WHERE source = 'youtube'`);
    expect(rows.reduce((n, x) => n + Number(x.views), 0)).toBe(53);
    expect(rows.length).toBeLessThan(53);
    for (const x of rows) {
      expect(x).toMatchObject({ platform: 'youtube', filename: 'youtube:vid1', ip: '', listener: 'youtube', network: '', user_agent: 'YouTube', device_name: 'YouTube', is_unique: 1, episode_id: 1, episode_guid: 'guid-1', episode_slug: 'riff001' });
    }
    const perDay = await all<{ date: string; n: number }>(env.DB, `SELECT date, SUM(views) AS n FROM downloads WHERE source = 'youtube' GROUP BY date ORDER BY date`);
    expect(perDay).toEqual([
      { date: '2026-11-20', n: 48 },
      { date: '2026-11-21', n: 5 },
    ]);
    const tv = await first<{ n: number }>(env.DB, `SELECT SUM(views) AS n FROM downloads WHERE source = 'youtube' AND device_type = 'Smart TV'`);
    expect(tv?.n).toBe(18);
    const gb = await first<{ n: number; name: string }>(env.DB, `SELECT SUM(views) AS n, MAX(country_name) AS name FROM downloads WHERE source = 'youtube' AND country_code = 'GB'`);
    // 12 of day one's 48 and 1 of day two's 5 (largest remainder per day).
    expect(gb).toEqual({ n: 13, name: 'United Kingdom' });
    // Rows are stamped in the show's zone: date/hour are the local wall clock of a UTC ts.
    const one = rows[0];
    expect(String(one.ts)).toMatch(/Z$/);

    const video = await first<{ total_views: number; synced_through: string }>(env.DB, `SELECT total_views, synced_through FROM youtube_videos WHERE video_id = 'vid1'`);
    expect(video).toEqual({ total_views: 53, synced_through: '2026-11-26' });
    const s = await getYouTubeSettings(env.DB);
    expect(s.row_format).toBe(2);
    expect(s.channel_title).toBe('Test Channel');

    // A re-sync replaces the window instead of adding to it.
    await syncVideos(env, ids, '2026-11-27');
    expect((await first<{ n: number }>(env.DB, `SELECT SUM(views) AS n FROM downloads WHERE source = 'youtube'`))?.n).toBe(53);
  });

  it('moves or drops imported views when a mapping changes', async () => {
    await setVideoEpisode(env.DB, 'vid1', 2, 'manual');
    expect(await first(env.DB, `SELECT DISTINCT episode_id, episode_slug FROM downloads WHERE source = 'youtube'`)).toEqual({ episode_id: 2, episode_slug: 'riff002' });
    const res = await api('/api/youtube/videos/vid1/map', { method: 'POST', json: { episode_id: 'ignore' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, episode_id: null, match_source: 'ignored' });
    expect((await first<{ n: number }>(env.DB, `SELECT COUNT(*) AS n FROM downloads WHERE source = 'youtube'`))?.n).toBe(0);
  });

  it('serves the settings without secrets and the redirect URI', async () => {
    const res = await api('/api/youtube');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('GOCSPX-secret');
    const d = JSON.parse(text) as { redirect_uri: string; privacy_url: string; settings: { connected: boolean; has_secret: boolean } };
    expect(d.redirect_uri).toBe('https://podkit.test/admin/youtube/oauth/callback');
    expect(d.privacy_url).toBe('https://show.example/yt-privacy');
    expect(d.settings).toMatchObject({ connected: true, has_secret: true });
  });

  it('starts OAuth with a signed state and rejects a forged callback', async () => {
    const res = await api('/api/youtube/connect', { method: 'POST' });
    const { url } = (await res.json()) as { url: string };
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(u.searchParams.get('redirect_uri')).toBe('https://podkit.test/admin/youtube/oauth/callback');
    expect(u.searchParams.get('access_type')).toBe('offline');
    const cb = await api('/admin/youtube/oauth/callback?state=forged&code=abc', { redirect: 'manual' });
    expect(cb.status).toBe(302);
    expect(new URL(cb.headers.get('Location') ?? '', BASE).searchParams.get('error')).toContain('sign-in session expired');
    const anon = await exports.default.fetch(`${BASE}/admin/youtube/oauth/callback?state=x`, { redirect: 'manual' });
    expect(anon.headers.get('Location')).toMatch(/^\/admin\/login\?next=/);
  });

  it('serves the privacy policy page', async () => {
    const res = await exports.default.fetch(`${BASE}/yt-privacy`);
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain('YouTube Data Privacy Policy');
    expect(page).toContain('mailto:host@show.example');
    expect(page).toContain('within 25 days');
    const footer = page.slice(page.indexOf('<footer'));
    expect(footer).toContain('href="https://github.com/Zesty0wl/podkit"');
    expect(footer).toContain('href="https://bzwrd.co.uk"');
    expect(page).toContain('.bzwrd-credit__caret{');
    expect(res.headers.get('Cache-Control')).toContain('max-age=3600');
    expect(page).toContain("visible only to the podcast team's signed-in PodKit users");
    expect(page).not.toContain('Anyone can see totals');
  });

  it('says that totals are published while the public stats are on', async () => {
    const before = await env.DB.prepare('SELECT theme FROM podcast WHERE id = 1').first<{ theme: string }>();
    await env.DB.prepare('UPDATE podcast SET theme = ? WHERE id = 1').bind(JSON.stringify({ preset: 'default', tokens: { show_downloads: 'true' } })).run();
    const page = await (await exports.default.fetch(`${BASE}/yt-privacy`)).text();
    await env.DB.prepare('UPDATE podcast SET theme = ? WHERE id = 1').bind(before!.theme).run();
    expect(page).toContain('Anyone can see totals');
    expect(page).toContain('potential sponsors');
    expect(page).toContain('Last updated 23 December 2026');
    for (const old of ['private podcast statistics', 'not used for advertising', 'The statistics are visible only', '<li>We do not share']) expect(page).not.toContain(old);
    expect(page).not.toContain('&lt;');
  });

  it('disconnect revokes and deletes all YouTube data', async () => {
    const calls: string[] = [];
    globalThis.fetch = googleFetch(calls);
    await setVideoEpisode(env.DB, 'vid1', 1, 'manual');
    await syncVideos(env, ['vid1'], '2026-11-27');
    const res = await api('/api/youtube/disconnect', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, removed: 53 });
    expect(calls).toContain('/revoke');
    expect((await first<{ n: number }>(env.DB, `SELECT COUNT(*) AS n FROM downloads WHERE source = 'youtube'`))?.n).toBe(0);
    expect((await first<{ n: number }>(env.DB, `SELECT COUNT(*) AS n FROM youtube_videos`))?.n).toBe(0);
    const s = await getYouTubeSettings(env.DB);
    expect(s.refresh_token_enc).toBeUndefined();
    expect(s.enabled).toBe(false);
    expect(s.client_id).toBe('client.apps.googleusercontent.com');
  });
});
